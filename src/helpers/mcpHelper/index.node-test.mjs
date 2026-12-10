import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMcpRouter } from './index.mjs';
import { publishDoorbellPress } from './doorbellPresses.mjs';

let server;
let endpoint;
const sessions = new Map();
const doorbellPressUri = 'ring://doorbell/presses/latest';
const eventA = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const eventB = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const calls = [];

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const token = req.get('authorization');
    if (!['Bearer alice', 'Bearer bob', 'Bearer admin'].includes(token)) return res.sendStatus(401);
    req.user = token.slice(7);
    req.accountEmail = `${req.user}@example.com`;
    next();
  });
  app.get('/events', (req, res) => {
    calls.push({ user: req.user, query: req.query });
    res.json([{ id: req.user === 'alice' ? eventA : eventB }]);
  });
  app.get('/events/search', (req, res) => {
    res.json({ events: [{ id: req.user === 'alice' ? eventA : eventB }], truncated: false });
  });
  app.get('/events/:id/video', (req, res) => {
    if (req.user !== 'alice' || req.params.id !== eventA) return res.sendStatus(404);
    assert.equal(req.get('range'), 'bytes=0-1048575');
    res.status(206).set('Content-Range', 'bytes 0-2/3').type('video/mp4').send(Buffer.from('abc'));
  });
  app.post('/capture', (req, res) => {
    if (req.user !== 'admin') return res.status(403).json({ error: 'Administrator access is required.' });
    return res.status(202).send('Started');
  });
  app.post('/settings/ring-access/invitations', (req, res) => {
    if (req.user !== 'alice') return res.status(403).json({ error: 'Only a Ring account owner can invite users.' });
    return res.status(204).end();
  });
  app.put('/settings/slack', (req, res) => res.json(req.body));
  server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const { port } = server.address();
  app.use('/mcp', createMcpRouter({ port, allowedOrigin: 'https://mcp.example', logger: { error() {} } }));
  endpoint = `http://127.0.0.1:${port}/mcp`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

async function rpc(method, params, token = 'alice') {
  if (method !== 'initialize' && !sessions.has(token)) {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, token);
  }
  const sessionId = sessions.get(token);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method !== 'initialize' && sessionId ? { 'mcp-session-id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
  });
  if (method === 'initialize') sessions.set(token, response.headers.get('mcp-session-id'));
  return { status: response.status, ...(response.headers.get('content-type')?.includes('json') ? await response.json() : {}) };
}

test('exposes a stateful MCP server and account-scoped events', async () => {
  const initialized = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(initialized.result.serverInfo.name, 'ring-doorbell-notifier');
  assert.ok(sessions.get('alice'));
  const tools = await rpc('tools/list');
  assert.ok(tools.result.tools.some(tool => tool.name === 'list_events'));
  const resources = await rpc('resources/list');
  assert.ok(resources.result.resources.some(resource => resource.uri === doorbellPressUri));
  const alice = await rpc('tools/call', { name: 'list_events', arguments: { day: '2026-01-01', ringAccountId: 'other-account' } });
  const bob = await rpc('tools/call', { name: 'list_events', arguments: {} }, 'bob');
  assert.equal(JSON.parse(alice.result.content[0].text)[0].id, eventA);
  assert.equal(JSON.parse(bob.result.content[0].text)[0].id, eventB);
  assert.deepEqual(calls.map(call => call.user), ['alice', 'bob']);
  assert.equal(calls[0].query.day, '2026-01-01');
  assert.equal(calls[0].query.ringAccountId, undefined);
  const search = await rpc('tools/call', { name: 'search_event_history', arguments: {} }, 'bob');
  assert.equal(JSON.parse(search.result.content[0].text).events[0].id, eventB);
});

test('subscribed MCP clients receive account-scoped doorbell press updates', async () => {
  const aliceSession = sessions.get('alice');
  const bobRead = await rpc('resources/read', { uri: doorbellPressUri }, 'bob');
  assert.deepEqual(JSON.parse(bobRead.result.contents[0].text), { event: null });
  const subscribed = await rpc('resources/subscribe', { uri: doorbellPressUri });
  assert.deepEqual(subscribed.result, {});

  const abort = new AbortController();
  const stream = await fetch(endpoint, {
    headers: {
      authorization: 'Bearer alice',
      accept: 'text/event-stream',
      'mcp-session-id': aliceSession
    },
    signal: abort.signal
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  const notification = (async () => {
    let received = '';
    while (!received.includes('notifications/resources/updated')) {
      const { done, value } = await reader.read();
      if (done) throw new Error('MCP event stream closed before the doorbell update arrived.');
      received += decoder.decode(value, { stream: true });
    }
    return received;
  })();

  await publishDoorbellPress({
    description: 'Someone pressed the doorbell',
    timestamp: new Date('2026-12-09T19:00:00.000Z'),
    cameraName: 'Front Door',
    eventId: 'ring-event-1'
  }, 'alice@example.com');
  let timeout;
  const received = await Promise.race([
    notification,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Timed out waiting for MCP doorbell update.')), 2000);
    })
  ]).finally(() => clearTimeout(timeout));
  assert.match(received, /ring:\/\/doorbell\/presses\/latest/);

  const latest = await rpc('resources/read', { uri: doorbellPressUri });
  assert.deepEqual(JSON.parse(latest.result.contents[0].text), {
    event: {
      description: 'Someone pressed the doorbell',
      timestamp: '2026-12-09T19:00:00.000Z',
      cameraName: 'Front Door',
      eventId: 'ring-event-1'
    }
  });
  const bobStillHasNoEvent = await rpc('resources/read', { uri: doorbellPressUri }, 'bob');
  assert.deepEqual(JSON.parse(bobStillHasNoEvent.result.contents[0].text), { event: null });

  await rpc('resources/unsubscribe', { uri: doorbellPressUri });
  await reader.cancel();
  abort.abort();
  await fetch(endpoint, {
    method: 'DELETE',
    headers: {
      authorization: 'Bearer alice',
      'mcp-session-id': aliceSession
    }
  });
  sessions.delete('alice');
});

test('backend authorization failures remain tool errors', async () => {
  const capture = await rpc('tools/call', { name: 'capture', arguments: { cameraName: 'Front' } });
  assert.equal(capture.result.isError, true);
  assert.match(capture.result.content[0].text, /403/);
  const invite = await rpc('tools/call', { name: 'invite_member', arguments: { email: 'member@example.com' } }, 'bob');
  assert.equal(invite.result.isError, true);
  assert.match(invite.result.content[0].text, /403/);
  const ownerInvite = await rpc('tools/call', { name: 'invite_member', arguments: { email: 'member@example.com' } });
  assert.match(ownerInvite.result.content[0].text, /204/);
  const admin = await rpc('tools/call', { name: 'capture', arguments: { cameraName: 'Front' } }, 'admin');
  assert.equal(admin.result.content[0].text, 'Started');
});

test('video chunks remain scoped to the caller and invalid IDs cannot change the path', async () => {
  const own = await rpc('tools/call', { name: 'event_video', arguments: { id: eventA } });
  assert.equal(own.result.content[0].text, 'bytes 0-2/3');
  assert.equal(own.result.content[1].resource.blob, Buffer.from('abc').toString('base64'));
  const other = await rpc('tools/call', { name: 'event_video', arguments: { id: eventA } }, 'bob');
  assert.equal(other.result.isError, true);
  assert.match(other.result.content[0].text, /404/);
  const invalid = await rpc('tools/call', { name: 'event_video', arguments: { id: '..' } });
  assert.equal(invalid.result.isError, true);
});

test('channel-only updates cannot change Slack credentials', async () => {
  const result = await rpc('tools/call', { name: 'set_slack_channel', arguments: {
    channelId: 'C123', botToken: 'should-not-be-sent', signingSecret: 'should-not-be-sent'
  } });
  assert.deepEqual(JSON.parse(result.result.content[0].text), { channelId: 'C123' });
});

test('rejects browser requests from an untrusted origin', async () => {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer alice',
      origin: 'https://untrusted.example',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  });
  assert.equal(response.status, 403);
});

test('accepts requests from the configured MCP origin', async () => {
  const initialized = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer alice',
      origin: 'https://mcp.example',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    })
  });
  assert.equal(initialized.status, 200);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer alice',
      origin: 'https://mcp.example',
      'mcp-session-id': initialized.headers.get('mcp-session-id'),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  });
  assert.equal(response.status, 200);
});
