import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createSync, fetchWithRetry, validItems } from './ysws-sync';

const realFetch = globalThis.fetch;
const syncs: { stop: () => void }[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const sync of syncs.splice(0)) {
    sync.stop();
  }
});

function fakeFetch(responses: (Response | Error)[]) {
  let calls = 0;
  globalThis.fetch = (() => {
    const next = responses[Math.min(calls, responses.length - 1)];
    calls++;
    return next instanceof Error
      ? Promise.reject(next)
      : Promise.resolve(next.clone());
  }) as unknown as typeof fetch;
  return () => calls;
}

function track<T extends { stop: () => void }>(sync: T) {
  syncs.push(sync);
  return sync;
}

describe('fetchWithRetry', () => {
  test('retries a 503 and a network error, then succeeds', async () => {
    const calls = fakeFetch([
      new Response('down', { status: 503 }),
      new Error('ECONNRESET'),
      new Response('ok'),
    ]);
    const response = await fetchWithRetry('https://example.test');
    expect(await response.text()).toBe('ok');
    expect(calls()).toBe(3);
  });

  test('does not retry a 404', async () => {
    const calls = fakeFetch([new Response('gone', { status: 404 })]);
    await expect(fetchWithRetry('https://example.test')).rejects.toThrow('404');
    expect(calls()).toBe(1);
  });

  test('gives up after the retries', async () => {
    const calls = fakeFetch([new Response('down', { status: 500 })]);
    await expect(fetchWithRetry('https://example.test')).rejects.toThrow('500');
    expect(calls()).toBe(3);
  });
});

describe('validItems', () => {
  const item = z.object({ name: z.string(), hours: z.number() });

  test('drops malformed items and keeps the rest', () => {
    const items = validItems(
      item,
      [{ name: 'a', hours: 1 }, { name: 'b' }, { name: 'c', hours: 3 }],
      'test'
    );
    expect(items.map(({ name }) => name)).toEqual(['a', 'c']);
  });

  test('throws when no item fits, so a changed API is noticed', () => {
    expect(() => validItems(item, [{ title: 'a' }], 'test')).toThrow(
      'no item has the expected shape'
    );
  });

  test('accepts an empty list', () => {
    expect(validItems(item, [], 'test')).toEqual([]);
  });
});

describe('createSync', () => {
  test('keeps the last good data when a fetch fails', async () => {
    const state = { fail: false };
    const sync = track(
      createSync<number>({
        cachePath: null,
        intervalMs: 60_000,
        name: 'test',
        sources: {
          shop: () =>
            state.fail
              ? Promise.reject(new Error('timeout'))
              : Promise.resolve([1, 2, 3]),
        },
      })
    );
    await sync.sync();
    state.fail = true;
    await sync.sync();
    expect(sync.items('shop')).toEqual([1, 2, 3]);
    const [health] = sync.health();
    expect(health?.error).toBe('timeout');
    expect(health?.failures).toBe(1);
  });

  test('one failing source does not affect the others', async () => {
    const sync = track(
      createSync<number>({
        cachePath: null,
        intervalMs: 60_000,
        name: 'test',
        sources: {
          broken: () => Promise.reject(new Error('500')),
          fine: () => Promise.resolve([7]),
        },
      })
    );
    await sync.sync();
    expect(sync.items('fine')).toEqual([7]);
    expect(sync.items('broken')).toEqual([]);
  });

  test('distrusts a sudden drop for two syncs, then accepts it', async () => {
    let size = 10;
    const sync = track(
      createSync<number>({
        cachePath: null,
        intervalMs: 60_000,
        name: 'test',
        sources: {
          shop: () =>
            Promise.resolve(Array.from({ length: size }, (_, i) => i)),
        },
      })
    );
    await sync.sync();
    size = 2;
    await sync.sync();
    await sync.sync();
    expect(sync.items('shop')).toHaveLength(10);
    await sync.sync();
    expect(sync.items('shop')).toHaveLength(2);
  });

  test('restores the saved data after a restart, with no fetch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ysws-sync-'));
    const cachePath = join(dir, 'cache.json');
    try {
      const first = track(
        createSync<string>({
          cachePath,
          intervalMs: 60_000,
          name: 'test',
          sources: { shop: () => Promise.resolve(['saved']) },
        })
      );
      await first.sync();
      first.stop();

      let fetched = 0;
      const second = track(
        createSync<string>({
          cachePath,
          intervalMs: 60_000,
          name: 'test',
          sources: {
            shop: () => {
              fetched++;
              return Promise.reject(new Error('offline'));
            },
          },
        })
      );
      await second.ready({ maxWaitMs: 1000 });
      expect(second.items('shop')).toEqual(['saved']);
      expect(fetched).toBe(0);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test('a slow first sync does not hold a question past maxWaitMs', async () => {
    const sync = track(
      createSync<number>({
        cachePath: null,
        intervalMs: 60_000,
        name: 'test',
        sources: {
          shop: () =>
            new Promise((resolve) => setTimeout(() => resolve([1]), 2000)),
        },
      })
    );
    const started = Date.now();
    await sync.ready({ maxWaitMs: 100 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(sync.items('shop')).toEqual([]);
  });
});
