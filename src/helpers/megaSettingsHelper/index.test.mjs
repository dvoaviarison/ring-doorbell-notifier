import express from 'express';
import { createMegaSettingsRouter } from './index.mjs';

const accounts = [
  { email: 'owner@example.com', password: 'owner-password' },
  { email: 'second@example.com', password: 'second-password' }
];

test('MEGA settings expose aggregate status and multiple accounts', async () => {
  const getMegaAccounts = jest.fn(async () => accounts);
  const getMegaSettingsStatus = jest.fn(async () => ({ hasCredentials: true, accountCount: 2 }));
  const updateMegaSettings = jest.fn();
  const logger = { error: jest.fn() };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.accountEmail = req.get('x-test-user'); next(); });
  app.use('/settings', createMegaSettingsRouter({
    getMegaAccounts, getMegaSettingsStatus, updateMegaSettings, logger
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/settings/mega`;

  try {
    const status = await fetch(url, { headers: { 'x-test-user': 'owner@example.com' } });
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(await status.json()).toEqual({ hasCredentials: true, accountCount: 2 });
    expect(getMegaAccounts).not.toHaveBeenCalled();

    const secrets = await fetch(`${url}/secrets`, { headers: { 'x-test-user': 'owner@example.com' } });
    expect(secrets.headers.get('cache-control')).toBe('no-store');
    expect(await secrets.json()).toEqual({
      accounts,
      email: 'owner@example.com',
      password: 'owner-password'
    });
    expect(getMegaAccounts).toHaveBeenCalledWith('owner@example.com');

    const update = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': 'owner@example.com' },
      body: JSON.stringify({
        accounts: [
          { email: ' First@Example.com ', password: 'first-password' },
          { email: 'second@example.com', password: 'second-password' }
        ]
      })
    });
    expect(update.status).toBe(200);
    expect(updateMegaSettings).toHaveBeenCalledWith('owner@example.com', {
      accounts: [
        { email: 'first@example.com', password: 'first-password' },
        { email: 'second@example.com', password: 'second-password' }
      ]
    });

    const legacy = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': 'owner@example.com' },
      body: JSON.stringify({ email: ' Owner@Example.com ', password: 'new-password' })
    });
    expect(legacy.status).toBe(200);
    expect(updateMegaSettings).toHaveBeenLastCalledWith('owner@example.com', {
      accounts: [{ email: 'owner@example.com', password: 'new-password' }]
    });

    const cleared = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': 'owner@example.com' },
      body: JSON.stringify({ accounts: [] })
    });
    expect(cleared.status).toBe(200);
    expect(updateMegaSettings).toHaveBeenLastCalledWith('owner@example.com', { accounts: [] });

    for (const body of [
      { email: 'not-an-email', password: 'password' },
      { accounts: [{ email: 'owner@example.com', password: 'password' }, { email: 'Owner@Example.com', password: 'password' }] },
      { accounts: [{ email: 'owner@example.com', password: '' }] },
      { accounts: Array.from({ length: 21 }, (_, index) => ({ email: `mega${index}@example.com`, password: 'password' })) }
    ]) {
      const invalid = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-test-user': 'owner@example.com' },
        body: JSON.stringify(body)
      });
      expect(invalid.status).toBe(400);
    }
    expect(updateMegaSettings).toHaveBeenCalledTimes(3);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test('MEGA usage aggregates all accounts and closes every storage session', async () => {
  const getMegaAccounts = jest.fn().mockResolvedValue(accounts);
  const firstStorage = {
    getAccountInfo: jest.fn().mockResolvedValue({ spaceUsed: 450, spaceTotal: 1000 }),
    close: jest.fn()
  };
  const secondStorage = {
    getAccountInfo: jest.fn().mockResolvedValue({ spaceUsed: 300, spaceTotal: 2000 }),
    close: jest.fn()
  };
  const openMegaStorage = jest.fn().mockResolvedValue(firstStorage);
  const logger = { error: jest.fn() };
  const app = express();
  app.use((req, _res, next) => { req.accountEmail = 'owner@example.com'; next(); });
  app.use('/settings', createMegaSettingsRouter({ getMegaAccounts, openMegaStorage, logger }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/settings/mega/usage`;

  try {
    openMegaStorage
      .mockResolvedValueOnce(firstStorage)
      .mockResolvedValueOnce(secondStorage);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      spaceUsed: 750,
      spaceTotal: 3000,
      accounts: [
        { email: 'owner@example.com', spaceUsed: 450, spaceTotal: 1000 },
        { email: 'second@example.com', spaceUsed: 300, spaceTotal: 2000 }
      ]
    });
    expect(getMegaAccounts).toHaveBeenCalledWith('owner@example.com');
    expect(openMegaStorage).toHaveBeenNthCalledWith(1, accounts[0]);
    expect(openMegaStorage).toHaveBeenNthCalledWith(2, accounts[1]);
    expect(firstStorage.close).toHaveBeenCalledTimes(1);
    expect(secondStorage.close).toHaveBeenCalledTimes(1);

    firstStorage.getAccountInfo.mockResolvedValueOnce({ spaceUsed: 10, spaceTotal: 100 });
    secondStorage.getAccountInfo.mockRejectedValueOnce(new Error('MEGA unavailable'));
    openMegaStorage
      .mockResolvedValueOnce(firstStorage)
      .mockResolvedValueOnce(secondStorage);
    expect((await fetch(url)).status).toBe(500);
    expect(firstStorage.close).toHaveBeenCalledTimes(2);
    expect(secondStorage.close).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalled();

    firstStorage.getAccountInfo.mockResolvedValueOnce({ spaceUsed: 1, spaceTotal: 0 });
    secondStorage.getAccountInfo.mockResolvedValueOnce({ spaceUsed: 1, spaceTotal: 10 });
    openMegaStorage
      .mockResolvedValueOnce(firstStorage)
      .mockResolvedValueOnce(secondStorage);
    expect((await fetch(url)).status).toBe(500);
    expect(firstStorage.close).toHaveBeenCalledTimes(3);
    expect(secondStorage.close).toHaveBeenCalledTimes(2);

    getMegaAccounts.mockResolvedValueOnce([]);
    const missing = await fetch(url);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ error: 'MEGA storage is not configured.' });
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});
