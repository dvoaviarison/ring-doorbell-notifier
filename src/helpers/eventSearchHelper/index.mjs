import { Router } from 'express';

export function createEventSearchRouter({ getRingAccountId, getEvents, logger }) {
  const router = Router();
  router.get('/', async (req, res) => {
    const parseBoundary = value => {
      if (value === undefined) return undefined;
      if (typeof value !== 'string') return null;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) && date.toISOString() === value ? date : null;
    };
    const start = parseBoundary(req.query.start);
    const end = parseBoundary(req.query.end);
    if (start === null || end === null || (start && end && start >= end)) {
      return res.status(400).json({ error: 'Use valid ISO timestamps with start before end.' });
    }
    if (!req.ringOwner) return res.status(403).json({ error: 'Connect or join a Ring account first.' });
    try {
      const events = await getEvents(getRingAccountId(req.ringOwner), start, end);
      return res.set('Cache-Control', 'no-store').json({ events: events.slice(0, 500), truncated: events.length > 500 });
    } catch (error) {
      logger.error('Could not search Ring event history:', error);
      return res.status(500).json({ error: 'Could not load events.' });
    }
  });
  return router;
}
