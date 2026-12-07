import express from 'express';
import { createEventSearchRouter } from './index.mjs';

let server;
let origin;
let getEvents;
let getRingAccountId;

beforeEach(async () => {
  getEvents = jest.fn().mockResolvedValue([{ id: 'event' }]);
  getRingAccountId = jest.fn().mockReturnValue('123');
  const app = express();
  app.use((req, _res, next) => { req.ringOwner = req.get('x-owner'); next(); });
  app.use('/events/search', createEventSearchRouter({ getEvents, getRingAccountId, logger: { error: jest.fn() } }));
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  origin = `http://127.0.0.1:${server.address().port}/events/search`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

test('searches only the caller membership with optional boundaries', async () => {
  const start = '2026-01-01T00:00:00.000Z';
  const response = await fetch(`${origin}?start=${encodeURIComponent(start)}&ringAccountId=another`, {
    headers: { 'x-owner': 'owner@example.com' }
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ events: [{ id: 'event' }], truncated: false });
  expect(getRingAccountId).toHaveBeenCalledWith('owner@example.com');
  expect(getEvents).toHaveBeenCalledWith('123', new Date(start), undefined);
});

test('requires a membership and validates time boundaries', async () => {
  expect((await fetch(origin)).status).toBe(403);
  expect((await fetch(`${origin}?start=invalid`, { headers: { 'x-owner': 'owner@example.com' } })).status).toBe(400);
  expect((await fetch(`${origin}?start=2026-02-01T00%3A00%3A00.000Z&end=2026-01-01T00%3A00%3A00.000Z`, {
    headers: { 'x-owner': 'owner@example.com' }
  })).status).toBe(400);
  expect(getEvents).not.toHaveBeenCalled();
});

test('returns at most 500 events and reports truncation', async () => {
  getEvents.mockResolvedValue(Array.from({ length: 501 }, (_, id) => ({ id })));
  const response = await fetch(origin, { headers: { 'x-owner': 'owner@example.com' } });
  const result = await response.json();
  expect(result.events).toHaveLength(500);
  expect(result.truncated).toBe(true);
});

test('reports event storage failures instead of returning an empty history', async () => {
  getEvents.mockRejectedValue(new Error('database unavailable'));
  const response = await fetch(origin, { headers: { 'x-owner': 'owner@example.com' } });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Could not load events.' });
});
