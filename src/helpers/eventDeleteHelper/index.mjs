import { Router } from 'express';
import { File } from 'megajs';

export function createEventDeleteRouter({ getRingAccountId, getEvents, deleteEvent, getMegaAccounts, openMegaStorage, logger }) {
  const router = Router();
  router.delete('/', async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
        ids.some(id => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) ||
        new Set(ids.map(id => id.toLowerCase())).size !== ids.length) {
      return res.status(400).json({ error: 'Provide 1 to 100 unique event IDs.' });
    }

    const requestedIds = ids.map(id => id.toLowerCase());
    const result = { deletedIds: [], failedIds: [], notFoundIds: [] };
    const storages = new Map();
    try {
      const accountId = getRingAccountId(req.ringOwner);
      const events = await getEvents(requestedIds, accountId);
      const found = new Set(events.map(event => event.id));
      result.notFoundIds = requestedIds.filter(id => !found.has(id));
      let accounts;
      for (const event of events) {
        try {
          const links = [event.megaLink, event.thumbnailLink].filter(link => link != null && link !== '');
          if (links.length) {
            accounts ??= await getMegaAccounts(req.ringOwner);
            const eventEmail = typeof event.megaAccountEmail === 'string'
              ? event.megaAccountEmail.trim().toLowerCase()
              : '';
            const credentials = (Array.isArray(accounts) ? accounts : [accounts])
              .find(account => account?.email && account?.password &&
                account.email.trim().toLowerCase() === eventEmail);
            if (!credentials) {
              throw new Error('The MEGA account used for this event is not configured.');
            }
            let storage = storages.get(eventEmail);
            if (!storage) {
              storage = await openMegaStorage(credentials);
              storages.set(eventEmail, storage);
            }
            for (const link of links) {
              const url = new URL(link);
              if (url.protocol !== 'https:' || !['mega.nz', 'mega.co.nz'].includes(url.hostname) ||
                  url.username || url.password || url.port) throw new Error('Invalid MEGA file link.');
              const file = File.fromURL(link);
              if (file.directory || typeof file.downloadId !== 'string' || !file.key) throw new Error('Invalid MEGA file link.');
              const node = Object.values(storage.files).find(item =>
                item.shareId === file.downloadId || (Buffer.isBuffer(item.key) && item.key.equals(file.key)));
              if (node) await node.delete(true);
            }
          }
          if (await deleteEvent(event.id, accountId) !== 1) throw new Error('Event was not deleted.');
          result.deletedIds.push(event.id);
        } catch (error) {
          logger.error(`Could not delete event ${event.id}:`, error);
          result.failedIds.push(event.id);
        }
      }
      return res.status(result.failedIds.length ? 500 : 200).json(result);
    } catch (error) {
      logger.error('Could not delete events:', error);
      return res.status(500).json({ error: 'Could not delete events.', ...result });
    } finally {
      for (const storage of storages.values()) storage?.close();
    }
  });
  return router;
}
