jest.mock('megajs', () => ({ File: { fromURL: jest.fn(link => ({ nodeId: link.split('/').pop().split('#')[0] })) } }));
jest.mock('../dbHelper/index.mjs', () => ({
    getOldestVideoEventsToArchive: jest.fn(),
    markVideoEventsArchived: jest.fn(),
    saveMegaAccountUsage: jest.fn()
}));
jest.mock('./index.mjs', () => ({ openMegaStorage: jest.fn() }));
jest.mock('../logHelper/index.mjs', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

import { getOldestVideoEventsToArchive, markVideoEventsArchived, saveMegaAccountUsage } from '../dbHelper/index.mjs';
import { openMegaStorage } from './index.mjs';
import { archiveOldEventsIfStorageFull } from './storageCleanup.mjs';
import { orderMegaAccounts, recordMegaAccountUsage, resetMegaAccountUsageCache } from './usageCache.mjs';

describe('archiveOldEventsIfStorageFull', () => {
    const ownerEmail = 'owner@example.com';
    const ringAccountId = '123';
    const credentials = { email: 'mega@example.com', password: 'mega-password' };
    const baseNow = Date.now();
    let clockOffsetMs = 0;
    const advanceClock = (ms) => {
        clockOffsetMs += ms;
        jest.setSystemTime(baseNow + clockOffsetMs);
    };
    beforeEach(() => {
        jest.useFakeTimers();
        advanceClock(11 * 60 * 1000);
    });
    afterEach(() => jest.useRealTimers());

    const video = { delete: jest.fn() };
    const thumbnail = { delete: jest.fn() };
    const storage = {
        close: jest.fn(),
        getAccountInfo: jest.fn(),
        files: { video, thumb: thumbnail }
    };

    beforeEach(() => {
        jest.clearAllMocks();
        resetMegaAccountUsageCache();
        openMegaStorage.mockResolvedValue(storage);
    });

    it('does nothing below 90% usage but saves the checked usage with a timestamp', async () => {
        const checkedAt = new Date();
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 89, spaceTotal: 100 });

        await expect(archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials)).resolves.toBe(0);

        expect(getOldestVideoEventsToArchive).not.toHaveBeenCalled();
        expect(openMegaStorage).toHaveBeenCalledWith(credentials);
        expect(saveMegaAccountUsage).toHaveBeenCalledWith(ownerEmail, [{
            email: credentials.email,
            spaceUsed: 89,
            spaceTotal: 100,
            checkedAt
        }]);
    });

    it('persists each account usage snapshot for the next upload without delaying notifications', async () => {
        const secondCredentials = { email: 'second@example.com', password: 'second-password' };
        const secondStorage = {
            close: jest.fn(),
            getAccountInfo: jest.fn().mockResolvedValue({ spaceUsed: 20, spaceTotal: 200 }),
            files: {}
        };
        openMegaStorage.mockImplementation(async account =>
            account.email === secondCredentials.email ? secondStorage : storage);
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 10, spaceTotal: 100 });
        const checkedAt = new Date();

        await archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, [credentials, secondCredentials]);

        expect(saveMegaAccountUsage).toHaveBeenCalledWith(ownerEmail, [
            { email: credentials.email, spaceUsed: 10, spaceTotal: 100, checkedAt },
            { email: secondCredentials.email, spaceUsed: 20, spaceTotal: 200, checkedAt }
        ]);
    });

    it('deletes videos and thumbnails then archives the events at 90% usage', async () => {
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 90, spaceTotal: 100 });
        getOldestVideoEventsToArchive.mockResolvedValue([
            { id: 'a', megaAccountEmail: credentials.email, megaLink: 'https://mega.nz/file/video#k', thumbnailLink: 'https://mega.nz/file/thumb#k' },
            { id: 'b', megaAccountEmail: credentials.email, megaLink: 'https://mega.nz/file/missing#k' }
        ]);

        await expect(archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials)).resolves.toBe(2);

        expect(video.delete).toHaveBeenCalledWith(true);
        expect(thumbnail.delete).toHaveBeenCalledWith(true);
        expect(getOldestVideoEventsToArchive).toHaveBeenCalledWith(30, ringAccountId, [credentials.email]);
        expect(markVideoEventsArchived).toHaveBeenCalledWith(['a', 'b']);
    });

    it('leaves events unarchived when a deletion fails', async () => {
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 95, spaceTotal: 100 });
        video.delete.mockRejectedValueOnce(new Error('boom'));
        getOldestVideoEventsToArchive.mockResolvedValue([
            { id: 'a', megaAccountEmail: credentials.email, megaLink: 'https://mega.nz/file/video#k' }
        ]);

        await expect(archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials)).resolves.toBe(0);

        expect(markVideoEventsArchived).toHaveBeenCalledWith([]);
    });

    it('evaluates the combined usage ratio across all configured accounts', async () => {
        const secondCredentials = { email: 'second@example.com', password: 'second-password' };
        const secondVideo = { delete: jest.fn() };
        const secondStorage = {
            close: jest.fn(),
            getAccountInfo: jest.fn().mockResolvedValue({ spaceUsed: 10, spaceTotal: 1000 }),
            files: { 'second-video': secondVideo }
        };
        openMegaStorage.mockImplementation(async account =>
            account.email === secondCredentials.email ? secondStorage : storage);
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 95, spaceTotal: 100 });
        storage.files = { video, thumb: thumbnail, 'second-video': secondVideo };

        await expect(archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, [credentials, secondCredentials]))
            .resolves.toBe(0);
        expect(getOldestVideoEventsToArchive).not.toHaveBeenCalled();
        expect(storage.close).toHaveBeenCalledTimes(1);
        expect(secondStorage.close).toHaveBeenCalledTimes(1);

        advanceClock(11 * 60 * 1000);
        secondStorage.getAccountInfo.mockResolvedValue({ spaceUsed: 950, spaceTotal: 1000 });
        getOldestVideoEventsToArchive.mockResolvedValue([
            { id: 'a', megaAccountEmail: credentials.email, megaLink: 'https://mega.nz/file/video#k' },
            { id: 'b', megaAccountEmail: secondCredentials.email, megaLink: 'https://mega.nz/file/second-video#k' }
        ]);

        await expect(archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, [credentials, secondCredentials]))
            .resolves.toBe(2);

        expect(video.delete).toHaveBeenCalledWith(true);
        expect(secondVideo.delete).toHaveBeenCalledWith(true);
        expect(getOldestVideoEventsToArchive).toHaveBeenCalledWith(
            30, ringAccountId, [credentials.email, secondCredentials.email]
        );
        expect(storage.close).toHaveBeenCalledTimes(2);
        expect(secondStorage.close).toHaveBeenCalledTimes(2);
    });

    it('skips an unreachable account and closes any opened storage', async () => {
        const secondCredentials = { email: 'second@example.com', password: 'second-password' };
        openMegaStorage.mockImplementation(async account => {
            if (account.email === secondCredentials.email) throw new Error('MEGA unavailable');
            return storage;
        });
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 80, spaceTotal: 100 });

        await expect(archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, [credentials, secondCredentials]))
            .resolves.toBe(0);

        expect(storage.close).toHaveBeenCalledTimes(1);
        expect(getOldestVideoEventsToArchive).not.toHaveBeenCalled();
    });

    it('refreshes the cached free space while checking usage', async () => {
        const secondCredentials = { email: 'second@example.com', password: 'second-password' };
        recordMegaAccountUsage(secondCredentials, { spaceUsed: 90, spaceTotal: 100 });
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 10, spaceTotal: 100 });

        await archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials);

        expect(orderMegaAccounts([secondCredentials, credentials])[0]).toEqual(credentials);
    });

    it('skips checks made within ten minutes of the last one', async () => {
        storage.getAccountInfo.mockResolvedValue({ spaceUsed: 10, spaceTotal: 100 });
        await archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials);
        advanceClock(60 * 1000);

        await archiveOldEventsIfStorageFull(ownerEmail, ringAccountId, credentials);

        expect(openMegaStorage).toHaveBeenCalledTimes(1);
        expect(storage.close).toHaveBeenCalledTimes(1);
    });
});
