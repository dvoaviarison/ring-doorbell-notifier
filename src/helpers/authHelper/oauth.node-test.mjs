import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import { createMongoOAuthAdapter, createOAuth, getOAuthOrigin, isSecureBearerRequest } from './oauth.mjs';
import { createAccessMiddleware } from './google.mjs';
import { createAdminRouter } from './admin.mjs';
import { createMcpRouter } from '../mcpHelper/index.mjs';

const clone = value => value === undefined ? undefined : structuredClone(value);
const field = (row, path) => path.split('.').reduce((value, part) => value?.[part], row);
function matches(row, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(item => matches(row, item));
    const actual = field(row, key);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('$exists' in value) return (actual !== undefined) === value.$exists;
      if ('$gt' in value) return actual > value.$gt;
    }
    return actual === value;
  });
}
class Collection {
  rows = new Map();
  async createIndex() {}
  async findOne(filter) { return clone([...this.rows.values()].find(row => matches(row, filter))); }
  async insertOne(row) {
    if (this.rows.has(row._id)) throw Object.assign(new Error('duplicate key'), { code: 11000 });
    this.rows.set(row._id, clone(row));
  }
  async updateOne(filter, update, options = {}) {
    let row = [...this.rows.values()].find(item => matches(item, filter));
    const inserted = !row && options.upsert;
    if (inserted) row = { _id: filter._id };
    if (!row) return { modifiedCount: 0 };
    if (inserted) Object.assign(row, clone(update.$setOnInsert ?? {}));
    for (const [path, value] of Object.entries(update.$set ?? {})) {
      const parts = path.split('.');
      let target = row;
      for (const part of parts.slice(0, -1)) target = target[part] ??= {};
      target[parts.at(-1)] = clone(value);
    }
    for (const key of Object.keys(update.$unset ?? {})) delete row[key];
    this.rows.set(row._id, row);
    return { modifiedCount: inserted ? 0 : 1 };
  }
  async deleteOne(filter) { for (const row of this.rows.values()) if (matches(row, filter)) this.rows.delete(row._id); }
  async deleteMany(filter) { return this.deleteOne(filter); }
}

test('OAuth PKCE, consent, bearer identity and replay protections', async t => {
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = `http://localhost:${port}`;
  const internal = `http://127.0.0.1:${port}`;
  const records = new Collection();
  const accounts = new Collection();
  const googleAuth = {
    getUser: req => req.headers.cookie?.includes('test_login=ok') ? { sub: 'google-subject', email: 'person@example.com' } : undefined,
    middleware: (req, res, next) => {
      if (!req.headers.cookie?.includes('test_login=ok')) return res.sendStatus(401);
      req.accountEmail = 'person@example.com';
      next();
    }
  };
  const oauth = await createOAuth({ env: { NODE_ENV: 'test', MCP_PUBLIC_ORIGIN: origin, GOOGLE_ALLOWED_ORIGINS: origin, A_EYE_SESSION_SECRET: 'a'.repeat(32) },
    records, accounts, googleAuth, logger: { warn() {} } });
  oauth.setup(app);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(createAccessMiddleware(googleAuth, async () => 'slack@example.com', oauth));
  const admins = { isAdmin: async email => email === 'person@example.com', add: async () => {}, list: async () => [] };
  app.use('/settings/admin', createAdminRouter(admins, {}, { error() {} }, [origin]));
  app.use('/mcp', createMcpRouter({ port, allowedOrigin: origin, logger: { error() {} } }));
  app.get('/events', (req, res) => res.json({ email: req.accountEmail }));
  let cookies = 'test_login=ok';
  async function request(url, options = {}) {
    const response = await fetch(url.startsWith('http') ? url : `${origin}${url}`, {
      redirect: 'manual', ...options, headers: { cookie: cookies, ...options.headers }
    });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';')[0];
      const name = pair.split('=')[0];
      cookies = cookies.split('; ').filter(item => !item.startsWith(`${name}=`)).concat(pair).join('; ');
    }
    return response;
  }
  const metadata = await (await request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource, `${origin}/mcp`);
  assert.deepEqual(metadata.authorization_servers, [origin]);
  const serverMetadata = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(serverMetadata.issuer, origin);
  assert.equal(serverMetadata.authorization_endpoint, `${origin}/oauth/authorize`);
  assert.equal(serverMetadata.registration_endpoint, `${origin}/oauth/register`);
  assert.equal(serverMetadata.pushed_authorization_request_endpoint, undefined);
  assert.equal(serverMetadata.userinfo_endpoint, undefined);
  assert.equal((await request('/mcp')).status, 401);
  assert.equal((await request('/mcp', { headers: { 'x-slack-signature': 'x' } })).status, 401);
  assert.equal((await request('/events')).status, 200);
  assert.equal((await request('/events', { headers: { authorization: 'Bearer invalid' } })).status, 401);
  assert.equal((await request('/settings/admin/admins', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await request(`${internal}/.well-known/oauth-protected-resource/mcp`)).status, 400);

  const register = body => request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await register({ redirect_uris: ['http://evil.example/callback'] })).status, 400);
  assert.equal((await register({ redirect_uris: ['https://example.com/cb'], jwks_uri: 'https://evil.example' })).status, 400);
  assert.equal((await register({ redirect_uris: ['https://example.com/cb'], grant_types: ['authorization_code', 'client_credentials'] })).status, 400);
  assert.equal((await register({ redirect_uris: ['https://example.com/cb'], grant_types: ['refresh_token'] })).status, 400);
  const registration = await register({ redirect_uris: ['http://127.0.0.1:12345/callback'], client_name: '<test>', grant_types: ['authorization_code', 'refresh_token'] });
  assert.equal(registration.status, 201, await registration.clone().text());
  const client = await registration.json();
  assert.equal(client.token_endpoint_auth_method, 'none');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uris[0], code_challenge: challenge, code_challenge_method: 'S256', resource: metadata.resource, state: 'test-state' });
  const noPkce = new URLSearchParams(params); noPkce.delete('code_challenge');
  const noPkceResponse = await request(`/oauth/authorize?${noPkce}`);
  assert.match(noPkceResponse.headers.get('location') ?? await noPkceResponse.text(), /invalid_request/);
  const wrongRedirect = new URLSearchParams(params); wrongRedirect.set('redirect_uri', 'https://evil.example/');
  assert.equal((await request(`/oauth/authorize?${wrongRedirect}`)).status, 400);
  const wrongResource = new URLSearchParams(params); wrongResource.set('resource', 'https://evil.example/mcp');
  const wrongResourceResponse = await request(`/oauth/authorize?${wrongResource}`);
  assert.match(wrongResourceResponse.headers.get('location') ?? await wrongResourceResponse.text(), /invalid_target/);
  let response = await request(`/oauth/authorize?${params}`);
  let location = response.headers.get('location');
  for (let i = 0; i < 10 && location && !location.startsWith('http://127.0.0.1:12345'); i++) {
    response = await request(location);
    if (response.status === 200) break;
    location = response.headers.get('location');
  }
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get('referrer-policy'), 'same-origin');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; form-action 'self' http://127.0.0.1:12345; base-uri 'none'; frame-ancestors 'none'");
  const form = await response.text();
  assert.match(form, /&lt;test&gt;/);
  const csrf = form.match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const consentUrl = new URL(response.url);
  const body = new URLSearchParams({ csrf, decision: 'allow' });
  assert.equal((await request(consentUrl.href, { method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/x-www-form-urlencoded' }, body })).status, 403);
  assert.equal((await request(consentUrl.href, { method: 'POST', headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' }, body })).status, 403);
  response = await request(consentUrl.href, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body });
  location = response.headers.get('location');
  assert.equal((await request(consentUrl.href, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body })).status, 409);
  for (let i = 0; i < 10 && location && !location.startsWith('http://127.0.0.1:12345'); i++) {
    response = await request(location);
    location = response.headers.get('location');
  }
  assert.ok(location?.startsWith('http://127.0.0.1:12345'), `${response.status} ${location}`);
  const code = new URL(location).searchParams.get('code');
  assert.ok(code);
  const exchange = codeVerifier => request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, code, redirect_uri: client.redirect_uris[0], code_verifier: codeVerifier, resource: metadata.resource }) });
  assert.equal((await exchange('wrong-verifier')).status, 400);
  response = await exchange(verifier);
  assert.equal(response.status, 200, await response.clone().text());
  const issued = await response.json();
  const token = issued.access_token;
  assert.ok(token);
  assert.ok(issued.refresh_token);
  response = await request(`${internal}/events`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).email, 'person@example.com');
  const mcp = await request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`,
    'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_events', arguments: {} } }) });
  assert.equal(mcp.status, 200);
  assert.equal(JSON.parse((await mcp.json()).result.content[0].text).email, 'person@example.com');
  assert.equal((await request(`${internal}/settings/admin/admins`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })).status, 204);
  admins.isAdmin = async () => false;
  assert.equal((await request(`${internal}/settings/admin/admins`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  const Adapter = await createMongoOAuthAdapter(records, 'a'.repeat(32));
  const tokenStore = new Adapter('AccessToken');
  const tokenData = await tokenStore.find(token);
  tokenData.aud = 'https://other.example/mcp';
  await tokenStore.upsert(token, tokenData, 600);
  assert.equal((await request('/mcp', { headers: { authorization: `Bearer ${token}` } })).status, 401);
  tokenData.aud = metadata.resource;
  await tokenStore.upsert(token, tokenData, 600);
  const expiry = tokenData.exp;
  tokenData.exp = Math.floor(Date.now() / 1000) - 1;
  await tokenStore.upsert(token, tokenData, 600);
  assert.equal((await request('/mcp', { headers: { authorization: `Bearer ${token}` } })).status, 401);
  tokenData.exp = expiry;
  await tokenStore.upsert(token, tokenData, 600);
  assert.equal((await exchange(verifier)).status, 400);
  assert.equal((await request('/mcp', { headers: { authorization: `Bearer ${token}` } })).status, 401);

  async function authorize(grantTypes) {
    const registered = await (await register({ redirect_uris: ['http://127.0.0.1:12345/callback'], grant_types: grantTypes })).json();
    const codeVerifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({ client_id: registered.client_id, response_type: 'code', redirect_uri: registered.redirect_uris[0],
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256', resource: metadata.resource });
    let step = await request(`/oauth/authorize?${query}`);
    let next = step.headers.get('location');
    for (let i = 0; i < 10 && next && !next.startsWith('http://127.0.0.1:12345') && step.status !== 200; i++) {
      step = await request(next);
      next = step.headers.get('location');
    }
    const consentPage = await step.text();
    const consent = new URLSearchParams({ csrf: consentPage.match(/name="csrf" value="([^"]+)"/)[1], decision: 'allow' });
    step = await request(new URL(step.url).href, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: consent });
    next = step.headers.get('location');
    for (let i = 0; i < 10 && !next.startsWith('http://127.0.0.1:12345'); i++) {
      step = await request(next);
      next = step.headers.get('location');
    }
    const tokens = await request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: registered.client_id, code: new URL(next).searchParams.get('code'),
        redirect_uri: registered.redirect_uris[0], code_verifier: codeVerifier, resource: metadata.resource }) });
    assert.equal(tokens.status, 200);
    return { client: registered, tokens: await tokens.json() };
  }
  const refresh = (clientId, refreshToken, extra = {}) => request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, ...extra }) });
  const bearer = access => request(`${internal}/events`, { headers: { authorization: `Bearer ${access}` } });

  assert.equal((await authorize(['authorization_code'])).tokens.refresh_token, undefined);

  const first = await authorize(['authorization_code', 'refresh_token']);
  const refreshed = await refresh(first.client.client_id, first.tokens.refresh_token, { resource: metadata.resource });
  assert.equal(refreshed.status, 200);
  const rotated = await refreshed.json();
  assert.notEqual(rotated.refresh_token, first.tokens.refresh_token);
  assert.notEqual(rotated.access_token, first.tokens.access_token);
  assert.equal(rotated.expires_in, 600);
  assert.equal((await bearer(rotated.access_token)).status, 200);
  const stored = await new Adapter('RefreshToken').find(rotated.refresh_token);
  const lifetime = stored.exp - stored.iat;
  assert.ok(lifetime <= 30 * 24 * 60 * 60 && lifetime > 29 * 24 * 60 * 60);
  assert.equal(stored.resource, metadata.resource);
  assert.equal((await refresh(first.client.client_id, rotated.refresh_token, { resource: 'https://other.example/mcp' })).status, 400);
  assert.equal((await refresh('another-client', rotated.refresh_token)).status, 401);
  const second = await (await refresh(first.client.client_id, rotated.refresh_token)).json();
  assert.ok(second.refresh_token);

  // Replaying an already-rotated refresh token revokes the whole grant, including the newest tokens.
  const replay = await refresh(first.client.client_id, rotated.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
  assert.equal((await refresh(first.client.client_id, second.refresh_token)).status, 400);
  assert.equal((await bearer(second.access_token)).status, 401);
  assert.equal((await bearer(rotated.access_token)).status, 401);
});

test('Mongo authorization code consumption is atomic and secrets are encrypted', async () => {
  const records = new Collection();
  const Adapter = await createMongoOAuthAdapter(records, 'a'.repeat(32));
  const adapter = new Adapter('AuthorizationCode');
  await adapter.upsert('sensitive-code', { jti: 'sensitive-code', grantId: 'secret-grant' }, 120);
  assert.equal(JSON.stringify([...records.rows.values()]).includes('sensitive-code'), false);
  assert.equal(JSON.stringify([...records.rows.values()]).includes('secret-grant'), false);
  const results = await Promise.allSettled([adapter.consume('sensitive-code'), adapter.consume('sensitive-code')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok((await adapter.find('sensitive-code')).consumed);
});

test('OAuth origin rejects insecure and non-origin URLs', () => {
  assert.throws(() => getOAuthOrigin({ MCP_PUBLIC_ORIGIN: 'http://example.com' }));
  assert.throws(() => getOAuthOrigin({ MCP_PUBLIC_ORIGIN: 'http://localhost:3000', NODE_ENV: 'production' }));
  assert.throws(() => getOAuthOrigin({ MCP_PUBLIC_ORIGIN: 'http://localhost:3000' }));
  assert.equal(getOAuthOrigin({ MCP_PUBLIC_ORIGIN: 'http://localhost:3000', NODE_ENV: 'development' }), 'http://localhost:3000');
  assert.throws(() => getOAuthOrigin({ MCP_PUBLIC_ORIGIN: 'https://example.com/path' }));
  assert.equal(getOAuthOrigin({ MCP_PUBLIC_ORIGIN: 'https://example.com' }), 'https://example.com');
});

test('HTTPS proxy enforces the public host and sets secure interaction cookies', async t => {
  const app = express();
  app.set('trust proxy', 1);
  app.use((req, _res, next) => { req.headers.host = req.headers['x-test-host']; next(); });
  const origin = 'https://ring.example.com';
  const oauth = await createOAuth({ env: { NODE_ENV: 'production', MCP_PUBLIC_ORIGIN: origin,
    GOOGLE_ALLOWED_ORIGINS: origin, A_EYE_SESSION_SECRET: 'b'.repeat(32) },
  records: new Collection(), accounts: new Collection(), googleAuth: { getUser: () => undefined }, logger: { warn() {} } });
  oauth.setup(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-test-host': 'ring.example.com', 'x-forwarded-proto': 'https' };
  assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { headers: { 'x-test-host': 'ring.example.com' } })).status, 400);
  const discovery = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { headers });
  assert.equal(discovery.status, 200, await discovery.clone().text());
  const registration = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://client.example/callback'] }) });
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uris[0],
    code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'), code_challenge_method: 'S256' });
  const response = await fetch(`${base}/oauth/authorize?${params}`, { headers, redirect: 'manual' });
  assert.equal(response.status, 303);
  assert.match(response.headers.get('set-cookie'), /secure/i);
});

test('Bearer requests require HTTPS except direct internal loopback calls', async t => {
  const origin = 'https://ring.example.com';
  assert.equal(isSecureBearerRequest({ secure: false, headers: {}, socket: { remoteAddress: '203.0.113.5' } }, origin), false);
  assert.equal(isSecureBearerRequest({ secure: true, headers: {}, socket: { remoteAddress: '203.0.113.5' } }, origin), true);
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isSecureBearerRequest({ secure: false, headers: {}, socket: { remoteAddress } }, origin), true);
  }
  assert.equal(isSecureBearerRequest({ secure: false, headers: { 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '203.0.113.5' } }, origin), false);
  assert.equal(isSecureBearerRequest({ secure: false, headers: { 'x-forwarded-for': '203.0.113.5' }, socket: { remoteAddress: '127.0.0.1' } }, origin), false);

  const app = express();
  app.set('trust proxy', 1);
  const oauth = await createOAuth({ env: { NODE_ENV: 'production', MCP_PUBLIC_ORIGIN: origin,
    GOOGLE_ALLOWED_ORIGINS: origin, A_EYE_SESSION_SECRET: 'c'.repeat(32) },
  records: new Collection(), accounts: new Collection(), googleAuth: { getUser: () => undefined }, logger: { warn() {} } });
  app.use(createAccessMiddleware({ middleware: (_req, res) => res.sendStatus(401) }, async () => undefined, oauth));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = headers => fetch(`http://127.0.0.1:${server.address().port}/events`, { headers: { authorization: 'Bearer invalid', ...headers } });
  assert.equal((await call({})).status, 401);
  assert.equal((await call({ 'x-forwarded-proto': 'https' })).status, 401);
  assert.equal((await call({ 'x-forwarded-proto': 'http' })).status, 400);
  assert.equal((await call({ 'x-forwarded-for': '127.0.0.1' })).status, 400);
});

test('OAuth and MCP are disabled additively when not configured', async t => {
  const app = express();
  app.use(createAccessMiddleware({ middleware: (req, res) => res.status(req.headers.cookie ? 200 : 401).end() }, async () => undefined));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/mcp`)).status, 404);
  assert.equal((await fetch(`${base}/events`, { headers: { cookie: 'session=1', authorization: 'Bearer ignored' } })).status, 200);
  assert.equal((await fetch(`${base}/events`)).status, 401);
  await assert.rejects(createOAuth({ env: { NODE_ENV: 'production', MCP_PUBLIC_ORIGIN: 'ring.example.com', GOOGLE_ALLOWED_ORIGINS: '', A_EYE_SESSION_SECRET: 'd'.repeat(32) },
    records: new Collection(), accounts: new Collection(), googleAuth: {}, logger: {} }), /MCP_PUBLIC_ORIGIN/);
});
