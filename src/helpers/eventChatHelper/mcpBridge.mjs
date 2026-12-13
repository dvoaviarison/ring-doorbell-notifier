import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { createMcpServer } from '../mcpHelper/index.mjs';
import { sanitizeText } from './safety.mjs';

const excluded = new Set([
  'get_slack_secrets', 'get_storage_secrets', 'update_slack_settings',
  'update_storage_settings', 'add_push_subscription', 'remove_push_subscription',
  'start_live_view', 'chat_about_events', 'search_event_history'
]);
const readOnly = new Set([
  'ring_status', 'list_cameras', 'list_events', 'event_thumbnail', 'event_video',
  'camera_snapshot', 'camera_battery', 'get_ring_access', 'list_tenants', 'list_admins',
  'get_slack_settings', 'get_storage_settings', 'get_storage_usage', 'get_push_config',
  'get_push_categories', 'search_event_history'
]);
const media = new Set(['event_thumbnail', 'event_video', 'camera_snapshot']);
const sensitiveKey = /(?:password|secret|token|credential|authorization|cookie|key$|link|url|uri|endpoint|blob|base64|data$|image|thumbnail|picture|photo|video)/i;

function sanitize(value, depth = 0) {
  if (depth > 8) return '[omitted]';
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.slice(0, 500).map(item => sanitize(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 100)
      .filter(([key, item]) => !sensitiveKey.test(key) || typeof item === 'boolean')
      .map(([key, item]) => [key, sanitize(item, depth + 1)]));
  }
  return value;
}

function safeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return {};
  const result = {};
  for (const key of ['id', 'timestamp', 'description', 'category', 'cameraName']) {
    if (typeof event[key] === 'string') result[key] = sanitizeText(event[key]);
  }
  for (const key of ['hasRecording', 'archived', 'isDoorbellPress']) {
    if (typeof event[key] === 'boolean') result[key] = event[key];
  }
  return result;
}

function schemaForGemini(schema) {
  const out = {};
  for (const key of ['type', 'description', 'enum', 'required', 'nullable']) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  if (schema.properties) out.properties = Object.fromEntries(
    Object.entries(schema.properties).map(([key, value]) => [key, schemaForGemini(value)]));
  if (schema.items) out.items = schemaForGemini(schema.items);
  return out;
}

function strictSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const result = { ...schema };
  if (schema.type === 'object') {
    result.additionalProperties = false;
    result.properties = Object.fromEntries(Object.entries(schema.properties ?? {})
      .map(([key, value]) => [key, strictSchema(value)]));
  }
  if (schema.items) result.items = strictSchema(schema.items);
  return result;
}

export function requestHeaders(req, allowedOrigins) {
  if (typeof req.accountEmail !== 'string' || !req.accountEmail) throw new Error('Authentication required.');
  const origin = allowedOrigins.find(value => {
    try { return new URL(value).origin === value && new URL(value).host === req.get('host'); } catch { return false; }
  });
  if (!origin) throw new Error('Invalid request host.');
  const headers = { host: new URL(origin).host, origin };
  if (req.bearerAuthenticated === true) {
    const bearer = req.get('authorization');
    if (!/^Bearer [^\s]+$/i.test(bearer ?? '')) throw new Error('Authentication required.');
    headers.authorization = bearer;
  } else {
    if (req.get('origin') !== origin) throw new Error('Invalid request origin.');
    const cookie = (req.get('cookie') ?? '').split(';').map(part => part.trim())
      .find(part => part.startsWith('a_eye_session='));
    if (!cookie || cookie.length > 8192) throw new Error('Authentication required.');
    headers.cookie = cookie;
  }
  return headers;
}

export function createMcpBridge({ port, logger, allowedOrigins, serverFactory = createMcpServer }) {
  const pending = new Map();
  const validator = new AjvJsonSchemaValidator();
  const origins = allowedOrigins ?? [];
  const purge = () => {
    const now = Date.now();
    for (const [id, record] of pending) if (record.expiresAt <= now) pending.delete(id);
  };
  setInterval(purge, 30000).unref();

  async function connect(req) {
    const headers = requestHeaders(req, origins);
    const server = serverFactory({ port, logger, headers });
    const client = new Client({ name: 'callie', version: '1.0.0' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      const available = new Map(tools.filter(tool => !excluded.has(tool.name) &&
        !/(?:password|secret|credential|token)/i.test(tool.name) &&
        !Object.keys(tool.inputSchema?.properties ?? {}).some(key => /(?:password|secret|credential|token|authorization|cookie)/i.test(key)))
        .map(tool => [tool.name, tool]));
      return {
        declarations: [...available.values()].map(tool => ({
          name: tool.name, description: tool.description, parameters: schemaForGemini(tool.inputSchema)
        })),
        async call(name, args) {
          const result = await client.callTool({ name, arguments: args });
          if (result.isError) throw new Error('The requested tool failed or access was denied.');
          if (media.has(name)) return { message: 'Media is unavailable to the assistant.' };
          if (!Array.isArray(result.content) || result.content.some(item => item.type !== 'text')) {
            return { message: 'Media or resource content is unavailable to the assistant.' };
          }
          const text = result.content.map(item => item.text).join('\n');
          if (text.length > 1024 * 1024) throw new Error('Tool response is too large.');
          let data;
          try {
            data = JSON.parse(text);
          } catch (error) {
            if (!(error instanceof SyntaxError) || name === 'list_events' || name === 'search_event_history') throw error;
            return { message: sanitizeText(text) };
          }
          if (name === 'list_events') {
            if (!Array.isArray(data)) throw new Error('Invalid event list.');
            return { events: data.slice(0, 500).map(safeEvent), truncated: data.length > 500 };
          }
          if (name === 'search_event_history') {
            if (!data || !Array.isArray(data.events) || typeof data.truncated !== 'boolean') throw new Error('Invalid event search response.');
            return { events: data.events.slice(0, 500).map(safeEvent), truncated: data.truncated || data.events.length > 500 };
          }
          return sanitize(data);
        },
        validate(name, args, includeHistory = false) {
          const tool = includeHistory && name === 'search_event_history'
            ? tools.find(item => item.name === name) : available.get(name);
          if (!tool || !args || typeof args !== 'object' || Array.isArray(args) ||
              JSON.stringify(args).length > 8192 || !validator.getValidator(strictSchema(tool.inputSchema))(args).valid) {
            throw new Error('Invalid tool or arguments.');
          }
          const check = value => {
            if (typeof value === 'string' && (value.length > 1000 || sanitizeText(value) !== value)) return false;
            if (Array.isArray(value)) return value.length <= 100 && value.every(check);
            if (value && typeof value === 'object') return Object.entries(value).every(([key, item]) => !sensitiveKey.test(key) && check(item));
            return true;
          };
          if (!check(args)) throw new Error('Invalid tool arguments.');
          return args;
        },
        isReadOnly(name) { return readOnly.has(name) && available.get(name)?.annotations?.readOnlyHint === true; },
        async close() { await client.close(); await server.close(); }
      };
    } catch (error) {
      await client.close().catch(closeError => logger.error('Could not close the chat MCP client:', closeError));
      await server.close().catch(closeError => logger.error('Could not close the chat MCP server:', closeError));
      throw error;
    }
  }

  function propose(req, name, args) {
    const now = Date.now();
    purge();
    if (pending.size >= 1000) throw new Error('Too many pending confirmations.');
    const id = randomBytes(32).toString('base64url');
    pending.set(id, { accountEmail: req.accountEmail, name, args: structuredClone(args), expiresAt: now + 300000 });
    return { id, action: name, arguments: args };
  }

  function consume(req, id) {
    const record = typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id) ? pending.get(id) : undefined;
    if (!record || record.expiresAt <= Date.now()) {
      if (record) pending.delete(id);
      throw new Error('Confirmation expired or already used.');
    }
    if (record.accountEmail !== req.accountEmail) throw new Error('Confirmation belongs to another account.');
    pending.delete(id);
    return record;
  }
  return { connect, propose, consume, requestHeaders: req => requestHeaders(req, origins) };
}
