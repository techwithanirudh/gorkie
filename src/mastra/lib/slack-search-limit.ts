import pLimit from 'p-limit';
import { slackSearch as config } from '../config';
import { rateLimitSchema } from '../types/tools/index';
import { logger } from './logger';

// Every turn searches with the same user token, so they share one Slack budget.
// Going over it blocks search for everyone, for 5 minutes at a time.
const queue = pLimit(1);
const recent: number[] = [];
let blockedUntil = 0;

export class SearchPausedError extends Error {}

function assertNotBlocked(): void {
  const ms = Math.max(0, blockedUntil - Date.now());
  if (ms > 0) {
    throw new SearchPausedError(
      `Slack has rate limited search for ${Math.ceil(ms / 1000)} more seconds, so no search ran. Do not search again before then. Still answer: use what you already have and the other tools (for YSWS questions, ysws_lookup), and say once which points you could not cross-check in Slack. Never refuse because search is down.`
    );
  }
}

export function assertSearchReady(): void {
  assertNotBlocked();
  if (queue.pendingCount >= config.maxQueued) {
    throw new SearchPausedError(
      'Too many Slack searches are already waiting, so this one did not run. Answer from what you already have, and say once which points you could not cross-check in Slack.'
    );
  }
}

// Runs a group of search calls with nothing else searching in between. A search
// that is still queued when Slack blocks the token fails at once, unsent.
export function queueSearch<T>(work: () => Promise<T>): Promise<T> {
  return queue(work);
}

// Every request to assistant.search.context goes through here, inside
// queueSearch, because Slack counts retries and extra pages too.
export async function sendSearch<T>(send: () => Promise<T>): Promise<T> {
  assertNotBlocked();
  const oldest = recent.at(-config.pace.limit);
  if (oldest !== undefined) {
    const wait = oldest + config.pace.intervalMs - Date.now();
    if (wait > 0) {
      await Bun.sleep(wait);
    }
  }
  recent.push(Date.now());
  recent.splice(0, recent.length - config.pace.limit);
  try {
    return await send();
  } catch (error) {
    const seconds = rateLimitSchema.safeParse(error).data?.retryAfter;
    if (seconds !== undefined) {
      blockedUntil = Date.now() + seconds * 1000;
      logger.warn('[search] Slack rate limited search', {
        queued: queue.pendingCount,
        retryAfterSeconds: seconds,
      });
    }
    throw error;
  }
}
