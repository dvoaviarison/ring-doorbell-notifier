import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createApiKeys } from './apiKeys.mjs';
import { createAccessMiddleware } from './google.mjs';
import { createMcpRouter } from '../mcpHelper/index.mjs';

const records = new Map();
const collection = {
  async insertOne(record) { records.set(record._id, record); },
  async findOne(query) {
    const record = records.get(query._id);
    return record && record.expiresAt > query.expiresAt.$gt ? record : null;
  },
  find(query) {
    return { async toArray() {
      return [...records.values()].filter(record => record.owner === query.owner)
        .map(({ _id, owner, ...record }) => record);
    } };
  },
  async deleteOne(query) {
    for (const [digest, record] of records) {
      if (record.id === query.id && record.owner === query.owner) {
        records.delete(digest);
        return { deletedCount: 1 };
      }
    }
    return { deletedCount: 0 };
  },
  async updateOne(query, update) {
    const record = [...records.values()].find(item => item.id === query.id && item.owner === query.owner);
    if (!record) return { matchedCount: 0 };
    Object.assign(record, update.$set);
    return { matchedCount: 1 };
  }
};
const logger = { error() {} };
const keys = createApiKeys(collection, logger);
const admin = { async isAdmin(email) { return email === 'admin@example.com' || email === 'other@example.com'; } };
const mcpSessions = new Map();
let server;
let base;

before(async () => {
  const app = express();
  app.use((req, _res, next) => { if (req.headers['x-test-host']) req.headers.host = req.headers['x-test-host']; next(); });
  app.use(express.json());
  const auth = { middleware(req, res, next) {
    if (!req.get('x-test-user')) return res.sendStatus(401);
    req.accountEmail = req.get('x-test-user');
    req.bearerAuthenticated = req.get('x-test-bearer') === 'true';
    return next();
  } };
  app.use(createAccessMiddleware(auth, () => undefined, { authenticate: (_req, res) => res.sendStatus(401) }, keys));
  app.use('/settings/admin/mcp-keys', keys.router(admin, ['http://localhost:5173']));
  app.get('/events', (req, res) => res.json({ owner: req.accountEmail }));
  app.delete('/events', (req, res) => res.json({ owner: req.accountEmail, ids: req.body.ids }));
  app.post('/cameras/refresh', (req, res) => res.json({ owner: req.accountEmail }));
  server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  app.use('/mcp', createMcpRouter({ port: server.address().port, logger, allowedOrigin: 'http://localhost:3600', apiKeys: keys }));
});

after(async () => {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
});

function request(path, options = {}) {
  return fetch(base + path, { ...options, headers: { 'x-test-host': 'localhost:5173', ...options.headers } });
}
function manage(method, path = '', body, user = 'admin@example.com', origin = 'http://localhost:5173') {
  return request(`/settings/admin/mcp-keys${path}`, {
    method, headers: { 'x-test-user': user, ...(origin ? { origin } : {}), 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}
async function rpc(token, method, params) {
  if (method !== 'initialize' && !mcpSessions.has(token)) {
    await rpc(token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  }
  const sessionId = mcpSessions.get(token);
  const response = await request('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method !== 'initialize' && sessionId ? { 'mcp-session-id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
  });
  if (method === 'initialize' && response.ok) mcpSessions.set(token, response.headers.get('mcp-session-id'));
  return response;
}

test('key management enforces session, owner, origin, allowed permissions, and expiration', async () => {
  assert.equal((await manage('GET', '', undefined, 'member@example.com')).status, 403);
  assert.equal((await request('/settings/admin/mcp-keys', { headers: { 'x-test-user': 'admin@example.com', 'x-test-bearer': 'true' } })).status, 403);
  assert.equal((await manage('POST', '', { name: 'test', permissions: ['list_events'], days: 1 }, 'admin@example.com', '')).status, 403);
  assert.equal((await manage('POST', '', { name: 'test', permissions: ['list_events'], days: 1 }, 'admin@example.com', 'http://attacker.example')).status, 403);
  for (const permissions of [['list_admins'], ['get_slack_secrets'], ['invite_member'], ['capture'], []]) {
    const response = await manage('POST', '', { name: 'test', permissions, days: 1 });
    assert.equal(response.status, 400, await response.text());
  }
  assert.equal((await manage('POST', '', { name: 'test', permissions: ['list_events'], days: 0 })).status, 400);
  const response = await manage('POST', '', { name: 'test', permissions: ['list_events'], days: 1 });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { token, id } = await response.json();
  assert.match(token, /^rdn_[A-Za-z0-9_-]{43}$/);
  assert.equal([...records.values()].some(record => JSON.stringify(record).includes(token)), false);
  const list = await (await manage('GET')).json();
  assert.equal(list.keys[0].id, id);
  assert.equal(JSON.stringify(list).includes(token), false);
  assert.ok(list.permissions.some(permission => permission.name === 'list_events' && permission.readOnly));
  assert.ok(list.permissions.some(permission => permission.name === 'subscribe_doorbell_presses' && permission.readOnly));
  assert.ok(list.permissions.some(permission => permission.name === 'refresh_cameras' && !permission.readOnly));
  assert.ok(!list.permissions.some(permission => ['capture', 'get_slack_secrets', 'invite_member'].includes(permission.name)));
  assert.equal((await (await manage('GET', '', undefined, 'other@example.com')).json()).keys.length, 0);
  assert.equal((await manage('DELETE', `/${id}`, undefined, 'other@example.com')).status, 404);
  assert.equal((await request('/events', { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await request('/settings/admin/mcp-keys', { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '127.0.0.1' } })).status, 400);
  records.values().next().value.expiresAt = new Date(Date.now() - 1);
  assert.equal((await rpc(token, 'tools/list')).status, 401);
  assert.equal((await manage('DELETE', `/${id}`)).status, 204);
});

test('MCP key exposes only selected tools and revocation immediately stops requests', async () => {
  const created = await (await manage('POST', '', { name: 'client', permissions: ['list_events', 'refresh_cameras'], days: 1 })).json();
  const resources = await (await rpc(created.token, 'resources/list')).json();
  assert.ok(!resources.result?.resources?.some(resource => resource.uri === 'ring://doorbell/presses/latest'));
  const list = await (await rpc(created.token, 'tools/list')).json();
  assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), ['list_events', 'refresh_cameras']);
  const events = await (await rpc(created.token, 'tools/call', { name: 'list_events', arguments: {} })).json();
  assert.deepEqual(JSON.parse(events.result.content[0].text), { owner: 'admin@example.com' });
  const refresh = await (await rpc(created.token, 'tools/call', { name: 'refresh_cameras', arguments: {} })).json();
  assert.deepEqual(JSON.parse(refresh.result.content[0].text), { owner: 'admin@example.com' });
  const forbidden = await (await rpc(created.token, 'tools/call', { name: 'capture', arguments: { cameraName: 'Front' } })).json();
  assert.ok(forbidden.error || forbidden.result?.isError);
  assert.equal((await manage('DELETE', `/${created.id}`)).status, 204);
  assert.equal((await rpc(created.token, 'tools/list')).status, 401);
});

test('event deletion requires an explicitly granted destructive permission', async () => {
  const readOnly = await (await manage('POST', '', { name: 'reader', permissions: ['list_events'], days: 1 })).json();
  const forbidden = await (await rpc(readOnly.token, 'tools/call', {
    name: 'delete_events', arguments: { ids: ['aaaaaaaaaaaaaaaaaaaaaaaa'] }
  })).json();
  assert.ok(forbidden.error || forbidden.result?.isError);
  const created = await (await manage('POST', '', { name: 'deleter', permissions: ['delete_events'], days: 1 })).json();
  const list = await (await rpc(created.token, 'tools/list')).json();
  const tool = list.result.tools.find(item => item.name === 'delete_events');
  assert.equal(tool.annotations.destructiveHint, true);
  assert.equal(tool.annotations.readOnlyHint, false);
  const result = await (await rpc(created.token, 'tools/call', {
    name: 'delete_events', arguments: { ids: ['aaaaaaaaaaaaaaaaaaaaaaaa'] }
  })).json();
  assert.deepEqual(JSON.parse(result.result.content[0].text), {
    owner: 'admin@example.com', ids: ['aaaaaaaaaaaaaaaaaaaaaaaa']
  });
  await manage('DELETE', `/${readOnly.id}`);
  await manage('DELETE', `/${created.id}`);
});

test('MCP key requires and honors the doorbell event permission', async () => {
  const created = await (await manage('POST', '', {
    name: 'doorbell-events', permissions: ['subscribe_doorbell_presses'], days: 1
  })).json();
  const resources = await (await rpc(created.token, 'resources/list')).json();
  assert.ok(resources.result.resources.some(resource => resource.uri === 'ring://doorbell/presses/latest'));
  const subscribed = await (await rpc(created.token, 'resources/subscribe', {
    uri: 'ring://doorbell/presses/latest'
  })).json();
  assert.deepEqual(subscribed.result, {});
  await manage('DELETE', `/${created.id}`);
});

test('existing MCP keys can update live-view and doorbell subscription permissions without rotating the key', async () => {
  const created = await (await manage('POST', '', { name: 'home-assistant', permissions: ['list_events'], days: 1 })).json();
  const permissions = ['list_events', 'start_live_view', 'stop_live_view', 'subscribe_doorbell_presses'];
  assert.equal((await manage('PUT', `/${created.id}`, { permissions }, 'other@example.com')).status, 404);
  assert.equal((await manage('PUT', `/${created.id}`, { permissions: [] })).status, 400);
  assert.equal((await manage('PUT', `/${created.id}`, { permissions: [...permissions, 'unknown'] })).status, 400);
  assert.equal((await manage('PUT', `/${created.id}`, { permissions }, 'admin@example.com')).status, 204);

  const listed = await (await manage('GET')).json();
  assert.deepEqual(listed.keys.find(key => key.id === created.id).permissions, permissions);
  const tools = await (await rpc(created.token, 'tools/list')).json();
  assert.deepEqual(tools.result.tools.map(tool => tool.name).sort(),
    ['list_events', 'start_live_view', 'stop_live_view']);
  const resources = await (await rpc(created.token, 'resources/list')).json();
  assert.ok(resources.result.resources.some(resource => resource.uri === 'ring://doorbell/presses/latest'));
  await manage('DELETE', `/${created.id}`);
});

test('internal capabilities are single-use, path-bound, loopback-only, and revoked with their key', async () => {
  const { token, id } = await (await manage('POST', '', { name: 'cap', permissions: ['list_events'], days: 1 })).json();
  const record = [...records.values()].find(item => item.id === id);
  const apiKey = { digest: record._id, permissions: record.permissions };
  const capability = keys.issueCapability(apiKey, 'list_events', 'GET', '/events');
  assert.equal((await request('/events', { headers: { authorization: `Bearer ${capability}`, 'x-forwarded-for': '127.0.0.1' } })).status, 401);
  assert.equal((await request('/events', { headers: { authorization: `Bearer ${capability}` } })).status, 200);
  assert.equal((await request('/events', { headers: { authorization: `Bearer ${capability}` } })).status, 401);
  const wrongPath = keys.issueCapability(apiKey, 'list_events', 'GET', '/events');
  assert.equal((await request('/other', { headers: { authorization: `Bearer ${wrongPath}` } })).status, 401);
  const revoked = keys.issueCapability(apiKey, 'list_events', 'GET', '/events');
  assert.equal((await manage('DELETE', `/${id}`)).status, 204);
  assert.equal((await request('/events', { headers: { authorization: `Bearer ${revoked}` } })).status, 401);
  assert.equal((await rpc(token, 'tools/list')).status, 401);
});
