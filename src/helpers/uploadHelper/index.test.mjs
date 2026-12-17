jest.mock('megajs', () => ({
    Storage: jest.fn().mockImplementation(() => ({
        ready: Promise.resolve({
            upload: jest.fn().mockReturnValue({
                complete: Promise.resolve({ link: jest.fn().mockResolvedValue('https://mega.example/file') })
            })
        })
    }))
}));

jest.mock('fs', () => ({ createReadStream: jest.fn(() => 'video-stream') }));
jest.mock('fs/promises', () => ({ stat: jest.fn().mockResolvedValue({ size: 12 }) }));
jest.mock('../fileHelper/index.mjs', () => ({
    checkFileExists: jest.fn().mockResolvedValue(true),
    purgeLocalFiles: jest.fn()
}));
jest.mock('../fileHelper/pendingUpload.mjs', () => ({ trackPendingUpload: jest.fn(() => jest.fn()) }));

import { Storage } from 'megajs';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { checkFileExists, purgeLocalFiles } from '../fileHelper/index.mjs';
import { trackPendingUpload } from '../fileHelper/pendingUpload.mjs';
import { openMegaStorage, uploadFileToMega, uploadFileToMegaWithAccount } from './index.mjs';
import { recordMegaAccountUsage, resetMegaAccountUsageCache } from './usageCache.mjs';

describe('MEGA uploads', () => {
    const credentials = { email: 'owner@example.com', password: 'owner-password' };
    const accounts = [
        { email: 'first@example.com', password: 'first-password' },
        { email: 'second@example.com', password: 'second-password' }
    ];
    const previousRecordingFolder = process.env.APP_RECORDING_FOLDER;

    beforeEach(() => {
        process.env.APP_RECORDING_FOLDER = '/recordings';
        resetMegaAccountUsageCache();
        jest.clearAllMocks();
        checkFileExists.mockResolvedValue(true);
        stat.mockResolvedValue({ size: 12 });
        Storage.mockImplementation(() => ({
            ready: Promise.resolve({
                upload: jest.fn().mockReturnValue({
                    complete: Promise.resolve({ link: jest.fn().mockResolvedValue('https://mega.example/file') })
                })
            })
        }));
    });

    afterAll(() => {
        if (previousRecordingFolder === undefined) delete process.env.APP_RECORDING_FOLDER;
        else process.env.APP_RECORDING_FOLDER = previousRecordingFolder;
    });

    function mockAccountStorages(links = {}) {
        const uploads = {};
        const storages = {};
        for (const account of accounts) {
            uploads[account.email] = jest.fn().mockReturnValue({
                complete: Promise.resolve({
                    link: jest.fn().mockResolvedValue(links[account.email] ?? `https://mega.example/${account.email}`)
                })
            });
            storages[account.email] = {
                getAccountInfo: jest.fn(),
                upload: uploads[account.email],
                close: jest.fn()
            };
        }
        Storage.mockImplementation(account => ({ ready: Promise.resolve(storages[account.email]) }));
        return { uploads, storages };
    }

    it('uploads with the supplied owner credentials', async () => {
        await expect(uploadFileToMega('recording.mp4', credentials))
            .resolves.toBe('https://mega.example/file');

        expect(Storage).toHaveBeenCalledWith({
            ...credentials,
            userAgent: 'RingDoorbellNotifier'
        });
        expect(checkFileExists).toHaveBeenCalledWith('/recordings/recording.mp4');
        expect(createReadStream).toHaveBeenCalledWith('/recordings/recording.mp4');
        expect(stat).toHaveBeenCalledWith('/recordings/recording.mp4');
        expect(trackPendingUpload).toHaveBeenCalledWith('/recordings/recording.mp4');
        expect(purgeLocalFiles).toHaveBeenCalled();
        const storage = await Storage.mock.results[0].value.ready;
        expect(storage.upload).toHaveBeenCalledWith(
            { name: 'recording.mp4', size: 12 },
            'video-stream'
        );
    });

    it('requires owner credentials', async () => {
        expect(() => openMegaStorage()).toThrow('MEGA email and password are required.');
        await expect(uploadFileToMega('recording.mp4')).rejects.toThrow('MEGA email and password are required.');
        expect(Storage).not.toHaveBeenCalled();
    });

    it('starts uploading immediately with one login when accounts have no cached usage', async () => {
        const { uploads, storages } = mockAccountStorages({ [accounts[0].email]: 'https://mega.example/0' });

        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/0',
            account: accounts[0]
        });

        expect(Storage).toHaveBeenCalledTimes(1);
        expect(Storage).toHaveBeenCalledWith({ ...accounts[0], userAgent: 'RingDoorbellNotifier' });
        expect(storages[accounts[0].email].getAccountInfo).not.toHaveBeenCalled();
        expect(storages[accounts[1].email].getAccountInfo).not.toHaveBeenCalled();
        expect(uploads[accounts[0].email]).toHaveBeenCalledWith(
            { name: 'recording.mp4', size: 12 },
            'video-stream'
        );
        expect(uploads[accounts[1].email]).not.toHaveBeenCalled();
        expect(storages[accounts[0].email].close).toHaveBeenCalledTimes(1);
    });

    it('alternates accounts while usage is unknown', async () => {
        mockAccountStorages({
            [accounts[0].email]: 'https://mega.example/0',
            [accounts[1].email]: 'https://mega.example/1'
        });

        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/0',
            account: accounts[0]
        });
        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/1',
            account: accounts[1]
        });

        expect(Storage.mock.calls.map(([account]) => account.email))
            .toEqual([accounts[0].email, accounts[1].email]);
    });

    it('uploads to the cached account with the most free space and decrements it after upload', async () => {
        recordMegaAccountUsage(accounts[0], { spaceUsed: 900, spaceTotal: 1000 });
        recordMegaAccountUsage(accounts[1], { spaceUsed: 890, spaceTotal: 1000 });
        const { storages } = mockAccountStorages({
            [accounts[0].email]: 'https://mega.example/0',
            [accounts[1].email]: 'https://mega.example/1'
        });

        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/1',
            account: accounts[1]
        });
        // The second account now has 98 free, so the next upload goes to the first account.
        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/0',
            account: accounts[0]
        });

        expect(Storage.mock.calls.map(([account]) => account.email))
            .toEqual([accounts[1].email, accounts[0].email]);
        expect(storages[accounts[0].email].getAccountInfo).not.toHaveBeenCalled();
        expect(storages[accounts[1].email].getAccountInfo).not.toHaveBeenCalled();
    });

    it('falls back to the next account when the selected upload fails', async () => {
        recordMegaAccountUsage(accounts[0], { spaceUsed: 700, spaceTotal: 1000 });
        recordMegaAccountUsage(accounts[1], { spaceUsed: 800, spaceTotal: 1000 });
        const firstClose = jest.fn();
        const secondClose = jest.fn();
        const secondUpload = jest.fn().mockReturnValue({
            complete: Promise.resolve({
                link: jest.fn().mockResolvedValue('https://mega.example/second')
            })
        });
        Storage.mockImplementation(account => ({
            ready: Promise.resolve(account.email === accounts[0].email
                ? {
                    upload: jest.fn().mockReturnValue({
                        complete: Promise.resolve().then(() => {
                            throw new Error('upload failed');
                        })
                    }),
                    close: firstClose
                }
                : { upload: secondUpload, close: secondClose })
        }));

        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/second',
            account: accounts[1]
        });

        expect(firstClose).toHaveBeenCalledTimes(1);
        expect(secondClose).toHaveBeenCalledTimes(1);
        expect(secondUpload).toHaveBeenCalledWith(
            { name: 'recording.mp4', size: 12 },
            'video-stream'
        );
        expect(createReadStream).toHaveBeenCalledTimes(2);
    });

    it('falls back to the next account when the selected account cannot be opened', async () => {
        recordMegaAccountUsage(accounts[0], { spaceUsed: 700, spaceTotal: 1000 });
        recordMegaAccountUsage(accounts[1], { spaceUsed: 800, spaceTotal: 1000 });
        const secondUpload = jest.fn().mockReturnValue({
            complete: Promise.resolve({
                link: jest.fn().mockResolvedValue('https://mega.example/second')
            })
        });
        Storage.mockImplementation(account => ({
            ready: account.email === accounts[0].email
                ? Promise.reject(new Error('login failed'))
                : Promise.resolve({ upload: secondUpload, close: jest.fn() })
        }));

        await expect(uploadFileToMegaWithAccount('recording.mp4', accounts)).resolves.toEqual({
            link: 'https://mega.example/second',
            account: accounts[1]
        });

        expect(createReadStream).toHaveBeenCalledTimes(1);
        expect(secondUpload).toHaveBeenCalled();
    });
});
