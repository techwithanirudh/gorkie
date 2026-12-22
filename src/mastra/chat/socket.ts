import { z } from 'zod';
import { slackSocket as config } from '../config';
import { logger } from '../lib/logger';

// The parts of the adapter's private SocketModeClient used here.
interface SocketClient {
  on: (event: string, listener: () => void) => unknown;
  websocket?: { terminate: () => void };
}

const socketClientSchema = z.custom<SocketClient>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    'on' in value &&
    typeof value.on === 'function'
);

const transportSchema = z.looseObject({
  clientOptions: z.looseObject({}).optional(),
});

// The adapter does not pass its timeout on to the request for a new socket
// address. Sent into a dropped network, that request hung until the kernel gave
// up about 15 minutes later, and gorkie heard nothing from Slack until then.
export function withSocketTimeout(transport: unknown) {
  const { clientOptions, ...rest } = transportSchema.parse(transport);
  return {
    ...rest,
    clientOptions: {
      ...clientOptions,
      timeout: config.requestTimeoutMs,
      retryConfig: {
        forever: true,
        factor: 1.3,
        maxTimeout: config.maxRetryDelayMs,
      },
    },
  };
}

// The client only starts pinging once the socket is open, so a handshake that
// never finishes would wait forever. Ending it makes the client start over.
export function watchSocket(value: unknown): void {
  const client = socketClientSchema.parse(value);
  let handshake: NodeJS.Timeout | undefined;
  let lostAt: number | undefined;
  client.on('connecting', () => {
    clearTimeout(handshake);
    handshake = setTimeout(() => {
      logger.warn('[slack] socket handshake timed out, trying again');
      client.websocket?.terminate();
    }, config.handshakeTimeoutMs);
  });
  client.on('close', () => {
    clearTimeout(handshake);
    lostAt ??= Date.now();
  });
  client.on('connected', () => {
    clearTimeout(handshake);
    if (lostAt !== undefined) {
      logger.info('[slack] socket reconnected', {
        offlineSeconds: Math.round((Date.now() - lostAt) / 1000),
      });
      lostAt = undefined;
    }
  });
}
