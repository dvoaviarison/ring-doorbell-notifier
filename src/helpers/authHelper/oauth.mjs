import { createCipheriv, createDecipheriv, createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import express from 'express';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import { signPayload, verifySignedPayload } from './google.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const accountId = user => hash(user.sub);
const escapeHtml = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function getOAuthOrigin(env) {
  let url;
  try { url = new URL(env.MCP_PUBLIC_ORIGIN); } catch { throw new Error('MCP_PUBLIC_ORIGIN must be an explicit HTTPS origin.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.origin !== env.MCP_PUBLIC_ORIGIN || url.username || url.password ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && ['development', 'test'].includes(env.NODE_ENV)))) {
    throw new Error('MCP_PUBLIC_ORIGIN must be an HTTPS origin (HTTP localhost is allowed only outside production).');
  }
  return url.origin;
}

function createSealer(secret) {
  const key = createHmac('sha256', secret).update('a-eye oauth storage v1').digest();
  return {
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return { iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') };
    },
    open(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64url'));
      cipher.setAuthTag(Buffer.from(value.tag, 'base64url'));
      return JSON.parse(Buffer.concat([cipher.update(Buffer.from(value.ciphertext, 'base64url')), cipher.final()]).toString('utf8'));
    }
  };
}

export async function createMongoOAuthAdapter(records, secret) {
  const sealer = createSealer(secret);
  await Promise.all([
    records.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    records.createIndex({ model: 1, uid: 1 }),
    records.createIndex({ model: 1, userCode: 1 }),
    records.createIndex({ grantId: 1 })
  ]);
  return class MongoAdapter {
    constructor(model) { this.model = model; }
    key(id) { return `${this.model}:${hash(id)}`; }
    async upsert(id, payload, expiresIn) {
      const update = { model: this.model, sealed: sealer.seal(payload),
        ...(payload.uid ? { uid: hash(payload.uid) } : {}),
        ...(payload.userCode ? { userCode: hash(payload.userCode) } : {}),
        ...(payload.grantId ? { grantId: hash(payload.grantId) } : {}) };
      if (typeof expiresIn === 'number') update.expiresAt = new Date(Date.now() + expiresIn * 1000);
      await records.updateOne({ _id: this.key(id) }, {
        $set: update, ...(update.expiresAt ? {} : { $unset: { expiresAt: '' } })
      }, { upsert: true });
    }
    async find(id) {
      const row = await records.findOne({ _id: this.key(id), $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] });
      return row && { ...sealer.open(row.sealed), ...(row.consumed ? { consumed: row.consumed } : {}) };
    }
    async findByUid(uid) {
      const row = await records.findOne({ model: this.model, uid: hash(uid), $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] });
      return row && { ...sealer.open(row.sealed), ...(row.consumed ? { consumed: row.consumed } : {}) };
    }
    async findByUserCode(userCode) {
      const row = await records.findOne({ model: this.model, userCode: hash(userCode), $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] });
      return row && { ...sealer.open(row.sealed), ...(row.consumed ? { consumed: row.consumed } : {}) };
    }
    async consume(id) {
      const result = await records.updateOne({
        _id: this.key(id), consumed: { $exists: false }, expiresAt: { $gt: new Date() }
      }, { $set: { consumed: Math.floor(Date.now() / 1000) } });
      if (result.modifiedCount !== 1) throw new errors.InvalidGrant();
    }
    async destroy(id) { await records.deleteOne({ _id: this.key(id) }); }
    async revokeByGrantId(grantId) { await records.deleteMany({ grantId: hash(grantId) }); }
  };
}

const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;

function validRegistration(body) {
  const allowed = new Set(['redirect_uris', 'client_name', 'client_uri', 'logo_uri', 'contacts',
    'software_id', 'software_version', 'token_endpoint_auth_method', 'grant_types', 'response_types', 'scope', 'application_type']);
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.has(key)) ||
      (body.application_type && !['web', 'native'].includes(body.application_type)) ||
      (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') ||
      (body.grant_types && (!Array.isArray(body.grant_types) || !body.grant_types.includes('authorization_code') ||
        body.grant_types.some(type => !['authorization_code', 'refresh_token'].includes(type)))) ||
      (body.response_types && (!Array.isArray(body.response_types) || body.response_types.some(type => type !== 'code'))) ||
      !Array.isArray(body.redirect_uris) || !body.redirect_uris.length || body.redirect_uris.length > 10) return false;
  return body.redirect_uris.every(uri => {
    try {
      const url = new URL(uri);
      return !url.username && !url.password && !url.hash &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
    } catch { return false; }
  });
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'];

// Plain HTTP is accepted only from a direct loopback socket with no proxy headers (the MCP helper's internal
// REST calls), or when the configured issuer itself is a development HTTP loopback origin.
export function isSecureBearerRequest(req, origin) {
  if (req.secure || origin.startsWith('http:')) return true;
  return LOOPBACK.has(req.socket?.remoteAddress) && FORWARDING_HEADERS.every(name => req.headers[name] === undefined);
}

export async function createOAuth({ env, records, accounts, googleAuth, logger }) {
  const origin = getOAuthOrigin(env);
  const resource = `${origin}/mcp`;
  const secret = env.A_EYE_SESSION_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('A_EYE_SESSION_SECRET must be at least 32 bytes.');
  if (!(env.GOOGLE_ALLOWED_ORIGINS ?? '').split(',').map(x => x.trim()).includes(origin)) {
    throw new Error('MCP_PUBLIC_ORIGIN must also be included in GOOGLE_ALLOWED_ORIGINS.');
  }
  const adapter = await createMongoOAuthAdapter(records, secret);
  const sealer = createSealer(secret);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: randomBytes(16).toString('hex') };
  try {
    await records.updateOne({ _id: 'server:signing-key' }, { $setOnInsert: { sealed: sealer.seal(key) } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  const savedKey = await records.findOne({ _id: 'server:signing-key' });
  const signingKey = savedKey?.sealed && sealer.open(savedKey.sealed);
  if (!signingKey) throw new Error('Could not load OAuth signing key.');
  const policy = interactionPolicy.base();
  policy.get('login').checks.add(new interactionPolicy.Check('google_session', 'Verified Google sign-in is required', async ctx => {
    const user = googleAuth.getUser(ctx.req);
    if (!user || ctx.oidc.session.accountId !== accountId(user)) return true;
    const account = await accounts.findOne({ _id: accountId(user) });
    return account?.email !== user.email.toLowerCase();
  }));
  const provider = new Provider(origin, {
    adapter,
    jwks: { keys: [signingKey] },
    cookies: { keys: [secret], long: { secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'lax' },
      short: { secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'lax' } },
    interactions: { policy, url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}` },
    routes: { authorization: '/oauth/authorize', token: '/oauth/token', registration: '/oauth/register', jwks: '/oauth/jwks' },
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      registration: { enabled: true, issueRegistrationAccessToken: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { scope: 'access', audience: resource, accessTokenTTL: 600, accessTokenFormat: 'opaque' };
        }
      }
    },
    responseTypes: ['code'],
    grantTypes: ['authorization_code', 'refresh_token'],
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: () => true,
    expiresWithSession: () => false,
    clientAuthMethods: ['none'],
    scopes: ['openid', 'access'],
    pkce: { required: () => true },
    renderError(ctx, out, error) {
      ctx.status = error.statusCode || 400;
      ctx.type = 'text/plain';
      ctx.body = `OAuth request failed: ${out.error || 'server_error'}`;
    },
    ttl: {
      AccessToken: 600, AuthorizationCode: 120, Interaction: 600, Grant: REFRESH_TOKEN_TTL, Session: 86400,
      // Rotation never extends the original absolute expiry, so a grant is bounded to 30 days.
      RefreshToken: (ctx, token) => {
        const rotated = ctx?.oidc?.entities.RotatedRefreshToken;
        if (!rotated) return REFRESH_TOKEN_TTL;
        token.exp = rotated.exp;
        return rotated.remainingTTL;
      }
    },
    findAccount: async (_ctx, id) => {
      const account = await accounts.findOne({ _id: id });
      return account && { accountId: id, claims: async () => ({ sub: id }) };
    }
  });
  provider.proxy = true;

  const callback = provider.callback();
  function setup(app) {
    const onlyOrigin = (req, res, next) => {
      if (req.get('host') !== new URL(origin).host) return res.status(400).json({ error: 'Invalid OAuth host.' });
      if (origin.startsWith('https:') && !req.secure) return res.status(400).json({ error: 'HTTPS is required.' });
      next();
    };
    app.get('/.well-known/oauth-protected-resource/mcp', onlyOrigin, (_req, res) => {
      res.set('Access-Control-Allow-Origin', '*').json({
        resource, authorization_servers: [origin], scopes_supported: ['access'], bearer_methods_supported: ['header']
      });
    });
    app.all(['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration', '/oauth/jwks',
      '/oauth/token', '/oauth/authorize', '/oauth/authorize/:uid'], onlyOrigin, (req, res) => {
      if (req.path === '/oauth/authorize' && req.method === 'GET') {
        const url = new URL(req.url, origin);
        if (!url.searchParams.has('scope')) url.searchParams.set('scope', 'access');
        req.url = `${url.pathname}${url.search}`;
      }
      callback(req, res);
    });
    app.options('/oauth/register', onlyOrigin, (_req, res) => {
      res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }).status(204).end();
    });
    app.post('/oauth/register', onlyOrigin, express.json({ limit: '56kb' }), (req, res) => {
      res.set('Access-Control-Allow-Origin', '*');
      if (!validRegistration(req.body)) return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Public authorization-code clients require secure redirect URIs.' });
      req.body.token_endpoint_auth_method = 'none';
      req.body.grant_types = req.body.grant_types?.includes('refresh_token') ? ['authorization_code', 'refresh_token'] : ['authorization_code'];
      req.body.response_types = ['code'];
      callback(req, res);
    });
    app.all('/oauth/interaction/:uid', onlyOrigin, express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
      res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
      try {
        const interaction = await provider.interactionDetails(req, res);
        if (interaction.uid !== req.params.uid) return res.status(400).send('Invalid interaction.');
        const user = googleAuth.getUser(req);
        if (!user) {
          if (req.method !== 'GET') return res.status(401).send('Google sign-in required.');
          return res.redirect(`/auth/google?return_to=${encodeURIComponent(`/oauth/interaction/${interaction.uid}`)}`);
        }
        if (interaction.prompt.name === 'login' && req.method === 'GET') {
          await accounts.updateOne({ _id: accountId(user) }, { $set: { email: user.email.toLowerCase() } }, { upsert: true });
          return await provider.interactionFinished(req, res, { login: { accountId: accountId(user) } }, { mergeWithLastSubmission: false });
        }
        if (interaction.prompt.name !== 'consent' || interaction.session?.accountId !== accountId(user)) return res.status(403).send('Sign-in does not match this authorization.');
        if (req.method === 'GET') {
          const client = await provider.Client.find(interaction.params.client_id);
          // Browsers may enforce form-action on redirects through to the validated OAuth callback.
          const redirectOrigin = new URL(interaction.params.redirect_uri).origin;
          res.set('Content-Security-Policy', `default-src 'none'; form-action 'self' ${redirectOrigin}; base-uri 'none'; frame-ancestors 'none'`);
          const csrf = signPayload({ uid: interaction.uid, sub: user.sub, nonce: randomBytes(16).toString('base64url'), exp: Math.floor(Date.now() / 1000) + 600 }, secret);
          return res.type('html').send(`<!doctype html><title>Authorize application</title><h1>Authorize ${escapeHtml(client?.clientName || 'application')}?</h1><p>Signed in as ${escapeHtml(user.email)}. This application can access your Ring data for up to 30 days (until you stop it or it is revoked) and perform actions permitted to your account, including administrator actions if you are an administrator.</p><p>Client: ${escapeHtml(interaction.params.client_id)}<br>Redirect: ${escapeHtml(interaction.params.redirect_uri)}<br>Resource: ${escapeHtml(resource)}</p><form method="post"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button name="decision" value="allow">Allow</button><button name="decision" value="deny">Deny</button></form>`);
        }
        const csrf = verifySignedPayload(req.body?.csrf, secret);
        if (req.method !== 'POST' || req.get('origin') !== origin || csrf?.uid !== interaction.uid || csrf?.sub !== user.sub || !['allow', 'deny'].includes(req.body?.decision)) return res.status(403).send('Invalid consent request.');
        try {
          await records.insertOne({ _id: `consent:${hash(interaction.uid)}`, expiresAt: new Date(Date.now() + 10 * 60 * 1000) });
        } catch (error) {
          if (error.code === 11000) return res.status(409).send('This consent request was already submitted.');
          logger.warn('OAuth consent storage failed.');
          return res.status(503).send('Could not save your consent.');
        }
        if (req.body.decision === 'deny') return await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'User denied access' }, { mergeWithLastSubmission: false });
        const details = interaction.prompt.details;
        const grant = interaction.grantId ? await provider.Grant.find(interaction.grantId) : new provider.Grant({ accountId: accountId(user), clientId: interaction.params.client_id });
        if (!grant) return res.status(400).send('Authorization grant expired.');
        if (details.missingOIDCScope) grant.addOIDCScope(details.missingOIDCScope.join(' '));
        if (details.missingOIDCClaims) grant.addOIDCClaims(details.missingOIDCClaims);
        for (const [indicator, scopes] of Object.entries(details.missingResourceScopes ?? {})) grant.addResourceScope(indicator, scopes.join(' '));
        return await provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } });
      } catch {
        logger.warn('OAuth interaction failed.');
        return res.status(400).send('Authorization interaction is invalid or expired.');
      }
    });
  }

  async function authenticate(req, res, next) {
    if (!isSecureBearerRequest(req, origin)) {
      return res.status(400).json({ error: 'HTTPS is required for bearer authentication.' });
    }
    const fail = () => res.set('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`).status(401).json({ error: 'A valid OAuth bearer token is required.' });
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(req.get('authorization') ?? '');
    if (!match) return fail();
    try {
      const token = await provider.AccessToken.find(match[1]);
      if (!token || token.isExpired || token.aud !== resource || !token.scopes.has('access') || !token.accountId) return fail();
      const grant = await provider.Grant.find(token.grantId);
      const account = await accounts.findOne({ _id: token.accountId });
      if (!grant || grant.isExpired || grant.accountId !== token.accountId || grant.clientId !== token.clientId || !account?.email) return fail();
      req.accountEmail = account.email;
      req.bearerAuthenticated = true;
      return next();
    } catch {
      logger.warn('OAuth bearer validation failed.');
      return res.status(503).json({ error: 'Could not validate bearer authentication.' });
    }
  }
  return { setup, authenticate, provider, resource };
}
