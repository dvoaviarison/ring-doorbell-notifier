import "dotenv/config";
import fs from 'fs';
import { Storage } from 'megajs'
import { stat } from 'fs/promises';
import { checkFileExists, purgeLocalFiles } from '../fileHelper/index.mjs';
import { trackPendingUpload } from '../fileHelper/pendingUpload.mjs';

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

async function openUploadTarget(credentials, fileSize) {
    const accounts = Array.isArray(credentials) ? credentials : [credentials];
    if (!accounts.length) throw new TypeError('MEGA email and password are required.');
    if (accounts.length === 1) {
        return { account: accounts[0], storage: await openMegaStorage(accounts[0]) };
    }

    let best = null;
    let lastError;
    for (const account of accounts) {
        let storage;
        try {
            storage = await openMegaStorage(account);
            const { spaceUsed, spaceTotal } = await storage.getAccountInfo();
            if (!Number.isFinite(spaceUsed) || spaceUsed < 0 ||
                !Number.isFinite(spaceTotal) || spaceTotal <= 0) {
                storage?.close?.();
                continue;
            }
            const free = spaceTotal - spaceUsed;
            if (!best || free > best.free) {
                best?.storage?.close?.();
                best = { account, storage, free };
            } else {
                storage?.close?.();
            }
        } catch (error) {
            lastError = error;
            storage?.close?.();
        }
    }
    if (best) return { account: best.account, storage: best.storage };
    throw lastError ?? new TypeError('MEGA email and password are required.');
}

export async function uploadFileToMegaWithAccount(fileName, credentials) {
    const filePath = `${env.APP_RECORDING_FOLDER}/${fileName}`;
    const stopTracking = trackPendingUpload(filePath);

    try {
        const fileExists = await checkFileExists(filePath);
        if (!fileExists) return { link: undefined, account: null };
        const fileContent = fs.createReadStream(filePath);
        const stats = await stat(filePath);
        const { account, storage } = await openUploadTarget(credentials, stats.size);
        try {
            const file = await storage.upload(
                {
                    name: fileName,
                    size : stats.size
                },
                fileContent).complete;
            return { link: await file.link(), account };
        } finally {
            storage?.close?.();
        }
    } finally {
        stopTracking();
        purgeLocalFiles();
    }
}

export async function uploadFileToMega(fileName, credentials) {
    const upload = await uploadFileToMegaWithAccount(fileName, credentials);
    return upload?.link;
}
