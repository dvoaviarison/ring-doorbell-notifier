import { File } from 'megajs';
import {
    getOldestVideoEventsToArchive,
    markVideoEventsArchived,
    saveMegaAccountUsage
} from '../dbHelper/index.mjs';
import { logger } from '../logHelper/index.mjs';
import { openMegaStorage } from './index.mjs';
import { recordMegaAccountUsage } from './usageCache.mjs';

const usageThreshold = 0.9;
const archiveWindowDays = 30;
const minCheckIntervalMs = 10 * 60 * 1000;
const cleanupInProgress = new Set();
const lastCheckAt = new Map();

function findStorageNode(storage, link) {
    if (typeof link !== 'string' || !link) return null;
    try {
        return storage.files[File.fromURL(link).nodeId] ?? null;
    } catch {
        return null;
    }
}

export async function archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials) {
    if (cleanupInProgress.has(ownerEmail) || Date.now() - (lastCheckAt.get(ownerEmail) ?? 0) < minCheckIntervalMs) return 0;
    cleanupInProgress.add(ownerEmail);
    lastCheckAt.set(ownerEmail, Date.now());
    const accounts = (Array.isArray(credentials) ? credentials : [credentials])
        .filter(account => account?.email && account?.password);
    const storages = new Map();
    try {
        if (!accounts.length) return 0;
        let spaceUsed = 0;
        let spaceTotal = 0;
        const accountUsage = [];
        for (const account of accounts) {
            try {
                const storage = await openMegaStorage(account);
                storages.set(account.email.toLowerCase(), storage);
                const info = await storage.getAccountInfo();
                if (!(info.spaceTotal > 0) || !Number.isFinite(info.spaceUsed) || info.spaceUsed < 0) continue;
                const checkedAt = new Date();
                const usage = { spaceUsed: info.spaceUsed, spaceTotal: info.spaceTotal, checkedAt };
                recordMegaAccountUsage(account, usage);
                accountUsage.push({ email: account.email, ...usage });
                spaceUsed += info.spaceUsed;
                spaceTotal += info.spaceTotal;
            } catch (error) {
                logger.error(`Could not check MEGA storage usage for ${account.email}:`, error);
            }
        }
        if (accountUsage.length) {
            try {
                await saveMegaAccountUsage(ownerEmail, accountUsage);
            } catch (error) {
                logger.error('Could not save MEGA storage usage:', error);
            }
        }
        if (!(spaceTotal > 0) || spaceUsed / spaceTotal < usageThreshold) return 0;

        logger.info(`MEGA storage is ${Math.round((spaceUsed / spaceTotal) * 100)}% full; archiving the oldest ${archiveWindowDays} days of events.`);
        const events = await getOldestVideoEventsToArchive(archiveWindowDays, ringAccountId, accounts.map(account => account.email));
        const archivedIds = [];
        for (const event of events) {
            try {
                const ownerKey = typeof event.megaAccountEmail === 'string'
                    ? event.megaAccountEmail.trim().toLowerCase()
                    : '';
                const storage = ownerKey ? storages.get(ownerKey) : null;
                if (!storage) throw new Error('The MEGA account used for this event is not configured.');
                for (const link of [event.megaLink, event.thumbnailLink]) {
                    await findStorageNode(storage, link)?.delete(true);
                }
                archivedIds.push(event.id);
            } catch (error) {
                logger.error(`Could not delete MEGA files for event ${event.id}; leaving it unarchived.`, error);
            }
        }
        await markVideoEventsArchived(archivedIds);
        logger.info(`Archived ${archivedIds.length} events and deleted their MEGA files.`);
        return archivedIds.length;
    } finally {
        for (const storage of storages.values()) storage?.close();
        cleanupInProgress.delete(ownerEmail);
    }
}
