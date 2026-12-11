import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { createAdminGuard } from './admin.mjs';

export const keyPermissions = [
  { name: 'ring_status', label: 'View Ring connection status', readOnly: true },
  { name: 'list_cameras', label: 'List cameras', readOnly: true },
  { name: 'list_events', label: 'List events', readOnly: true },
  { name: 'search_event_history', label: 'Search event history', readOnly: true },
  { name: 'event_thumbnail', label: 'View event thumbnails', readOnly: true },
  { name: 'event_video', label: 'Read event recordings', readOnly: true },
  { name: 'camera_snapshot', label: 'View camera snapshots', readOnly: true },
  { name: 'camera_battery', label: 'View camera battery levels', readOnly: true },
  { name: 'get_ring_access', label: 'View Ring account access', readOnly: true },
  { name: 'get_slack_settings', label: 'View Slack settings status', readOnly: true },
  { name: 'get_storage_settings', label: 'View storage settings status', readOnly: true },
  { name: 'get_storage_usage', label: 'View storage usage', readOnly: true },
  { name: 'get_push_config', label: 'View push configuration', readOnly: true },
  { name: 'get_push_categories', label: 'View push categories', readOnly: true },
  { name: 'subscribe_doorbell_presses', label: 'Receive Ring doorbell press events', readOnly: true },
  { name: 'refresh_cameras', label: 'Refresh cameras', readOnly: false },
  { name: 'delete_events', label: 'Delete events and recordings', readOnly: false },
  { name: 'start_live_view', label: 'Start live view', readOnly: false },
  { name: 'stop_live_view', label: 'Stop live view', readOnly: false },
  { name: 'activate_camera_speaker', label: 'Activate camera speaker', readOnly: false },
  { name: 'set_slack_channel', label: 'Change Slack channel', readOnly: false },
  { name: 'set_push_categories', label: 'Change push categories', readOnly: false }
];

const allowedPermissions = new Set(keyPermissions.map(permission => permission.name));
const hasValidPermissions = permissions => Array.isArray(permissions) && permissions.length > 0 &&
  permissions.every(permission => allowedPermissions.has(permission)) &&
  new Set(permissions).size === permissions.length;
const hash = value => createHash('sha256').update(value).digest('hex');
const keyPattern = /^rdn_[A-Za-z0-9_-]{43}$/;
const capabilityPattern = /^rdni_[A-Za-z0-9_-]{43}$/;
const directLoopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress) &&
  ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']
    .every(header => req.headers[header] === undefined);

export function createApiKeys(collection, logger) {
  const capabilities = new Map();
  const generate = prefix => prefix + randomBytes(32).toString('base64url');
  const active = async digest => collection.findOne({ _id: digest, expiresAt: { $gt: new Date() } });

  async function create(owner, name, permissions, days) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 ||
        !hasValidPermissions(permissions) ||
        !Number.isInteger(days) || days < 1 || days > 3650) {
      throw new TypeError('Provide a name, valid permissions, and an expiration from 1 to 3650 days.');
    }
    const token = generate('rdn_');
    const record = {
      _id: hash(token), id: randomBytes(16).toString('hex'), owner,
      name: name.trim(), permissions, createdAt: new Date(),
      expiresAt: new Date(Date.now() + days * 86400000)
    };
    await collection.insertOne(record);
    return { token, id: record.id };
  }

  async function authenticate(req, res, next) {
    if (!req.secure && !directLoopback(req)) return res.status(400).json({ error: 'HTTPS is required for bearer authentication.' });
    const match = /^Bearer (rdn_[A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '');
    if (!match || !keyPattern.test(match[1])) return res.status(401).json({ error: 'A valid automation key is required.' });
    try {
      const digest = hash(match[1]);
      const record = await active(digest);
      if (!record) return res.status(401).json({ error: 'A valid automation key is required.' });
      req.accountEmail = record.owner;
      req.apiKey = { digest, permissions: record.permissions };
      return next();
    } catch (error) {
      logger.error('Could not validate automation key:', error);
      return res.status(503).json({ error: 'Could not validate automation key.' });
    }
  }

  function issueCapability(apiKey, action, method, path) {
    if (!apiKey.permissions.includes(action) || !allowedPermissions.has(action)) throw new Error('Automation key permission denied.');
    const token = generate('rdni_');
    capabilities.set(token, { digest: apiKey.digest, action, method, path, expiresAt: Date.now() + 60000 });
    setTimeout(() => capabilities.delete(token), 60000).unref();
    return token;
  }

  async function authenticateCapability(req, res, next) {
    const token = /^Bearer (rdni_[A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!token || !capabilityPattern.test(token) || !directLoopback(req)) return res.status(401).json({ error: 'Invalid internal authorization.' });
    const capability = capabilities.get(token);
    capabilities.delete(token);
    if (!capability || capability.expiresAt <= Date.now() || capability.method !== req.method || capability.path !== req.path) {
      return res.status(401).json({ error: 'Invalid internal authorization.' });
    }
    try {
      const record = await active(capability.digest);
      if (!record || !record.permissions.includes(capability.action) || !allowedPermissions.has(capability.action)) {
        return res.status(401).json({ error: 'Automation key expired or revoked.' });
      }
      req.accountEmail = record.owner;
      req.bearerAuthenticated = true;
      return next();
    } catch (error) {
      logger.error('Could not validate internal automation authorization:', error);
      return res.status(503).json({ error: 'Could not validate automation authorization.' });
    }
  }

  function router(admins, allowedOrigins) {
    const routes = Router();
    routes.use(createAdminGuard(admins, logger));
    routes.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    routes.use((req, res, next) => {
      if (req.bearerAuthenticated || req.apiKey) return res.status(403).json({ error: 'A browser session is required to manage automation keys.' });
      if (req.method !== 'GET') {
        const requestOrigin = req.get('origin');
        if (!requestOrigin || !allowedOrigins.includes(requestOrigin) || new URL(requestOrigin).host !== req.get('host')) {
          return res.status(403).json({ error: 'Automation key request origin is invalid.' });
        }
      }
      return next();
    });
    routes.get('/', async (req, res) => {
      try {
        const keys = await collection.find({ owner: req.accountEmail }, {
          projection: { _id: 0, id: 1, name: 1, permissions: 1, createdAt: 1, expiresAt: 1 }
        }).toArray();
        return res.json({ keys, permissions: keyPermissions });
      } catch (error) {
        logger.error('Could not list automation keys:', error);
        return res.status(503).json({ error: 'Could not list automation keys.' });
      }
    });
    routes.post('/', async (req, res) => {
      try {
        const result = await create(req.accountEmail, req.body?.name, req.body?.permissions, req.body?.days);
        return res.status(201).json(result);
      } catch (error) {
        if (error instanceof TypeError) return res.status(400).json({ error: error.message });
        logger.error('Could not create automation key:', error);
        return res.status(503).json({ error: 'Could not create automation key.' });
      }
    });
    routes.put('/:id', async (req, res) => {
      if (!/^[a-f0-9]{32}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid key ID.' });
      if (!hasValidPermissions(req.body?.permissions)) {
        return res.status(400).json({ error: 'Choose at least one valid permission.' });
      }
      try {
        const result = await collection.updateOne(
          { id: req.params.id, owner: req.accountEmail },
          { $set: { permissions: req.body.permissions, updatedAt: new Date() } }
        );
        if (!result.matchedCount) return res.status(404).json({ error: 'Automation key not found.' });
        return res.status(204).end();
      } catch (error) {
        logger.error('Could not update automation key permissions:', error);
        return res.status(503).json({ error: 'Could not update automation key permissions.' });
      }
    });
    routes.delete('/:id', async (req, res) => {
      if (!/^[a-f0-9]{32}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid key ID.' });
      try {
        const result = await collection.deleteOne({ id: req.params.id, owner: req.accountEmail });
        if (!result.deletedCount) return res.status(404).json({ error: 'Automation key not found.' });
        return res.status(204).end();
      } catch (error) {
        logger.error('Could not revoke automation key:', error);
        return res.status(503).json({ error: 'Could not revoke automation key.' });
      }
    });
    return routes;
  }

  return { authenticate, authenticateCapability, issueCapability, router };
}
