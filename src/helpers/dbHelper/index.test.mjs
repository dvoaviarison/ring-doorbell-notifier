jest.mock('mongodb', () => ({
    MongoClient: jest.fn().mockImplementation(() => ({
        connect: jest.fn(),
        db: jest.fn(),
        collection: jest.fn(),
        findOne: jest.fn(),
        updateOne: jest.fn(),
        createIndex: jest.fn(),
        insertOne: jest.fn(),
        updateMany: jest.fn(),
        find: jest.fn(),
        deleteOne: jest.fn(),
        close: jest.fn()
    })),
    ObjectId: Object.assign(
        jest.fn().mockImplementation((value) => ({
            value,
            toString: () => value
        })),
        { isValid: jest.fn((value) => /^[a-f\d]{24}$/i.test(value)) }
    ),
    ServerApiVersion: { v1: 'v1' }
}));

jest.mock('../videoHelper/thumbnail.mjs', () => ({
    createVideoThumbnail: jest.fn()
}));

jest.mock('../uploadHelper/index.mjs', () => ({
    uploadFileToMega: jest.fn()
}));

jest.mock('../fileHelper/pendingUpload.mjs', () => ({
    trackPendingUpload: jest.fn(() => jest.fn())
}));

jest.mock('../fileHelper/index.mjs', () => ({
    purgeLocalFiles: jest.fn()
}));

import { MongoClient, ObjectId } from 'mongodb';
import { createVideoThumbnail } from '../videoHelper/thumbnail.mjs';
import { uploadFileToMega } from '../uploadHelper/index.mjs';
import { trackPendingUpload } from '../fileHelper/pendingUpload.mjs';
import { purgeLocalFiles } from '../fileHelper/index.mjs';
import { orderMegaAccounts, recordMegaAccountUpload, resetMegaAccountUsageCache } from '../uploadHelper/usageCache.mjs';
import {
    getVideoEventsForDay,
    getVideoEventsForChat,
    getVideoEventsForDeletion,
    deleteVideoEvent,
    getVideoEventThumbnailLink,
    getVideoEventMegaLink,
    getOldestVideoEventsToArchive,
    getRefreshToken,
    claimRingNotification,
    storeRefreshToken,
    storeVideoEvent,
    storePushSubscription,
    getPushSubscriptions,
    deletePushSubscription,
    getPushCategories,
    setPushCategories,
    getSlackSettings,
    updateSlackSettings,
    getMegaAccounts,
    getMegaCredentials,
    getMegaSettingsStatus,
    updateMegaSettings,
    saveMegaAccountUsage,
    getSlackSigningCandidates,
    listRingAccounts
} from './index.mjs';

const client = MongoClient.mock.results[0].value;
const eventCursor = {
    sort: jest.fn(),
    limit: jest.fn(),
    toArray: jest.fn()
};
const previousRecordingFolder = process.env.APP_RECORDING_FOLDER;

describe('Ring refresh token persistence', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.APP_RECORDING_FOLDER = '/recordings';
        client.connect.mockResolvedValue(undefined);
        client.db.mockReturnValue(client);
        client.collection.mockReturnValue(client);
        client.findOne.mockResolvedValue({ value: 'stored-token' });
        client.updateOne.mockResolvedValue({
            matchedCount: 0,
            modifiedCount: 0,
            upsertedCount: 1
        });
        client.createIndex.mockResolvedValue('endpoint_unique_index');
        client.insertOne.mockResolvedValue({ insertedId: 'event-id' });
        client.updateMany.mockResolvedValue({ modifiedCount: 0 });
        client.find.mockReturnValue(eventCursor);
        eventCursor.sort.mockReturnValue(eventCursor);
        eventCursor.limit.mockReturnValue(eventCursor);
        eventCursor.toArray.mockResolvedValue([]);
        createVideoThumbnail.mockResolvedValue('Front door-2026-11-06_120000.jpg');
        uploadFileToMega.mockResolvedValue('https://mega.example/thumbnail');
    });

    afterAll(() => {
        if (previousRecordingFolder === undefined) {
            delete process.env.APP_RECORDING_FOLDER;
        } else {
            process.env.APP_RECORDING_FOLDER = previousRecordingFolder;
        }
    });

    it('loads the refresh token from MongoDB', async () => {
        await expect(getRefreshToken(' Person@Example.com ')).resolves.toBe('stored-token');
        expect(client.findOne).toHaveBeenCalledWith({
            key: 'account:person@example.com:refreshToken',
            accountEmail: 'person@example.com'
        });
        expect(client.close).not.toHaveBeenCalled();
    });

    it('scopes event deletion reads and writes to the Ring account', async () => {
        const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
        eventCursor.toArray.mockResolvedValue([{ _id: new ObjectId(id), megaLink: 'link' }]);
        client.deleteOne.mockResolvedValue({ deletedCount: 1 });
        await expect(getVideoEventsForDeletion([id], '123')).resolves.toEqual([{ id, megaLink: 'link' }]);
        expect(client.find).toHaveBeenCalledWith(
            { ringAccountId: '123', _id: { $in: [expect.objectContaining({ value: id })] } },
            expect.any(Object)
        );
        await expect(deleteVideoEvent(id, '123')).resolves.toBe(1);
        expect(client.deleteOne).toHaveBeenCalledWith({ _id: expect.objectContaining({ value: id }), ringAccountId: '123' });
        await expect(getVideoEventsForDeletion([id], undefined)).rejects.toThrow('verified Ring account ID');
    });

    it('atomically claims each Ring event and only treats duplicate keys as already processed', async () => {
        expect(await claimRingNotification('123', 'event-1')).toBe(true);
        const first = client.insertOne.mock.calls[0][0];
        expect(client.collection).toHaveBeenCalledWith('processedRingNotifications');
        expect(first).toEqual({ _id: expect.any(String), claimedAt: expect.any(Date) });
        client.insertOne.mockRejectedValueOnce({ code: 11000 });
        expect(await claimRingNotification('123', 'event-1')).toBe(false);
        expect(client.insertOne.mock.calls[1][0]._id).toBe(first._id);
        await claimRingNotification('123', 'event-2');
        expect(client.insertOne.mock.calls[2][0]._id).not.toBe(first._id);
        await claimRingNotification('456', 'event-1');
        expect(client.insertOne.mock.calls[3][0]._id).not.toBe(first._id);
        client.insertOne.mockRejectedValueOnce(new Error('database unavailable'));
        await expect(claimRingNotification('123', 'event-3')).rejects.toThrow('database unavailable');
        await expect(claimRingNotification('123', '')).rejects.toThrow('A Ring event ID is required');
    });

    it('requires Ring sign-in when MongoDB has no refresh token', async () => {
        client.findOne.mockResolvedValue(null);

        await expect(getRefreshToken('person@example.com'))
            .rejects.toThrow('No Ring refresh token found for this account. Sign in through A-Eye or the Ring authentication API.');
        expect(client.close).not.toHaveBeenCalled();
    });

    it('propagates MongoDB errors instead of falling back to an environment token', async () => {
        const error = new Error('MongoDB unavailable');
        client.connect.mockRejectedValue(error);

        await expect(getRefreshToken('person@example.com')).rejects.toBe(error);
    });

    it('stores the refresh token in MongoDB', async () => {
        await storeRefreshToken('new-token', 'Person@Example.com');

        expect(client.updateOne).toHaveBeenCalledWith(
            { key: 'account:person@example.com:refreshToken', accountEmail: 'person@example.com' },
            { $set: { value: 'new-token', accountEmail: 'person@example.com', type: 'refreshToken' } },
            { upsert: true }
        );
        expect(client.close).not.toHaveBeenCalled();
    });

    it('stores a video event without the Slack channel prefix', async () => {
        const timestamp = new Date('2026-11-06T12:00:00.000Z');

        await storeVideoEvent(
            '@channel: Motion detected',
            'https://mega.example/video',
            timestamp,
            'Front door-2026-11-06_120000.mp4',
            'Front door',
            'delivery',
            '123',
            undefined,
            { email: 'mega@example.com', password: 'mega-password' }
        );

        expect(client.insertOne).toHaveBeenCalledWith({
            timestamp,
            description: 'Motion detected',
            category: 'delivery',
            megaLink: 'https://mega.example/video',
            cameraName: 'Front door',
            thumbnailLink: 'https://mega.example/thumbnail',
            megaAccountEmail: 'mega@example.com',
            ringAccountId: '123'
        });
        expect(createVideoThumbnail).toHaveBeenCalledWith('Front door-2026-11-06_120000.mp4');
        expect(uploadFileToMega).toHaveBeenCalledWith(
            'Front door-2026-11-06_120000.jpg',
            { email: 'mega@example.com', password: 'mega-password' }
        );
        expect(trackPendingUpload).toHaveBeenCalledWith(
            expect.stringContaining('Front door-2026-11-06_120000.mp4')
        );
        expect(trackPendingUpload).toHaveBeenCalledWith(
            expect.stringContaining('Front door-2026-11-06_120000.jpg')
        );
        expect(purgeLocalFiles).toHaveBeenCalled();
        expect(client.db).toHaveBeenCalledWith('ringnotifier');
        expect(client.collection).toHaveBeenCalledWith('events');
        expect(client.close).not.toHaveBeenCalled();
    });

    it('stores the event without a thumbnail when thumbnail generation fails', async () => {
        createVideoThumbnail.mockRejectedValue(new Error('FFmpeg unavailable'));

        await storeVideoEvent(
            'Motion detected',
            'https://mega.example/video',
            new Date('2026-11-06T12:00:00.000Z'),
            'Front door-2026-11-06_120000.mp4',
            undefined,
            null,
            '123'
        );

        expect(client.insertOne).toHaveBeenCalledWith({
            timestamp: new Date('2026-11-06T12:00:00.000Z'),
            description: 'Motion detected',
            category: null,
            megaLink: 'https://mega.example/video',
            ringAccountId: '123'
        });
        expect(uploadFileToMega).not.toHaveBeenCalled();
    });

    it('stores the event without a thumbnail when thumbnail upload fails', async () => {
        uploadFileToMega.mockRejectedValue(new Error('MEGA unavailable'));

        await storeVideoEvent(
            'Motion detected',
            'https://mega.example/video',
            new Date('2026-11-06T12:00:00.000Z'),
            'Front door-2026-11-06_120000.mp4',
            undefined,
            null,
            '123'
        );

        expect(client.insertOne).toHaveBeenCalledWith({
            timestamp: new Date('2026-11-06T12:00:00.000Z'),
            description: 'Motion detected',
            category: null,
            megaLink: 'https://mega.example/video',
            ringAccountId: '123'
        });
    });

    it('loads a selected UTC day of video events newest first', async () => {
        const events = [{
            _id: { toString: () => 'event-id' },
            description: 'Motion detected',
            category: 'person',
            cameraName: 'Front door',
            thumbnailLink: 'https://mega.example/thumbnail',
            isDoorbellPress: true
        }];
        const start = new Date('2026-11-06T00:00:00.000Z');
        const end = new Date('2026-11-07T00:00:00.000Z');
        eventCursor.toArray.mockResolvedValue(events);

        await expect(getVideoEventsForDay(start, end, '123')).resolves.toEqual([
            {
                id: 'event-id',
                description: 'Motion detected',
                category: 'person',
                cameraName: 'Front door',
                thumbnailLink: 'https://mega.example/thumbnail',
                isDoorbellPress: true
            }
        ]);

        expect(client.find).toHaveBeenCalledWith(
            { ringAccountId: '123', timestamp: { $gte: start, $lt: end } },
            { projection: { _id: 1, timestamp: 1, description: 1, category: 1, megaLink: 1, thumbnailLink: 1, cameraName: 1, archived: 1, isDoorbellPress: 1 } }
        );
        expect(eventCursor.sort).toHaveBeenCalledWith({ timestamp: -1 });
        expect(client.close).not.toHaveBeenCalled();
    });

    it('only selects archivable events for the requested Ring account', async () => {
        eventCursor.toArray
            .mockResolvedValueOnce([{ timestamp: new Date('2026-10-01T00:00:00.000Z') }])
            .mockResolvedValueOnce([]);

        await expect(getOldestVideoEventsToArchive(30, '123', 'mega@example.com')).resolves.toEqual([]);

        expect(client.find).toHaveBeenNthCalledWith(1, {
            ringAccountId: '123',
            archived: { $ne: true },
            $and: [
                { $or: [{ megaLink: { $exists: true } }, { thumbnailLink: { $exists: true } }] },
                { megaAccountEmail: 'mega@example.com' }
            ]
        }, { projection: { timestamp: 1 } });
        expect(client.find).toHaveBeenNthCalledWith(2, {
            ringAccountId: '123',
            archived: { $ne: true },
            $and: [
                { $or: [{ megaLink: { $exists: true } }, { thumbnailLink: { $exists: true } }] },
                { megaAccountEmail: 'mega@example.com' }
            ],
            timestamp: { $lt: new Date('2026-10-31T00:00:00.000Z') }
        }, { projection: { _id: 1, megaLink: 1, thumbnailLink: 1, megaAccountEmail: 1 } });
    });

    it('selects archivable events across multiple MEGA accounts', async () => {
        eventCursor.toArray
            .mockResolvedValueOnce([{ timestamp: new Date('2026-10-01T00:00:00.000Z') }])
            .mockResolvedValueOnce([]);

        await expect(getOldestVideoEventsToArchive(30, '123', ['owner@example.com', 'second@example.com']))
            .resolves.toEqual([]);

        expect(client.find).toHaveBeenNthCalledWith(1, {
            ringAccountId: '123',
            archived: { $ne: true },
            $and: [
                { $or: [{ megaLink: { $exists: true } }, { thumbnailLink: { $exists: true } }] },
                { megaAccountEmail: { $in: ['owner@example.com', 'second@example.com'] } }
            ]
        }, { projection: { timestamp: 1 } });
    });

    it('isolates reads by verified Ring account and rejects missing identities', async () => {
        const start = new Date('2026-11-06T00:00:00.000Z');
        const end = new Date('2026-11-07T00:00:00.000Z');
        await getVideoEventsForDay(start, end, '456');
        expect(client.find).toHaveBeenCalledWith(
            { ringAccountId: '456', timestamp: { $gte: start, $lt: end } },
            expect.any(Object)
        );
        await expect(getVideoEventsForDay(start, end, undefined)).rejects.toThrow('verified Ring account ID');
        await expect(getVideoEventMegaLink('0123456789abcdef01234567', 'person@example.com')).rejects.toThrow('verified Ring account ID');
    });

    it('limits chat context to event metadata belonging to the verified account', async () => {
        const start = new Date('2026-11-06T00:00:00.000Z');
        const end = new Date('2026-11-07T00:00:00.000Z');
        eventCursor.toArray.mockResolvedValue([
            { _id: { toString: () => '0123456789abcdef01234567' }, timestamp: start, megaLink: 'private-link', cameraName: 'Front' },
            { _id: { toString: () => 'abcdef0123456789abcdef01' }, timestamp: end, megaLink: 'old-link', archived: true }
        ]);
        await expect(getVideoEventsForChat('456', start, end)).resolves.toEqual([
            { id: '0123456789abcdef01234567', timestamp: start, cameraName: 'Front', hasRecording: true },
            { id: 'abcdef0123456789abcdef01', timestamp: end, hasRecording: false }
        ]);
        expect(client.find).toHaveBeenCalledWith(
            { ringAccountId: '456', timestamp: { $gte: start, $lt: end } },
            { projection: { _id: 1, timestamp: 1, description: 1, category: 1, cameraName: 1, megaLink: 1, archived: 1, isDoorbellPress: 1 } }
        );
        expect(eventCursor.limit).toHaveBeenCalledWith(501);
        await getVideoEventsForChat('456', start);
        expect(client.find).toHaveBeenLastCalledWith(
            { ringAccountId: '456', timestamp: { $gte: start } }, expect.any(Object)
        );
        await getVideoEventsForChat('456', undefined, end);
        expect(client.find).toHaveBeenLastCalledWith(
            { ringAccountId: '456', timestamp: { $lt: end } }, expect.any(Object)
        );
        await expect(getVideoEventsForChat(undefined)).rejects.toThrow('verified Ring account ID');
    });

    it('deduplicates a Ring notification within its Ring account', async () => {
        await storeVideoEvent('Motion', 'https://mega.example/video', new Date(), undefined, 'Front', null, '123', 'ding-1');
        expect(client.updateOne).toHaveBeenCalledWith(
            { _id: expect.anything() },
            { $setOnInsert: expect.objectContaining({ ringAccountId: '123', description: 'Motion' }) },
            { upsert: true }
        );
        expect(client.insertOne).not.toHaveBeenCalled();
    });

    it('persists doorbell presses independently of their AI category', async () => {
        await storeVideoEvent('Visitor', 'https://mega.example/video', new Date(), undefined, 'Front', 'person', '123', 'ding-1', undefined, true);
        expect(client.updateOne).toHaveBeenCalledWith(
            { _id: expect.anything() },
            { $setOnInsert: expect.objectContaining({ category: 'person', isDoorbellPress: true }) },
            { upsert: true }
        );
    });

    it('returns the original timestamp when a Ring event already exists', async () => {
        const original = new Date('2026-11-06T23:59:59.000Z');
        client.updateOne.mockResolvedValue({ matchedCount: 1, upsertedCount: 0 });
        client.findOne.mockResolvedValue({ timestamp: original });
        const saved = await storeVideoEvent('Motion', 'https://mega.example/video', new Date(), undefined, 'Front', null, '123', 'ding-1');
        expect(saved).toEqual({ id: expect.stringMatching(/^[a-f\d]{24}$/), timestamp: original });
    });
    it.each([
        ['car passing by', 'vehicle'],
        ['person(s)', 'person'],
        ['animals', 'animal']
    ])('translates legacy %s categories to %s on read', async (oldCategory, category) => {
        eventCursor.toArray.mockResolvedValue([{
            _id: { toString: () => 'event-id' },
            category: oldCategory
        }]);
        await expect(getVideoEventsForDay(new Date('2026-11-06'), new Date('2026-11-07'), '123'))
            .resolves.toEqual([{ id: 'event-id', category }]);
    });

    it('loads a MEGA thumbnail link by event id', async () => {
        client.findOne.mockResolvedValue({ thumbnailLink: 'https://mega.nz/file/id#key' });

        await expect(getVideoEventThumbnailLink('0123456789abcdef01234567', '123'))
            .resolves.toBe('https://mega.nz/file/id#key');

        expect(client.findOne).toHaveBeenCalledWith(
            { _id: expect.objectContaining({ value: '0123456789abcdef01234567' }), ringAccountId: '123' },
            { projection: { _id: 0, thumbnailLink: 1 } }
        );
        expect(client.close).not.toHaveBeenCalled();
    });

    it('loads a MEGA link by event id for in-page video playback', async () => {
        client.findOne.mockResolvedValue({ megaLink: 'https://mega.nz/file/id#key' });

        await expect(getVideoEventMegaLink('0123456789abcdef01234567', '123'))
            .resolves.toBe('https://mega.nz/file/id#key');

        expect(ObjectId).toHaveBeenCalledWith('0123456789abcdef01234567');
        expect(client.findOne).toHaveBeenCalledWith(
            { _id: expect.objectContaining({ value: '0123456789abcdef01234567' }), ringAccountId: '123' },
            { projection: { _id: 0, megaLink: 1 } }
        );
        expect(client.close).not.toHaveBeenCalled();
    });

    it('keeps the shared client open while video links are loaded concurrently', async () => {
        client.findOne
            .mockResolvedValueOnce({ thumbnailLink: 'https://mega.nz/file/thumbnail#key' })
            .mockResolvedValueOnce({ megaLink: 'https://mega.nz/file/video#key' });

        await expect(Promise.all([
            getVideoEventThumbnailLink('0123456789abcdef01234567', '123'),
            getVideoEventMegaLink('0123456789abcdef01234567', '123')
        ])).resolves.toEqual([
            'https://mega.nz/file/thumbnail#key',
            'https://mega.nz/file/video#key'
        ]);
        expect(client.close).not.toHaveBeenCalled();
    });

    it('rejects invalid event ids without querying MongoDB', async () => {
        await expect(getVideoEventMegaLink('not-an-id', '123')).resolves.toBeNull();
        expect(client.findOne).not.toHaveBeenCalled();
    });

    it('atomically assigns a browser endpoint to the current account', async () => {
        const subscription = {
            endpoint: 'https://fcm.googleapis.com/fcm/send/test',
            keys: { p256dh: 'public-key', auth: 'auth-secret' }
        };
        await storePushSubscription(subscription, 'Person@Example.com');

        expect(client.createIndex).toHaveBeenCalledWith({ endpoint: 1 }, { unique: true });
        expect(client.updateOne).toHaveBeenCalledWith(
            { endpoint: subscription.endpoint },
            expect.objectContaining({
                $set: expect.objectContaining({ endpoint: subscription.endpoint, accountEmail: 'person@example.com', subscription })
            }),
            { upsert: true }
        );
        expect(client.collection).toHaveBeenCalledWith('pushSubscriptions');
        expect(client.close).not.toHaveBeenCalled();
    });

    it('loads stored browser push subscriptions', async () => {
        const subscriptions = [{ endpoint: 'https://fcm.googleapis.com/fcm/send/test' }];
        eventCursor.toArray.mockResolvedValue(subscriptions);

        await expect(getPushSubscriptions('person@example.com')).resolves.toBe(subscriptions);
        expect(client.find).toHaveBeenCalledWith(
            { accountEmail: 'person@example.com' },
            { projection: { _id: 0, endpoint: 1, accountEmail: 1, subscription: 1 } }
        );
        expect(client.close).not.toHaveBeenCalled();
    });

    it('deletes a browser push subscription by endpoint', async () => {
        const endpoint = 'https://fcm.googleapis.com/fcm/send/test';
        await deletePushSubscription(endpoint, 'person@example.com');

        expect(client.deleteOne).toHaveBeenCalledWith({ endpoint, accountEmail: 'person@example.com' });
        expect(client.close).not.toHaveBeenCalled();
    });

    it('defaults push notification categories to all and honors saved selections', async () => {
        client.findOne.mockResolvedValueOnce(null);
        await expect(getPushCategories('person@example.com'))
            .resolves.toEqual(['delivery', 'vehicle', 'person', 'animal', 'trash', 'uncategorized']);

        client.findOne.mockResolvedValueOnce({ value: ['person', 'delivery'] });
        await expect(getPushCategories('person@example.com')).resolves.toEqual(['delivery', 'person', 'trash']);

        client.findOne.mockResolvedValueOnce({ value: [] });
        await expect(getPushCategories('person@example.com')).resolves.toEqual(['trash']);

        client.findOne.mockResolvedValueOnce({ value: ['person', 'delivery'], trashPreferenceSet: true });
        await expect(getPushCategories('person@example.com')).resolves.toEqual(['delivery', 'person']);

        client.findOne.mockResolvedValueOnce({ value: ['trash'], trashPreferenceSet: true });
        await expect(getPushCategories('person@example.com')).resolves.toEqual(['trash']);
    });

    it('stores push notification categories and rejects invalid ones', async () => {
        await expect(setPushCategories('Person@Example.com', ['person', 'delivery']))
            .resolves.toEqual(['delivery', 'person']);
        expect(client.updateOne).toHaveBeenCalledWith(
            { key: 'account:person@example.com:pushCategories', accountEmail: 'person@example.com' },
            { $set: {
                key: 'account:person@example.com:pushCategories',
                accountEmail: 'person@example.com',
                type: 'pushCategories',
                value: ['delivery', 'person'],
                trashPreferenceSet: true
            } },
            { upsert: true }
        );
        await expect(setPushCategories('person@example.com', ['other'])).rejects.toThrow(TypeError);
    });

    it('updates Slack settings without including omitted secret fields', async () => {
        await updateSlackSettings('Person@Example.com', { channelId: 'new-channel' });

        expect(client.updateOne).toHaveBeenCalledWith(
            { key: 'account:person@example.com:slackSettings', accountEmail: 'person@example.com' },
            { $set: expect.objectContaining({
                channelId: 'new-channel',
                accountEmail: 'person@example.com',
                type: 'slackSettings'
            }) },
            { upsert: true }
        );
        const update = client.updateOne.mock.calls[0][1].$set;
        expect(update).not.toHaveProperty('botToken');
        expect(update).not.toHaveProperty('signingSecret');
    });

    it('requires account MEGA settings and reads legacy and multi-account records', async () => {
        client.findOne.mockResolvedValue(null);

        await expect(getMegaAccounts('Person@Example.com')).resolves.toEqual([]);
        await expect(getMegaCredentials('Person@Example.com')).rejects.toThrow('MEGA storage is not configured for this Ring owner.');
        await expect(getMegaSettingsStatus('Person@Example.com')).resolves.toEqual({
            hasCredentials: false,
            accountCount: 0
        });

        client.findOne.mockResolvedValue({ email: 'owner@example.com', password: 'owner-password' });
        await expect(getMegaAccounts('Person@Example.com')).resolves.toEqual([{
            email: 'owner@example.com',
            password: 'owner-password'
        }]);
        await expect(getMegaCredentials('Person@Example.com')).resolves.toEqual([{
            email: 'owner@example.com',
            password: 'owner-password'
        }]);
        await expect(getMegaSettingsStatus('Person@Example.com')).resolves.toEqual({
            hasCredentials: true,
            accountCount: 1
        });

        client.findOne.mockResolvedValue({
            accounts: [
                { email: 'Owner@Example.com', password: 'owner-password' },
                { email: 'second@example.com', password: 'second-password' },
                { email: 'owner@example.com', password: 'duplicate' },
                { email: 'incomplete@example.com' }
            ]
        });
        await expect(getMegaAccounts('Person@Example.com')).resolves.toEqual([
            { email: 'owner@example.com', password: 'owner-password' },
            { email: 'second@example.com', password: 'second-password' }
        ]);
        await expect(getMegaSettingsStatus('Person@Example.com')).resolves.toEqual({
            hasCredentials: true,
            accountCount: 2
        });
    });

    it('saves timestamped MEGA usage snapshots against the megaSettings record', async () => {
        const checkedAt = new Date('2026-11-06T12:00:00.000Z');

        await saveMegaAccountUsage('Person@Example.com', [
            { email: ' Owner@Example.com ', spaceUsed: 100, spaceTotal: 1000, checkedAt },
            { email: 'owner@example.com', spaceUsed: 200, spaceTotal: 1000, checkedAt },
            { email: 'invalid@example.com', spaceUsed: 10, spaceTotal: 0, checkedAt },
            { email: 'missing-time@example.com', spaceUsed: 10, spaceTotal: 100 }
        ]);

        expect(client.updateOne).toHaveBeenCalledWith(
            { key: 'account:person@example.com:megaSettings', accountEmail: 'person@example.com' },
            { $set: { accountUsage: [
                { email: 'owner@example.com', spaceUsed: 100, spaceTotal: 1000, checkedAt }
            ] } }
        );
    });

    it('uses persisted usage to choose the next MEGA account and keeps newer upload estimates', async () => {
        resetMegaAccountUsageCache();
        const checkedAt = new Date('2026-11-06T12:00:00.000Z');
        const settings = {
            accounts: [
                { email: 'owner@example.com', password: 'owner-password' },
                { email: 'second@example.com', password: 'second-password' }
            ],
            accountUsage: [
                { email: 'owner@example.com', spaceUsed: 100, spaceTotal: 1000, checkedAt },
                { email: 'second@example.com', spaceUsed: 150, spaceTotal: 1000, checkedAt },
                { email: 'removed@example.com', spaceUsed: 1, spaceTotal: 2000, checkedAt }
            ]
        };
        client.findOne.mockResolvedValue(settings);

        const accounts = await getMegaAccounts('Person@Example.com');
        expect(orderMegaAccounts(accounts)[0].email).toBe('owner@example.com');

        recordMegaAccountUpload(accounts[0], 800);
        const reloaded = await getMegaAccounts('Person@Example.com');
        expect(orderMegaAccounts(reloaded)[0].email).toBe('second@example.com');
    });

    it('requires complete account MEGA settings and saves them under the account key', async () => {
        client.findOne.mockResolvedValueOnce({ email: 'owner@example.com' });
        await expect(getMegaCredentials('person@example.com')).rejects.toThrow('MEGA storage is not configured for this Ring owner.');

        client.findOne.mockResolvedValueOnce(null);
        await expect(updateMegaSettings('Person@Example.com', { email: 'owner@example.com' }))
            .rejects.toThrow('Both MEGA email and password are required.');

        client.findOne.mockResolvedValueOnce(null);
        await updateMegaSettings('Person@Example.com', { email: 'Owner@Example.com', password: 'owner-password' });
        expect(client.updateOne).toHaveBeenCalledWith(
            { key: 'account:person@example.com:megaSettings', accountEmail: 'person@example.com' },
            {
                $set: {
                    accounts: [{ email: 'owner@example.com', password: 'owner-password' }],
                    accountEmail: 'person@example.com',
                    key: 'account:person@example.com:megaSettings',
                    type: 'megaSettings'
                },
                $unset: { email: '', password: '' }
            },
            { upsert: true }
        );
    });

    it('saves multiple MEGA accounts and validates the list', async () => {
        await expect(updateMegaSettings('Person@Example.com', {
            accounts: [
                { email: 'owner@example.com', password: 'owner-password' },
                { email: 'empty@example.com', password: '' }
            ]
        })).rejects.toThrow('Both MEGA email and password are required for each MEGA account.');

        await expect(updateMegaSettings('Person@Example.com', {
            accounts: [
                { email: 'owner@example.com', password: 'owner-password' },
                { email: 'Owner@Example.com', password: 'second-password' }
            ]
        })).rejects.toThrow('Each MEGA account email must be unique.');

        await expect(updateMegaSettings('Person@Example.com', {
            accounts: Array.from({ length: 21 }, (_, index) => ({
                email: `mega${index}@example.com`,
                password: 'password'
            }))
        })).rejects.toThrow('You can configure up to 20 MEGA accounts.');

        client.findOne.mockResolvedValue({
            accounts: [
                { email: 'owner@example.com', password: 'owner-password' },
                { email: 'second@example.com', password: 'second-password' }
            ]
        });
        await updateMegaSettings('Person@Example.com', {
            accounts: [
                { email: ' Owner@Example.com ', password: 'owner-password' },
                { email: 'second@example.com', password: 'second-password' }
            ]
        });
        expect(client.updateOne).toHaveBeenLastCalledWith(
            { key: 'account:person@example.com:megaSettings', accountEmail: 'person@example.com' },
            {
                $set: {
                    accounts: [
                        { email: 'owner@example.com', password: 'owner-password' },
                        { email: 'second@example.com', password: 'second-password' }
                    ],
                    accountEmail: 'person@example.com',
                    key: 'account:person@example.com:megaSettings',
                    type: 'megaSettings'
                },
                $unset: { email: '', password: '' }
            },
            { upsert: true }
        );

        client.findOne.mockResolvedValueOnce(null);
        await updateMegaSettings('Person@Example.com', { accounts: [] });
        expect(client.updateOne).toHaveBeenLastCalledWith(
            { key: 'account:person@example.com:megaSettings', accountEmail: 'person@example.com' },
            {
                $set: {
                    accounts: [],
                    accountEmail: 'person@example.com',
                    key: 'account:person@example.com:megaSettings',
                    type: 'megaSettings'
                },
                $unset: { email: '', password: '' }
            },
            { upsert: true }
        );
    });

    it('returns only account-scoped Slack settings and signing candidates', async () => {
        client.findOne.mockResolvedValue({
            botToken: 'account-token',
            channelId: 'account-channel',
            signingSecret: 'account-secret'
        });
        await expect(getSlackSettings('Person@Example.com')).resolves.toEqual({
            botToken: 'account-token',
            channelId: 'account-channel',
            signingSecret: 'account-secret'
        });

        eventCursor.toArray.mockResolvedValue([{
            accountEmail: 'Person@Example.com',
            signingSecret: 'account-secret'
        }]);
        await expect(getSlackSigningCandidates()).resolves.toEqual([{
            email: 'person@example.com',
            signingSecret: 'account-secret'
        }]);
    });

    it('lists only Ring tokens belonging to accounts', async () => {
        eventCursor.toArray.mockResolvedValue([
            { accountEmail: 'Person@Example.com', value: 'account-token' }
        ]);
        await expect(listRingAccounts()).resolves.toEqual([
            { email: 'person@example.com', refreshToken: 'account-token' }
        ]);
        expect(client.find).toHaveBeenCalledWith(
            { type: 'refreshToken', accountEmail: { $type: 'string' }, value: { $type: 'string', $ne: '' } },
            { projection: { _id: 0, accountEmail: 1, value: 1 } }
        );
    });

});
