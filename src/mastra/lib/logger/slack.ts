import { LogLevel, type Logger as SlackLogger } from '@slack/web-api';
import { logger } from '.';

export const slackWebLogger: SlackLogger = {
  debug: (...args) => logger.debug('[slack:web-api]', { args }),
  info: (...args) => logger.debug('[slack:web-api]', { args }),
  // already_in_channel is the bot already being a member, the state we want; the
  // WebClient logs it at warn, so drop it to debug to keep it out of the noise.
  warn: (...args) =>
    args.includes('already_in_channel')
      ? logger.debug('[slack:web-api]', { args })
      : logger.warn('[slack:web-api]', { args }),
  error: (...args) => logger.error('[slack:web-api]', { args }),
  setLevel: () => {
    // pino owns the level; the WebClient must not override it.
  },
  getLevel: () => LogLevel.DEBUG,
  setName: () => undefined,
};
