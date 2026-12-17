import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { File } from 'megajs';
import { createEventDeleteRouter } from './index.mjs';

const a = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const b = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const videoLink = 'https://mega.nz/file/abcdefgh#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const thumbnailLink = 'https://mega.nz/file/ijklmnop#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
let events, deleted, calls, opened, configuredAccounts, storages, storage, server, url;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.ringOwner = 'owner@example.com'; next(); });
  app.use('/events', createEventDeleteRouter({
    getRingAccountId: owner => { assert.equal(owner, 'owner@example.com'); return '123'; },
    getEvents: async (ids, account) => {
      assert.equal(account, '123');
      return events.filter(event => ids.includes(event.id));
    },
    deleteEvent: async (id, account) => { assert.equal(account, '123'); deleted.push(id); return 1; },
    getMegaAccounts: async () => configuredAccounts,
    openMegaStorage: async credentials => {
      opened.push(credentials.email);
      return storages.get(credentials.email);
    },
    logger: { error() {} }
  }));
  server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  url = `http://127.0.0.1:${server.address().port}/events`;
});
after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
beforeEach(() => {
  events = [];
  deleted = [];
  calls = [];
  opened = [];
  configuredAccounts = [{ email: 'storage@example.com', password: 'password' }];
  storage = {
    files: {
      videoNode: { shareId: 'abcdefgh', delete: async permanent => calls.push(['video', permanent]) },
      thumbnailNode: { shareId: 'ijklmnop', delete: async permanent => calls.push(['thumbnail', permanent]) }
    },
    close: () => calls.push(['close'])
  };
  storages = new Map([['storage@example.com', storage]]);
});

async function remove(ids) {
  const response = await fetch(url, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids }) });
  return { status: response.status, body: await response.json() };
}

test('deletes files and records, and reports missing IDs', async () => {
  events = [{ id: a, megaLink: videoLink, thumbnailLink, megaAccountEmail: 'storage@example.com' }];
  const response = await remove([a, b]);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { deletedIds: [a], failedIds: [], notFoundIds: [b] });
  assert.deepEqual(calls, [['video', true], ['thumbnail', true], ['close']]);
  assert.deepEqual(deleted, [a]);
});

test('keeps records when file deletion fails and allows missing files on retry', async () => {
  events = [
    { id: a, megaLink: videoLink, thumbnailLink, megaAccountEmail: 'storage@example.com' },
    { id: b, megaLink: videoLink, megaAccountEmail: 'different@example.com' }
  ];
  storage.files.thumbnailNode.delete = async () => { throw new Error('unavailable'); };
  const failed = await remove([a, b]);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body.failedIds, [a, b]);
  assert.deepEqual(deleted, []);
  delete storage.files.videoNode;
  delete storage.files.thumbnailNode;
  const retry = await remove([a]);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body.deletedIds, [a]);
});

test('rejects invalid and duplicate IDs before processing', async () => {
  for (const ids of [[], ['bad'], [a, a.toUpperCase()], Array(101).fill(a)]) {
    assert.equal((await remove(ids)).status, 400);
  }
  assert.deepEqual(deleted, []);
});

test('reports partial failures and deletes events without files', async () => {
  events = [
    { id: a },
    { id: b, megaLink: 'https://example.com/file', megaAccountEmail: 'storage@example.com' }
  ];
  const response = await remove([a, b]);
  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { deletedIds: [a], failedIds: [b], notFoundIds: [] });
  assert.deepEqual(deleted, [a]);
});

test('deletes each event on its owning MEGA account and closes every storage', async () => {
  configuredAccounts = [
    { email: 'storage@example.com', password: 'password' },
    { email: 'second@example.com', password: 'second-password' }
  ];
  const firstStorage = {
    files: {
      videoNode: { shareId: 'abcdefgh', delete: async permanent => calls.push(['first-video', permanent]) }
    },
    close: () => calls.push(['first-close'])
  };
  const secondStorage = {
    files: {
      secondNode: { shareId: 'ijklmnop', delete: async permanent => calls.push(['second-thumb', permanent]) }
    },
    close: () => calls.push(['second-close'])
  };
  storages.set('storage@example.com', firstStorage);
  storages.set('second@example.com', secondStorage);
  events = [
    { id: a, megaLink: videoLink, megaAccountEmail: 'storage@example.com' },
    { id: b, megaLink: thumbnailLink, megaAccountEmail: 'second@example.com' }
  ];
  const response = await remove([a, b]);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { deletedIds: [a, b], failedIds: [], notFoundIds: [] });
  assert.deepEqual(opened, ['storage@example.com', 'second@example.com']);
  assert.deepEqual(calls, [
    ['first-video', true],
    ['second-thumb', true],
    ['first-close'],
    ['second-close']
  ]);
  assert.deepEqual(deleted, [a, b]);
});

test('finds files by key when their public link was removed', async () => {
  events = [{ id: a, megaLink: videoLink, megaAccountEmail: 'storage@example.com' }];
  storage.files.videoNode.shareId = undefined;
  storage.files.videoNode.key = File.fromURL(videoLink).key;
  const response = await remove([a]);
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [['video', true], ['close']]);
});
