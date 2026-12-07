import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createEventChatRouter } from './index.mjs';
import { createAdminRouter } from '../authHelper/admin.mjs';

const app = express();
app.use(express.json());
const allowedOrigin = 'http://localhost:5173';
const calls = [];
let modelReplies = [];
let modelRequests = [];
let eventResponse = { events: [], truncated: false };
let failAction = false;
let member = true;
let adminAllowed = true;
const logger = { error() {} };
app.use((req, res, next) => {
  const identity = req.get('authorization') === 'Bearer bearer-alice' ? 'alice'
    : req.get('cookie')?.includes('a_eye_session=alice') ? 'alice'
      : req.get('cookie')?.includes('a_eye_session=bob') ? 'bob' : null;
  if (!identity) return res.status(401).end();
  req.accountEmail = `${identity}@example.com`;
  req.bearerAuthenticated = Boolean(req.get('authorization'));
  if (member) req.ringOwner = `${identity}@example.com`;
  next();
});
app.get('/push/categories', (req, res) => {
  calls.push({ path: req.path, account: req.accountEmail, cookie: req.get('cookie'), authorization: req.get('authorization') });
  res.cookie('a_eye_session', 'renewed', { httpOnly: true });
  res.json({ categories: ['delivery'], secret: 'private-secret', endpoint: 'https://secret.example/token' });
});
app.put('/push/categories', (req, res) => {
  calls.push({ path: req.path, account: req.accountEmail, body: req.body, origin: req.get('origin'), host: req.get('host'), cookie: req.get('cookie') });
  if (failAction || req.accountEmail !== 'alice@example.com') return res.status(403).json({ error: 'Denied' });
  res.json({ categories: req.body.categories });
});
app.put('/settings/slack', (req, res) => {
  calls.push({ path: req.path, account: req.accountEmail, body: req.body });
  res.json({ ok: true });
});
app.get('/events/search', (req, res) => {
  calls.push({ path: req.path, account: req.accountEmail, query: req.query });
  res.json(eventResponse);
});
app.get('/events', (req, res) => res.json([{ id: '0123456789abcdef01234567', description: 'delivery',
  megaLink: 'https://secret.example/mega#secret', thumbnailLink: 'https://secret.example/image', password: 'bad' }]));
app.get('/settings/admin/admins', (_req, res) => res.status(403).json({ error: 'Administrator required.' }));
app.use('/settings/admin', createAdminRouter({
  isAdmin: async email => adminAllowed && email === 'alice@example.com',
  add: async email => { calls.push({ path: '/settings/admin/admins', email }); }
}, {}, logger, [allowedOrigin]));
app.get('/events/:id/thumbnail', (_req, res) => res.type('image/jpeg').send(Buffer.from('raw-picture')));
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
app.use('/events/chat', createEventChatRouter({
  port: server.address().port, allowedOrigins: [allowedOrigin], logger,
  env: { APP_AI_GEMINI_API_KEYS: 'key1,key2', APP_AI_GEMINI_CHAT_MODEL: 'test' },
  createModel: () => ({ generateContent: async request => {
    modelRequests.push(request);
    const reply = modelReplies.shift();
    if (reply instanceof Error) throw reply;
    if (!reply) throw new Error('Unexpected model request');
    return reply;
  } })
}));
after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

function functionCall(name, args = {}) {
  const call = { name, args };
  return { response: { functionCalls: () => [call], candidates: [{ content: { role: 'model', parts: [{ functionCall: call }] } }] } };
}
function answer(text) { return { response: { functionCalls: () => [], text: () => text } }; }
async function post(path, body, { cookie = 'alice', bearer, host = 'localhost:5173', origin = allowedOrigin } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${url}/events/chat${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', host, origin,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie: `other=not-forwarded; a_eye_session=${cookie}` }) }
    }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}
async function chat(options) { return post('', { question: 'Please help', timeZone: 'UTC' }, options); }
function reset(...replies) { modelReplies = replies; modelRequests = []; calls.length = 0; failAction = false; member = true; adminAllowed = true; }

test('declares allowed tools and delegates reads as the authenticated caller without forwarding credentials to Gemini', async () => {
  reset(functionCall('get_push_categories'), answer('Your delivery notifications are enabled.'));
  member = false;
  const result = await chat();
  assert.equal(result.status, 200);
  assert.deepEqual(calls[0], { path: '/push/categories', account: 'alice@example.com', cookie: 'a_eye_session=alice', authorization: undefined });
  const declarations = modelRequests[0].tools[0].functionDeclarations.map(x => x.name);
  for (const excluded of ['get_slack_secrets', 'get_storage_secrets', 'update_slack_settings', 'update_storage_settings',
    'add_push_subscription', 'remove_push_subscription', 'start_live_view', 'chat_about_events', 'search_event_history']) {
    assert.ok(!declarations.includes(excluded));
  }
  assert.ok(declarations.includes('set_slack_channel'));
  const sent = JSON.stringify(modelRequests);
  assert.ok(!sent.includes('private-secret') && !sent.includes('secret.example') && !sent.includes('a_eye_session'));
});

test('uses verified bearer, rejects hostile hosts and origins, and never forwards another cookie', async () => {
  reset(functionCall('get_push_categories'), answer('Delivery is enabled.'));
  assert.equal((await chat({ bearer: 'bearer-alice' })).status, 200);
  assert.equal(calls[0].authorization, 'Bearer bearer-alice');
  assert.equal(calls[0].cookie, undefined);
  assert.equal((await chat({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await chat({ host: 'evil.example' })).status, 403);
  assert.ok(!JSON.stringify(modelRequests).includes('bearer-alice'));
});

test('proposes exact arguments, binds confirmation to account, consumes once, and rechecks authorization', async () => {
  reset(functionCall('set_push_categories', { categories: ['person'] }));
  member = false;
  const proposal = await chat();
  assert.equal(proposal.status, 200);
  assert.deepEqual(proposal.body.confirmation.arguments, { categories: ['person'] });
  assert.equal(proposal.body.confirmation.action, 'set_push_categories');
  assert.match(proposal.body.confirmation.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(calls.length, 0);
  const id = proposal.body.confirmation.id;
  assert.equal((await post('/confirm', { id, decision: 'allow' }, { cookie: 'bob' })).status, 410);
  assert.equal((await post('/confirm', { id, decision: 'allow' }, { origin: 'https://evil.example' })).status, 403);
  const accepted = await post('/confirm', { id, decision: 'allow' }, { cookie: 'alice-refreshed' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(calls[0].body, { categories: ['person'] });
  assert.equal(calls[0].origin, allowedOrigin);
  assert.equal(calls[0].host, 'localhost:5173');
  assert.equal(calls[0].cookie, 'a_eye_session=alice-refreshed');
  assert.equal((await post('/confirm', { id, decision: 'allow' })).status, 410);
  assert.equal(calls.length, 1);
});

test('denial, expiration, invalid arguments and failed execution do not claim success or repeat', async () => {
  reset(functionCall('set_push_categories', { categories: ['person'] }));
  let id = (await chat()).body.confirmation.id;
  assert.match((await post('/confirm', { id, decision: 'deny' })).body.answer, /denied/i);
  assert.equal((await post('/confirm', { id, decision: 'allow' })).status, 410);
  assert.equal(calls.length, 0);
  reset(functionCall('set_push_categories', { categories: ['person'] }));
  id = (await chat()).body.confirmation.id;
  const now = Date.now;
  Date.now = () => now() + 300001;
  try { assert.equal((await post('/confirm', { id, decision: 'allow' })).status, 410); } finally { Date.now = now; }
  assert.equal(calls.length, 0);
  reset(functionCall('set_push_categories', { categories: ['not-a-category'] }), functionCall('set_push_categories', { categories: ['not-a-category'] }));
  assert.equal((await chat()).status, 502);
  assert.equal(calls.length, 0);
  reset(functionCall('set_push_categories', { categories: ['person'] }));
  id = (await chat()).body.confirmation.id;
  failAction = true;
  assert.equal((await post('/confirm', { id, decision: 'allow' })).status, 502);
  assert.equal((await post('/confirm', { id, decision: 'allow' })).status, 410);
  assert.equal(calls.length, 1);
});

test('parallel confirmations execute a proposed action only once', async () => {
  reset(functionCall('set_push_categories', { categories: ['person'] }));
  const id = (await chat()).body.confirmation.id;
  const responses = await Promise.all([
    post('/confirm', { id, decision: 'allow' }),
    post('/confirm', { id, decision: 'allow' })
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 410]);
  assert.equal(calls.length, 1);
});

test('confirmed admin actions pass the real origin guard and recheck admin status', async () => {
  reset(functionCall('add_admin', { email: 'new@example.com' }));
  let proposal = await chat();
  assert.equal((await post('/confirm', { id: proposal.body.confirmation.id, decision: 'allow' })).status, 200);
  assert.deepEqual(calls, [{ path: '/settings/admin/admins', email: 'new@example.com' }]);
  reset(functionCall('add_admin', { email: 'new@example.com' }));
  proposal = await chat();
  adminAllowed = false;
  assert.equal((await post('/confirm', { id: proposal.body.confirmation.id, decision: 'allow' })).status, 502);
  assert.equal(calls.length, 0);
});

test('sanitizes event and media responses and uses MCP event search for recording links', async () => {
  reset(functionCall('list_events'), functionCall('event_thumbnail', { id: '0123456789abcdef01234567' }), answer('A delivery was seen.'));
  assert.equal((await chat()).status, 200);
  const content = JSON.stringify(modelRequests);
  assert.ok(!content.includes('secret.example') && !content.includes('megaLink') && !content.includes('thumbnailLink'));
  assert.ok(!content.includes(Buffer.from('raw-picture').toString('base64')));
  assert.match(content, /Media is unavailable/);
  eventResponse = { events: [{ id: '0123456789abcdef01234567', timestamp: '2026-11-06T12:00:00.000Z',
    description: 'A package', cameraName: 'Front', hasRecording: true, megaLink: 'https://secret.example/key',
    thumbnailLink: 'https://secret.example/img' }], truncated: true };
  reset(functionCall('get_event_history', { start: '2026-11-06T00:00:00' }), answer(JSON.stringify({
    answer: 'A package arrived.', matchedEventIds: ['0123456789abcdef01234567']
  })));
  const result = await chat();
  assert.equal(result.status, 200);
  assert.equal(result.body.truncated, true);
  assert.equal(result.body.recordings[0].eventId, '0123456789abcdef01234567');
  assert.deepEqual(calls[0].query, { start: '2026-11-06T00:00:00.000Z' });
  assert.ok(!JSON.stringify(modelRequests).includes('secret.example'));
});

test('rejects unauthorized tools and surfaces read failures without hallucinated success', async () => {
  reset(functionCall('update_storage_settings', { email: 'a@example.com', password: 'hidden' }),
    functionCall('update_storage_settings', { email: 'a@example.com', password: 'hidden' }));
  assert.equal((await chat()).status, 502);
  reset(functionCall('list_admins'));
  assert.equal((await chat()).status, 502);
  reset(answer('The settings were successfully changed.'));
  assert.match((await chat()).body.answer, /No changes were made/);
});

test('allows ordinary event descriptions containing action verbs', async () => {
  eventResponse = { events: [], truncated: false };
  reset(functionCall('get_event_history'), answer(JSON.stringify({
    answer: 'A vehicle stopped near the door.', matchedEventIds: []
  })));
  const result = await chat();
  assert.equal(result.status, 200);
  assert.equal(result.body.answer, 'A vehicle stopped near the door.');
});

test('validates exact Slack channel schema and requires confirmation', async () => {
  const invalid = { channelId: 'C123', botToken: 'stolen' };
  reset(functionCall('set_slack_channel', invalid), functionCall('set_slack_channel', invalid));
  assert.equal((await chat()).status, 502);
  assert.equal(calls.length, 0);
  reset(functionCall('set_slack_channel', { channelId: 'C123' }));
  const proposal = await chat();
  assert.deepEqual(proposal.body.confirmation.arguments, { channelId: 'C123' });
  assert.equal(calls.length, 0);
  assert.equal((await post('/confirm', { id: proposal.body.confirmation.id, decision: 'allow' })).status, 200);
  assert.deepEqual(calls[0].body, { channelId: 'C123' });
});

test('does not repeat MCP calls when a later Gemini request fails', async () => {
  reset(functionCall('get_push_categories'), new Error('model failed'), functionCall('get_push_categories'), answer('Delivery is enabled.'));
  assert.equal((await chat()).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(modelRequests.length, 4);
});

test('reuses the event search during Gemini failover', async () => {
  eventResponse = { events: [], truncated: false };
  reset(functionCall('get_event_history'), new Error('model failed'),
    functionCall('get_event_history'), answer(JSON.stringify({ answer: 'No events found.', matchedEventIds: [] })));
  assert.equal((await chat()).status, 200);
  assert.equal(calls.filter(call => call.path === '/events/search').length, 1);
});

test('redacts supplied credentials and history extras before sending the prompt', async () => {
  reset(answer('Hello.'));
  const result = await post('', { question: 'my password is supersecret', timeZone: 'UTC',
    history: [{ role: 'user', text: 'token=privatevalue', token: 'hidden-extra' }] });
  assert.equal(result.status, 200);
  const sent = JSON.stringify(modelRequests);
  assert.ok(!sent.includes('supersecret') && !sent.includes('privatevalue') && !sent.includes('hidden-extra'));
});
