import { Router } from 'express';

const maxMegaAccounts = 20;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validCredentials(email, password) {
  return typeof email === 'string' && email.length <= 254 && emailPattern.test(email.trim()) &&
    typeof password === 'string' && password.length > 0 && password.length <= 4096;
}

function validateAccounts(accounts) {
  if (!Array.isArray(accounts) || accounts.length > maxMegaAccounts) return null;
  const seen = new Set();
  const normalized = [];
  for (const account of accounts) {
    const email = account?.email;
    const password = account?.password;
    if (!validCredentials(email, password)) return null;
    const key = email.trim().toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    normalized.push({ email: key, password });
  }
  return normalized;
}

export function createMegaSettingsRouter({ getMegaAccounts, getMegaSettingsStatus, updateMegaSettings, openMegaStorage, logger }) {
  const router = Router();

  router.get('/mega', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await getMegaSettingsStatus(req.accountEmail));
    } catch (error) {
      logger.error('Could not load MEGA settings:', error);
      res.status(500).json({ error: 'Could not load MEGA settings.' });
    }
  });

  router.get('/mega/secrets', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const accounts = await getMegaAccounts(req.accountEmail);
      res.json({
        accounts,
        email: accounts[0]?.email ?? '',
        password: accounts[0]?.password ?? ''
      });
    } catch (error) {
      logger.error('Could not load MEGA secrets:', error);
      res.status(500).json({ error: 'Could not load MEGA secrets.' });
    }
  });

  router.get('/mega/usage', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const storages = [];
    try {
      const accounts = await getMegaAccounts(req.accountEmail);
      if (!accounts.length) {
        return res.status(409).json({ error: 'MEGA storage is not configured.' });
      }
      const accountUsage = [];
      for (const account of accounts) {
        const storage = await openMegaStorage(account);
        storages.push(storage);
        const { spaceUsed, spaceTotal } = await storage.getAccountInfo();
        if (!Number.isFinite(spaceUsed) || spaceUsed < 0 ||
            !Number.isFinite(spaceTotal) || spaceTotal <= 0) {
          throw new Error('Invalid MEGA storage usage.');
        }
        accountUsage.push({ email: account.email, spaceUsed, spaceTotal });
      }
      return res.json({
        spaceUsed: accountUsage.reduce((sum, account) => sum + account.spaceUsed, 0),
        spaceTotal: accountUsage.reduce((sum, account) => sum + account.spaceTotal, 0),
        accounts: accountUsage
      });
    } catch (error) {
      logger.error('Could not load MEGA storage usage:', error);
      return res.status(500).json({ error: 'Could not load MEGA storage usage.' });
    } finally {
      for (const storage of storages) storage?.close();
    }
  });

  router.put('/mega', async (req, res) => {
    let accounts;
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'accounts')) {
      accounts = validateAccounts(req.body.accounts);
      if (!accounts) {
        return res.status(400).json({ error: 'Enter a valid MEGA email and password for each account.' });
      }
    } else {
      const email = req.body?.email;
      const password = req.body?.password;
      if (!validCredentials(email, password)) {
        return res.status(400).json({ error: 'Enter a valid MEGA email and password.' });
      }
      accounts = [{ email: email.trim().toLowerCase(), password }];
    }
    try {
      await updateMegaSettings(req.accountEmail, { accounts });
      return res.set('Cache-Control', 'no-store').json(await getMegaSettingsStatus(req.accountEmail));
    } catch (error) {
      logger.error('Could not save MEGA settings:', error);
      return res.status(500).json({ error: 'Could not save MEGA settings.' });
    }
  });

  return router;
}
