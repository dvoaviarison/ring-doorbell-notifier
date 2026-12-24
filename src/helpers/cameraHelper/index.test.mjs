import express from 'express';
import { createCameraRouter } from './index.mjs';

test('only an owner can refresh camera event subscriptions', async () => {
  const staleApi = { getLocations: jest.fn().mockResolvedValue([{ cameras: [{ name: 'Front Door' }] }]) };
  const refreshedApi = {
    getLocations: jest.fn().mockResolvedValue([{ cameras: [{ name: 'Front Door' }, { name: 'Back Door' }] }])
  };
  let currentApi = staleApi;
  const refreshRingAccount = jest.fn(async () => { currentApi = refreshedApi; });
  const logger = { error: jest.fn() };
  const app = express();
  app.use((req, _res, next) => {
    req.accountEmail = req.get('x-user');
    req.ringOwner = req.get('x-owner');
    next();
  });
  app.use('/cameras', createCameraRouter({
    getRingApi: jest.fn(() => currentApi), refreshRingAccount, logger
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/cameras`;

  try {
    const automaticList = await fetch(url, { headers: { 'x-user': 'owner@example.com', 'x-owner': 'owner@example.com' } });
    expect(await automaticList.json()).toEqual(['Front Door']);
    expect(refreshRingAccount).not.toHaveBeenCalled();

    const memberRefresh = await fetch(`${url}/refresh`, {
      method: 'POST',
      headers: { 'x-user': 'member@example.com', 'x-owner': 'owner@example.com' }
    });
    expect(memberRefresh.status).toBe(403);
    expect(refreshRingAccount).not.toHaveBeenCalled();

    const ownerRefresh = await fetch(`${url}/refresh`, {
      method: 'POST',
      headers: { 'x-user': 'owner@example.com', 'x-owner': 'owner@example.com' }
    });
    expect(ownerRefresh.status).toBe(200);
    expect(await ownerRefresh.json()).toEqual(['Front Door', 'Back Door']);
    expect(refreshRingAccount).toHaveBeenCalledTimes(1);
    expect(staleApi.getLocations).toHaveBeenCalledTimes(1);
    expect(refreshedApi.getLocations).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});
