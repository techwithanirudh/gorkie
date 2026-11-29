import { LogLevel, type Logger as SlackLogger } from '@slack/web-api';
import { z } from 'zod';
import { logger } from '.';

function meta(args: unknown[]): Record<string, unknown> {
  const single = z.tuple([z.record(z.string(), z.unknown())]).safeParse(args);
  if (single.success) {
    return single.data[0];
  }
  return args.length > 0 ? { args } : {};
}

export const slackWebLogger: SlackLogger = {
  debug: (...args) => logger.debug('[slack:web-api]', meta(args)),
  info: (...args) => logger.debug('[slack:web-api]', meta(args)),
  // already_in_channel is the bot already being a member, the state we want; the
  // WebClient logs it at warn, so drop it to debug to keep it out of the noise.
  warn: (...args) =>
    args.includes('already_in_channel')
      ? logger.debug('[slack:web-api]', meta(args))
      : logger.warn('[slack:web-api]', meta(args)),
  error: (...args) => logger.error('[slack:web-api]', meta(args)),
  setLevel: () => {
    // pino owns the level; the WebClient must not override it.
  },
  getLevel: () => LogLevel.DEBUG,
  setName: () => {
    // Name is already stamped via the [slack:web-api] prefix.
  },
};
