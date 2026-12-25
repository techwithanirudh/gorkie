import {
  isBadRequestError,
  StreamErrorRetryProcessor,
} from '@mastra/core/processors';
import { modelErrors } from '../observability/model-errors';

function errorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return '';
}

export function defaultErrorProcessors() {
  return [
    // First: Mastra stops calling error processors at the first retry result.
    modelErrors,
    new StreamErrorRetryProcessor({
      retryUnknownErrors: true,
      maxRetries: 2,
      delayMs: 3000,
      matchers: [
        {
          match: (error) =>
            /is not supported|unknown model|model[_ ]not[_ ]found|insufficient credits|no endpoints found/i.test(
              errorMessage(error)
            ),
          maxRetries: 0,
        },
        // A hung model has already cost the whole step limit, so the next model
        // answers instead of waiting that long again.
        {
          match: (error) => /modelSettings\.timeout/.test(errorMessage(error)),
          maxRetries: 0,
        },
        // A 400 is deterministic, so fall through to the next model instead.
        { match: isBadRequestError, maxRetries: 0 },
        {
          match: (error) => {
            const code =
              error && typeof error === 'object' && 'code' in error
                ? error.code
                : undefined;
            if (
              typeof code === 'string' &&
              code.toUpperCase() === 'ECONNRESET'
            ) {
              return true;
            }
            return /econnreset|socket hang up/i.test(errorMessage(error));
          },
          maxRetries: 2,
          delayMs: ({ retryCount }) => Math.min(1000 * 2 ** retryCount, 30_000),
        },
        {
          match: (error) =>
            /temporarily rate-limited upstream|too many requests/i.test(
              errorMessage(error)
            ),
          maxRetries: 2,
          delayMs: 3000,
        },
      ],
    }),
  ];
}
