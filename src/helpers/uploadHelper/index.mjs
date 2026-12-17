import "dotenv/config";
import fs from 'fs';
import { Storage } from 'megajs'
import { stat } from 'fs/promises';
import { checkFileExists, purgeLocalFiles } from '../fileHelper/index.mjs';
import { trackPendingUpload } from '../fileHelper/pendingUpload.mjs';
import {
    markMegaAccountUnavailable,
    orderMegaAccounts,
    recordMegaAccountUpload
} from './usageCache.mjs';

const { env } = process;

export function openMegaStorage(credentials) {
    assertCredentials(credentials);
    return new Storage({
        email: credentials.email,
        password: credentials.password,
        userAgent: 'RingDoorbellNotifier'
    }).ready;
}

function assertCredentials(credentials) {
    if (typeof credentials?.email !== 'string' || !credentials.email ||
        typeof credentials?.password !== 'string' || !credentials.password) {
        throw new TypeError('MEGA email and password are required.');
    }
}

export async function uploadFileToMegaWithAccount(fileName, credentials) {
    const filePath = `${env.APP_RECORDING_FOLDER}/${fileName}`;
    const stopTracking = trackPendingUpload(filePath);

    try {
        const fileExists = await checkFileExists(filePath);
        if (!fileExists) return { link: undefined, account: null };
        const stats = await stat(filePath);
        const accounts = orderMegaAccounts(credentials);
        if (!accounts.length) throw new TypeError('MEGA email and password are required.');

        let lastError;
        for (const account of accounts) {
            let storage;
            let fileContent;
            try {
                storage = await openMegaStorage(account);
                fileContent = fs.createReadStream(filePath);
                const file = await storage.upload(
                    {
                        name: fileName,
                        size: stats.size
                    },
                    fileContent).complete;
                const link = await file.link();
                recordMegaAccountUpload(account, stats.size);
                return { link, account };
            } catch (error) {
                lastError = error;
                fileContent?.destroy?.();
                if (accounts.length > 1) markMegaAccountUnavailable(account);
            } finally {
                storage?.close?.();
            }
        }
        throw lastError ?? new TypeError('MEGA email and password are required.');
    } finally {
        stopTracking();
        purgeLocalFiles();
    }
}

export async function uploadFileToMega(fileName, credentials) {
    const upload = await uploadFileToMegaWithAccount(fileName, credentials);
    return upload?.link;
}
