import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { logger } from '../lib/logger';

// Background sync for the YSWS lookup's live sources (the events API and the
// public shops). Every source keeps its last good data, on disk as well as in
// memory, so a failed fetch, an outage or a restart never empties an answer.

const RETRIES = 2;
// A source that returns under half of what it had is more likely broken than
// emptied; keep the old data for this many syncs before believing it.
const MAX_SUSPECT_SYNCS = 2;

class PermanentFetchError extends Error {}

/** fetch with a timeout, `ok` checked, and retries on network errors, 5xx and 429. */
export async function fetchWithRetry(url: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential by design
      await sleep(500 * 2 ** (attempt - 1) + Math.random() * 250);
    }
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        return response;
      }
      const error = `${url} returned ${response.status}`;
      if (response.status < 500 && response.status !== 429) {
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
export function validItems<T extends z.ZodType>({
  raw,
  schema,
  source,
}: {
  raw: unknown;
  schema: T;
  source: string;
}): z.infer<T>[] {
  const list = z.array(z.unknown()).parse(raw);
  const valid = list.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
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

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const savedSchema = z.object({
  lastSync: z.number(),
  sources: z.record(
    z.string(),
    z.object({ fetchedAt: z.number(), items: z.array(z.unknown()) })
  ),
});

export class SourceSync<T> {
  readonly #intervalMs: number;
  readonly #name: string;
  readonly #path: string;
  readonly #sources: Record<string, () => Promise<T[]>>;
  readonly #states = new Map<string, SourceState<T>>();
  #lastSync = 0;
  #restored: Promise<void> | undefined;
  #syncing: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor({
    intervalMs,
    name,
    sources,
  }: {
    intervalMs: number;
    name: string;
    sources: Record<string, () => Promise<T[]>>;
  }) {
    this.#intervalMs = intervalMs;
    this.#name = name;
    this.#path = join(homedir(), '.cache', 'gorkie', `${name}.json`);
    this.#sources = sources;
  }

  /**
   * Makes the data usable: restores the saved copy, starts the background
   * timer, and when the data is older than one interval waits for a sync (at
   * most `maxWaitMs`). A failed or slow sync still serves the saved copy.
   */
  async ready({ maxWaitMs }: { maxWaitMs: number }): Promise<void> {
    if (!this.#restored) {
      this.#restored = this.#restore();
    }
    await this.#restored;
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        this.#sync().catch(() => undefined);
      }, this.#intervalMs);
      this.#timer.unref();
    }
    // Old data (after a restart, or a missed timer) waits for a fresh sync
    // too, instead of answering from a copy that may be a day old.
    if (Date.now() - this.#lastSync > this.#intervalMs) {
      await Promise.race([this.#sync(), sleep(maxWaitMs)]);
    }
  }

  items(source: string): T[] {
    return this.#states.get(source)?.items ?? [];
  }

  health(): {
    ageMinutes: number | null;
    error?: string;
    items: number;
    source: string;
  }[] {
    return Object.keys(this.#sources).map((source) => {
      const state = this.#states.get(source);
      return {
        ageMinutes: state?.fetchedAt
          ? Math.round((Date.now() - state.fetchedAt) / 60_000)
          : null,
        ...(state?.error ? { error: state.error } : {}),
        items: state?.items.length ?? 0,
        source,
      };
    });
  }

  /** Starts a sync unless one is running, and returns it. */
  #sync(): Promise<void> {
    this.#syncing ??= this.#syncAll().finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  async #syncAll(): Promise<void> {
    const started = Date.now();
    await Promise.all(
      Object.entries(this.#sources).map(([source, load]) =>
        this.#refresh({ load, source })
      )
    );
    this.#lastSync = Date.now();
    await this.#persist();
    logger.info('[ysws] sync done', {
      ms: this.#lastSync - started,
      name: this.#name,
      sources: Object.fromEntries(
        [...this.#states].map(([source, state]) => [
          source,
          state.error ? `stale: ${state.error}` : state.items.length,
        ])
      ),
    });
  }

  async #refresh({
    load,
    source,
  }: {
    load: () => Promise<T[]>;
    source: string;
  }): Promise<void> {
    const previous = this.#states.get(source);
    try {
      const items = await load();
      const dropped =
        previous &&
        previous.items.length >= 5 &&
        items.length < previous.items.length / 2 &&
        previous.suspect < MAX_SUSPECT_SYNCS;
      if (dropped) {
        this.#states.set(source, {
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
      this.#states.set(source, {
        failures: 0,
        fetchedAt: Date.now(),
        items,
        suspect: 0,
      });
    } catch (error) {
      const failures = (previous?.failures ?? 0) + 1;
      this.#states.set(source, {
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

  async #persist(): Promise<void> {
    try {
      await mkdir(dirname(this.#path), { recursive: true });
      const temp = `${this.#path}.tmp`;
      await writeFile(
        temp,
        JSON.stringify({
          lastSync: this.#lastSync,
          sources: Object.fromEntries(this.#states),
        })
      );
      await rename(temp, this.#path);
    } catch (error) {
      logger.warn('[ysws] could not save the sync cache', {
        error: message(error),
        path: this.#path,
      });
    }
  }

  async #restore(): Promise<void> {
    try {
      const saved = savedSchema.parse(
        JSON.parse(await readFile(this.#path, 'utf8'))
      );
      for (const [source, { fetchedAt, items }] of Object.entries(
        saved.sources
      )) {
        if (source in this.#sources && !this.#states.has(source)) {
          // The file is only ever written by this sync, from typed data.
          this.#states.set(source, {
            failures: 0,
            fetchedAt,
            items: items as T[],
            suspect: 0,
          });
        }
      }
      this.#lastSync = saved.lastSync;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('[ysws] could not read the sync cache', {
          error: message(error),
          path: this.#path,
        });
      }
    }
  }
}
