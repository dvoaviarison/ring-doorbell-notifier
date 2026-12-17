const accountUsage = new Map();
let rotationOffset = 0;

function accountKey(account) {
    return typeof account?.email === 'string' ? account.email.trim().toLowerCase() : '';
}

export function normalizeMegaAccounts(credentials) {
    const accounts = Array.isArray(credentials) ? credentials : [credentials];
    const seen = new Set();
    const unique = [];
    for (const account of accounts) {
        const key = accountKey(account);
        if (key) {
            if (seen.has(key)) continue;
            seen.add(key);
        }
        unique.push(account);
    }
    return unique;
}

export function recordMegaAccountUsage(account, info) {
    const key = accountKey(account);
    const spaceUsed = Number(info?.spaceUsed);
    const spaceTotal = Number(info?.spaceTotal);
    if (!key || !Number.isFinite(spaceUsed) || spaceUsed < 0 ||
        !Number.isFinite(spaceTotal) || spaceTotal <= 0) return;
    accountUsage.set(key, {
        spaceUsed,
        spaceTotal,
        free: Math.max(0, spaceTotal - spaceUsed),
        updatedAt: Date.now()
    });
}

export function recordMegaAccountUpload(account, bytes) {
    const key = accountKey(account);
    const entry = accountUsage.get(key);
    if (!key || !entry || !(entry.spaceTotal > 0) ||
        !Number.isFinite(bytes) || bytes <= 0) return;
    const spaceUsed = entry.spaceUsed + bytes;
    accountUsage.set(key, {
        spaceUsed,
        spaceTotal: entry.spaceTotal,
        free: Math.max(0, entry.spaceTotal - spaceUsed),
        updatedAt: Date.now()
    });
}

export function markMegaAccountUnavailable(account) {
    const key = accountKey(account);
    if (!key) return;
    accountUsage.set(key, { unavailable: true, updatedAt: Date.now() });
}

export function orderMegaAccounts(credentials) {
    const accounts = normalizeMegaAccounts(credentials);
    if (accounts.length <= 1) return accounts;

    const offset = rotationOffset++ % accounts.length;
    const ranked = accounts.map((account, index) => {
        const entry = accountUsage.get(accountKey(account));
        const rotation = (index - offset + accounts.length) % accounts.length;
        if (entry?.spaceTotal > 0 && Number.isFinite(entry.free)) {
            return { account, group: 0, free: entry.free, rotation, index };
        }
        return {
            account,
            group: entry?.unavailable ? 2 : 1,
            free: -Infinity,
            rotation,
            index
        };
    });

    ranked.sort((a, b) =>
        a.group - b.group ||
        b.free - a.free ||
        a.rotation - b.rotation ||
        a.index - b.index
    );
    return ranked.map(entry => entry.account);
}

export function resetMegaAccountUsageCache() {
    accountUsage.clear();
    rotationOffset = 0;
}
