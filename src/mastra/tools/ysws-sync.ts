import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { logger } from '../lib/logger';

// Background sync for the YSWS lookup's live sources (the events API and the
// public shops). Every source keeps its last good data, on disk as well as in
// memory, so a failed fetch, an outage or a restart never empties an answer.

const TIMEOUT_MS = 10_000;
const RETRIES = 2;
// A source that returns under half of what it had is more likely broken than
// emptied; keep the old data for this many syncs before believing it.
const MAX_SUSPECT_SYNCS = 2;
const MIN_ITEMS_FOR_DROP_CHECK = 5;

class PermanentFetchError extends Error {}

const retryable = (status: number) => status >= 500 || status === 429;

/** fetch with a timeout, `ok` checked, and retries on network errors, 5xx and 429. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential by design
      await sleep(500 * 2 ** (attempt - 1) + Math.random() * 250);
    }
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) {
        return response;
      }
      const error = `${url} returned ${response.status}`;
      if (!retryable(response.status)) {
        throw new PermanentFetchError(error);
      }
      lastError = new Error(error);
    } catch (error) {
      if (error instanceof PermanentFetchError) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Parses a list item by item, dropping the ones that do not fit instead of
 * failing the whole source over one malformed or renamed entry.
 */
export function validItems<T extends z.ZodType>(
  element: T,
  raw: unknown,
  source: string
): z.infer<T>[] {
  const list = z.array(z.unknown()).parse(raw);
  const valid: z.infer<T>[] = [];
  for (const entry of list) {
    const parsed = element.safeParse(entry);
    if (parsed.success) {
      valid.push(parsed.data);
    }
  }
  if (list.length > 0 && valid.length === 0) {
    throw new Error(`${source}: no item has the expected shape`);
  }
  if (valid.length < list.length) {
    logger.warn('[ysws] dropped malformed items', {
      dropped: list.length - valid.length,
      source,
    });
  }
  return valid;
}

interface SourceState<T> {
  error?: string;
  failures: number;
  fetchedAt: number;
  items: T[];
  suspect: number;
}

export interface SourceHealth {
  ageMinutes: number | null;
  error?: string;
  failures: number;
  items: number;
  source: string;
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function createSync<T>({
  cachePath,
  intervalMs,
  name,
  sources,
}: {
  /** Where the last good data is kept across restarts; null keeps it in memory only. */
  cachePath?: string | null;
  intervalMs: number;
  name: string;
  sources: Record<string, () => Promise<T[]>>;
}) {
  const path =
    cachePath === undefined
      ? join(homedir(), '.cache', 'gorkie', `${name}.json`)
      : cachePath;
  const states = new Map<string, SourceState<T>>();
  let lastSync = 0;
  let syncing: Promise<void> | undefined;
  let restored: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function refresh(source: string, load: () => Promise<T[]>) {
    const previous = states.get(source);
    try {
      const items = await load();
      const dropped =
        previous &&
        previous.items.length >= MIN_ITEMS_FOR_DROP_CHECK &&
        items.length < previous.items.length / 2 &&
        previous.suspect < MAX_SUSPECT_SYNCS;
      if (dropped) {
        states.set(source, {
          ...previous,
          error: `returned ${items.length} items, down from ${previous.items.length}; kept the earlier data`,
          suspect: previous.suspect + 1,
        });
        logger.warn('[ysws] source shrank, kept its earlier data', {
          items: items.length,
          previous: previous.items.length,
          source,
        });
        return;
      }
      states.set(source, {
        failures: 0,
        fetchedAt: Date.now(),
        items,
        suspect: 0,
      });
    } catch (error) {
      const failures = (previous?.failures ?? 0) + 1;
      states.set(source, {
        error: message(error),
        failures,
        fetchedAt: previous?.fetchedAt ?? 0,
        items: previous?.items ?? [],
        suspect: previous?.suspect ?? 0,
      });
      const log = failures >= 3 ? logger.error : logger.warn;
      log.call(logger, '[ysws] source fetch failed', {
        error: message(error),
        failures,
        keptItems: previous?.items.length ?? 0,
        source,
      });
    }
  }

  async function persist() {
    if (!path) {
      return;
    }
    try {
      await mkdir(dirname(path), { recursive: true });
      const temp = `${path}.tmp`;
      await writeFile(
        temp,
        JSON.stringify({ lastSync, sources: Object.fromEntries(states) })
      );
      await rename(temp, path);
    } catch (error) {
      logger.warn('[ysws] could not save the sync cache', {
        error: message(error),
        path,
      });
    }
  }

  async function restore() {
    if (!path) {
      return;
    }
    try {
      const saved = z
        .object({
          lastSync: z.number(),
          sources: z.record(
            z.string(),
            z.object({ fetchedAt: z.number(), items: z.array(z.unknown()) })
          ),
        })
        .parse(JSON.parse(await readFile(path, 'utf8')));
      for (const [source, { fetchedAt, items }] of Object.entries(
        saved.sources
      )) {
        if (source in sources && !states.has(source)) {
          // The file is only ever written by this sync, from typed data.
          states.set(source, {
            failures: 0,
            fetchedAt,
            items: items as T[],
            suspect: 0,
          });
        }
      }
      ({ lastSync } = saved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('[ysws] could not read the sync cache', {
          error: message(error),
          path,
        });
      }
    }
  }

  async function syncAll() {
    const started = Date.now();
    await Promise.all(
      Object.entries(sources).map(([source, load]) => refresh(source, load))
    );
    lastSync = Date.now();
    await persist();
    logger.info('[ysws] sync done', {
      ms: lastSync - started,
      name,
      sources: Object.fromEntries(
        [...states].map(([source, state]) => [
          source,
          state.error ? `stale: ${state.error}` : state.items.length,
        ])
      ),
    });
  }

  /** Starts a sync unless one is running, and returns it. */
  function sync() {
    syncing ??= syncAll().finally(() => {
      syncing = undefined;
    });
    return syncing;
  }

  /**
   * Makes the data usable: restores the saved copy, starts the background
   * timer, and waits for a first sync (at most `maxWaitMs`) only when there
   * is no data at all. Stale data is served at once while a sync refreshes it.
   */
  async function ready({ maxWaitMs }: { maxWaitMs: number }) {
    restored ??= restore();
    await restored;
    if (!timer) {
      timer = setInterval(() => {
        sync().catch(() => undefined);
      }, intervalMs);
      timer.unref();
    }
    const empty = [...states.values()].every(({ items }) => items.length === 0);
    if (empty) {
      await Promise.race([sync(), sleep(maxWaitMs)]);
    } else if (Date.now() - lastSync > intervalMs) {
      sync().catch(() => undefined);
    }
  }

  function items(source: string): T[] {
    return states.get(source)?.items ?? [];
  }

  function health(): SourceHealth[] {
    return Object.keys(sources).map((source) => {
      const state = states.get(source);
      return {
        ageMinutes: state?.fetchedAt
          ? Math.round((Date.now() - state.fetchedAt) / 60_000)
          : null,
        ...(state?.error ? { error: state.error } : {}),
        failures: state?.failures ?? 0,
        items: state?.items.length ?? 0,
        source,
      };
    });
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  return { health, items, ready, stop, sync };
}
