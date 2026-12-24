import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, McpError, SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getLatestDoorbellPress, subscribeToDoorbellPresses } from './doorbellPresses.mjs';

const text = z.string();
const email = text.describe('Google account email.');
const cameraName = text.describe('Ring camera name.');
const sessionId = text.describe('Live WebRTC session ID.');
const eventId = text.regex(/^[a-f\d]{24}$/i).describe('Event ID from the authenticated account.');
const categories = z.array(z.enum(['delivery', 'vehicle', 'person', 'animal', 'trash', 'uncategorized']));
const doorbellPressUri = 'ring://doorbell/presses/latest';
const sessionTtlMs = 30 * 60 * 1000;
const sessions = new Map();
const serverDisposers = new WeakMap();

const actions = [
  { name: 'ring_status', description: 'Check the connected Ring account.', method: 'GET', path: () => '/auth/ring/status', input: {} },
  { name: 'list_cameras', description: 'List cameras accessible to the signed-in account.', method: 'GET', path: () => '/cameras', input: {} },
  { name: 'refresh_cameras', description: 'Reconnect the Ring account with the saved token to discover newly added cameras and refresh camera notifications. Requires Ring account ownership.', method: 'POST', path: () => '/cameras/refresh', input: {} },
  { name: 'capture', description: 'Start a camera recording. Requires administrator permission.', method: 'POST', path: () => '/capture', input: { cameraName }, body: a => a },
  { name: 'list_events', description: 'List events belonging to the signed-in account. Use day or both start and end for a local calendar day.', method: 'GET', path: () => '/events', input: { day: text.optional(), start: text.optional(), end: text.optional() }, query: a => a },
  { name: 'delete_events', description: 'Permanently delete up to 100 events and their MEGA recordings and thumbnails from the signed-in Ring account.', method: 'DELETE', path: () => '/events', input: { ids: z.array(eventId).min(1).max(100) }, body: a => a },
  { name: 'search_event_history', description: 'Search up to 500 recent events belonging to the signed-in account, optionally within inclusive start and exclusive end UTC ISO timestamps.', method: 'GET', path: () => '/events/search', input: { start: text.optional(), end: text.optional() }, query: a => a },
  { name: 'event_thumbnail', description: 'Retrieve a thumbnail for an event in the signed-in account.', method: 'GET', path: a => `/events/${encodeURIComponent(a.id)}/thumbnail`, input: { id: eventId }, image: true },
  { name: 'event_video', description: 'Read up to 1 MiB of a video from an event in the signed-in account. Continue using the next byte offset until the returned range reaches the total size.', method: 'GET', path: a => `/events/${encodeURIComponent(a.id)}/video`, input: { id: eventId, offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1048575).optional() }, video: true },
  { name: 'camera_snapshot', description: 'Retrieve a camera snapshot.', method: 'GET', path: () => '/cameras/live/snapshot', input: { cameraName }, query: a => a, image: true },
  { name: 'camera_battery', description: 'Get a camera battery level.', method: 'GET', path: () => '/cameras/live/battery', input: { cameraName }, query: a => a },
  { name: 'start_live_view', description: 'Start a WebRTC live session with a camera.', method: 'POST', path: () => '/cameras/live/start', input: { cameraName, sessionId, sdp: text.describe('WebRTC SDP offer.') }, body: a => a },
  { name: 'stop_live_view', description: 'Stop your WebRTC live session.', method: 'POST', path: () => '/cameras/live/stop', input: { sessionId }, body: a => a },
  { name: 'activate_camera_speaker', description: 'Activate the speaker on your WebRTC live session.', method: 'POST', path: () => '/cameras/live/speaker', input: { sessionId }, body: a => a },
  { name: 'get_ring_access', description: 'Get your Ring membership and pending invitations.', method: 'GET', path: () => '/settings/ring-access', input: {} },
  { name: 'invite_member', description: 'Invite a Google account to the Ring account. Requires ownership.', method: 'POST', path: () => '/settings/ring-access/invitations', input: { email }, body: a => a },
  { name: 'accept_invitation', description: 'Accept an invitation addressed to your account.', method: 'POST', path: a => `/settings/ring-access/invitations/${encodeURIComponent(a.ringAccountId)}/accept`, input: { ringAccountId: text.regex(/^[1-9]\d*$/) } },
  { name: 'remove_member', description: 'Remove a member or cancel an invitation. Requires ownership.', method: 'DELETE', path: () => '/settings/ring-access/members', input: { email }, body: a => a },
  { name: 'leave_ring_account', description: 'Leave the Ring account, or release ownership and remove all member access.', method: 'POST', path: () => '/settings/ring-access/leave', input: {} },
  { name: 'list_tenants', description: 'List Ring tenants and invitations. Requires administrator permission.', method: 'GET', path: () => '/settings/admin/tenants', input: {} },
  { name: 'list_admins', description: 'List administrators. Requires administrator permission.', method: 'GET', path: () => '/settings/admin/admins', input: {} },
  { name: 'add_admin', description: 'Grant administrator permission to a Google account. Requires administrator permission.', method: 'POST', path: () => '/settings/admin/admins', input: { email }, body: a => a },
  { name: 'get_slack_settings', description: 'Get Slack settings status. Requires ownership.', method: 'GET', path: () => '/settings/slack', input: {} },
  { name: 'get_slack_secrets', description: 'Reveal saved Slack secrets. Requires ownership.', method: 'GET', path: () => '/settings/slack/secrets', input: {} },
  { name: 'update_slack_settings', description: 'Update Slack settings. Requires ownership.', method: 'PUT', path: () => '/settings/slack', input: { channelId: text, botToken: text.optional(), signingSecret: text.optional() }, body: a => a },
  { name: 'set_slack_channel', description: 'Update the Slack channel without changing saved credentials. Requires ownership.', method: 'PUT', path: () => '/settings/slack', input: { channelId: text }, body: a => a },
  { name: 'get_storage_settings', description: 'Get MEGA storage configuration status and configured account count. Requires ownership.', method: 'GET', path: () => '/settings/mega', input: {} },
  { name: 'get_storage_secrets', description: 'Reveal saved MEGA accounts and credentials. Requires ownership.', method: 'GET', path: () => '/settings/mega/secrets', input: {} },
  { name: 'get_storage_usage', description: 'Get total and per-account MEGA storage usage. Requires ownership.', method: 'GET', path: () => '/settings/mega/usage', input: {} },
  { name: 'update_storage_settings', description: 'Replace the configured MEGA accounts, or set a single account with email and password. Requires ownership.', method: 'PUT', path: () => '/settings/mega', input: { accounts: z.array(z.object({ email: text, password: text })).max(20).optional(), email: text.optional(), password: text.optional() }, body: a => a },
  { name: 'get_push_config', description: 'Get browser push configuration.', method: 'GET', path: () => '/push/config', input: {} },
  { name: 'get_push_categories', description: 'Get your push notification categories.', method: 'GET', path: () => '/push/categories', input: {} },
  { name: 'set_push_categories', description: 'Set your push notification categories.', method: 'PUT', path: () => '/push/categories', input: { categories }, body: a => a },
  { name: 'add_push_subscription', description: 'Register a browser push subscription for your account.', method: 'POST', path: () => '/push/subscriptions', input: { endpoint: text, keys: z.object({ p256dh: text, auth: text }), expirationTime: z.number().nullable().optional() }, body: a => a },
  { name: 'remove_push_subscription', description: 'Remove a browser push subscription for your account.', method: 'DELETE', path: () => '/push/subscriptions', input: { endpoint: text }, body: a => a },
  { name: 'chat_about_events', description: 'Ask the configured event assistant about your Ring events.', method: 'POST', path: () => '/events/chat', input: { question: text, timeZone: text, start: text.optional(), end: text.optional(), history: z.array(z.object({ role: z.enum(['user', 'assistant']), text })).optional() }, body: a => a }
];

const maxResponseBytes = 5 * 1024 * 1024;

function requestBackend(url, options) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, options, response => {
      const status = response.statusCode;
      if (!status) {
        response.destroy();
        reject(new Error('Backend response has no status.'));
        return;
      }
      const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(response);
      if (!body) response.resume();
      resolve(new Response(body, { status, headers: response.headers }));
    });
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}

async function readResponse(response) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxResponseBytes) {
      await reader.cancel();
      throw new Error('Backend response exceeds the MCP size limit.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createMcpServer({ port, logger, headers, apiKey, apiKeys, accountEmail }) {
  const canSubscribeToDoorbellPresses = typeof accountEmail === 'string' &&
    (!apiKey || apiKey.permissions.includes('subscribe_doorbell_presses'));
  const server = new McpServer(
    { name: 'ring-doorbell-notifier', version: '1.0.0' },
    canSubscribeToDoorbellPresses ? { capabilities: { resources: { subscribe: true } } } : undefined
  );
  let unsubscribe;
  if (canSubscribeToDoorbellPresses) {
    server.registerResource(
      'Latest Ring doorbell press',
      doorbellPressUri,
      { description: 'The latest Ring doorbell press for the signed-in account.', mimeType: 'application/json' },
      async uri => ({
        contents: [{
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify({ event: getLatestDoorbellPress(accountEmail) })
        }]
      })
    );
    server.server.setRequestHandler(SubscribeRequestSchema, async request => {
      if (request.params.uri !== doorbellPressUri) {
        throw new McpError(ErrorCode.InvalidParams, 'Unknown subscribable resource.');
      }
      if (!unsubscribe) {
        unsubscribe = subscribeToDoorbellPresses(accountEmail, () =>
          server.server.sendResourceUpdated({ uri: doorbellPressUri }));
      }
      return {};
    });
    server.server.setRequestHandler(UnsubscribeRequestSchema, async request => {
      if (request.params.uri !== doorbellPressUri) {
        throw new McpError(ErrorCode.InvalidParams, 'Unknown subscribable resource.');
      }
      unsubscribe?.();
      unsubscribe = undefined;
      return {};
    });
  }
  for (const action of actions) {
    if (apiKey && !apiKey.permissions.includes(action.name)) continue;
    server.registerTool(action.name, {
      description: action.description,
      inputSchema: action.input,
      annotations: { readOnlyHint: action.method === 'GET', destructiveHint: action.method !== 'GET' }
    }, async args => {
      const url = new URL(action.path(args), `http://127.0.0.1:${port}`);
      if (action.query) {
        for (const [key, value] of Object.entries(action.query(args))) {
          if (value !== undefined) url.searchParams.set(key, value);
        }
      }
      try {
        const body = action.body?.(args);
        const serializedBody = body ? JSON.stringify(body) : undefined;
        const authorization = apiKey
          ? `Bearer ${apiKeys.issueCapability(apiKey, action.name, action.method, url.pathname)}`
          : undefined;
        const response = await requestBackend(url, {
          method: action.method,
          headers: {
            ...headers,
            ...(authorization ? { authorization } : {}),
            ...(serializedBody ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(serializedBody) } : {}),
            ...(action.video ? { range: `bytes=${args.offset ?? 0}-${(args.offset ?? 0) + 1048575}` } : {})
          },
          ...(serializedBody ? { body: serializedBody } : {}),
          signal: AbortSignal.timeout(60000)
        });
        const data = await readResponse(response);
        if (!response.ok) return { isError: true, content: [{ type: 'text', text: `Backend returned ${response.status}: ${data.toString('utf8')}` }] };
        if (action.image && data.length) {
          const mimeType = response.headers.get('content-type')?.split(';')[0];
          if (mimeType !== 'image/jpeg') throw new Error('Backend returned an unexpected image type.');
          return { content: [{ type: 'image', data: data.toString('base64'), mimeType }] };
        }
        if (action.video && data.length) {
          const mimeType = response.headers.get('content-type')?.split(';')[0];
          const range = response.headers.get('content-range');
          if (mimeType !== 'video/mp4' || !range) throw new Error('Backend returned an unexpected video response.');
          return { content: [
            { type: 'text', text: range },
            { type: 'resource', resource: { uri: `event:///${args.id}/video`, mimeType, blob: data.toString('base64') } }
          ] };
        }
        return { content: [{ type: 'text', text: data.length ? data.toString('utf8') : `Completed (HTTP ${response.status}).` }] };
      } catch (error) {
        logger.error('MCP backend request failed:', error);
        return { isError: true, content: [{ type: 'text', text: 'Backend request failed. Check server logs.' }] };
      }
    });
  }
  serverDisposers.set(server, () => {
    unsubscribe?.();
    unsubscribe = undefined;
  });
  return server;
}

export function disposeMcpServer(server) {
  serverDisposers.get(server)?.();
  serverDisposers.delete(server);
}

export function createMcpRouter({ port, logger, allowedOrigin, apiKeys }) {
  const router = Router();
  router.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && origin !== allowedOrigin) return res.status(403).json({ error: 'Invalid MCP request origin.' });
    if (!/^Bearer [^\s]+$/i.test(req.get('authorization') ?? '')) {
      return res.status(401).json({ error: 'A bearer token is required.' });
    }
    return next();
  });

  const closeSession = session => {
    if (session.closed) return;
    session.closed = true;
    if (session.sessionId && sessions.get(session.sessionId) === session) {
      sessions.delete(session.sessionId);
    }
    clearTimeout(session.timeout);
    session.dispose();
  };
  const touchSession = session => {
    clearTimeout(session.timeout);
    session.timeout = setTimeout(() => {
      closeSession(session);
      void session.server.close().catch(error => logger.error('Could not close an expired MCP session:', error));
    }, sessionTtlMs);
    session.timeout.unref?.();
  };
  const sessionForRequest = (req, res) => {
    const sessionId = req.get('mcp-session-id');
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) {
      res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found.' }, id: null });
      return undefined;
    }
    if (session.accountEmail !== req.accountEmail || session.apiKeyDigest !== req.apiKey?.digest) {
      res.status(403).json({ error: 'This MCP session belongs to a different authenticated account or key.' });
      return undefined;
    }
    touchSession(session);
    return session;
  };

  router.post('/', async (req, res) => {
    const sessionId = req.get('mcp-session-id');
    let session;
    if (sessionId) {
      session = sessionForRequest(req, res);
      if (!session) return;
    } else {
      const server = createMcpServer({
        port, logger, headers: { authorization: req.get('authorization') },
        apiKey: req.apiKey, apiKeys, accountEmail: req.accountEmail
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true
      });
      session = {
        server, transport, dispose: () => disposeMcpServer(server), accountEmail: req.accountEmail,
        apiKeyDigest: req.apiKey?.digest, sessionId: undefined, timeout: undefined, closed: false
      };
      transport.onclose = () => closeSession(session);
    }

    try {
      if (!sessionId) await session.server.connect(session.transport);
      await session.transport.handleRequest(req, res, req.body);
      if (!session.sessionId && session.transport.sessionId) {
        session.sessionId = session.transport.sessionId;
        sessions.set(session.sessionId, session);
        touchSession(session);
      } else if (!sessionId && !session.transport.sessionId) {
        closeSession(session);
        await session.server.close();
      }
    } catch (error) {
      logger.error('MCP request failed:', error);
      closeSession(session);
      await session.server.close();
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });
  router.get('/', async (req, res) => {
    const session = sessionForRequest(req, res);
    if (!session) return;
    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      logger.error('MCP stream request failed:', error);
      if (!res.headersSent) res.status(500).end();
    }
  });
  router.delete('/', async (req, res) => {
    const session = sessionForRequest(req, res);
    if (!session) return;
    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      logger.error('MCP session termination failed:', error);
      if (!res.headersSent) res.status(500).end();
    }
  });
  router.all('/', (_req, res) => res.status(405).set('Allow', 'POST, GET, DELETE').end());
  return router;
}
