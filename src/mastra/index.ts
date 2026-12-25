import { join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import { MastraCompositeStore } from '@mastra/core/storage';
import { DuckDBStore } from '@mastra/duckdb';
import { LangfuseExporter } from '@mastra/langfuse';
import { MastraStorageExporter, Observability } from '@mastra/observability';
import { env } from '@/env';
import { exploreAgent as explore } from './agents/explore';
import orchestrator from './agents/orchestrator';
import { researchAgent as research } from './agents/research';
import { summarizer } from './agents/summarizer';
import { registerEvents } from './chat/events';
import { setChat, setMastra } from './chat/instance';
import { drainTurns } from './chat/turn-drain';
import { backgroundTasks as backgroundTaskConfig, shutdown } from './config';
import { postgresStore, runMigrations } from './db';
import { buildAllowlist } from './lib/allowed-users';
import { logger } from './lib/logger';
import { selfCheck } from './lib/self-check';
import { LangfuseFeedbackExporter } from './observability/langfuse-feedback';
import { slackIdentity } from './observability/slack-identity';
import { prepareScheduledFire } from './schedule-hooks';

process.on('unhandledRejection', (err: unknown) => {
  logger.error('[process] unhandled rejection', { err });
});
process.on('uncaughtException', (err: Error) => {
  logger.error('[process] uncaught exception', { err });
});

export const mastra = new Mastra({
  agents: { orchestrator, summarizer, research, explore },
  // Socket Mode needs no inbound traffic, and this API has no auth of its own.
  server: { drainTimeout: shutdown.drainTimeoutMs, host: env.HOST },
  backgroundTasks: {
    enabled: true,
    backpressure: 'queue',
    globalConcurrency: backgroundTaskConfig.globalConcurrency,
    perAgentConcurrency: backgroundTaskConfig.perAgentConcurrency,
    defaultTimeoutMs: backgroundTaskConfig.timeoutMs,
    untilIdleMaxIdleMs: backgroundTaskConfig.untilIdleMaxIdleMs,
    cleanup: { cleanupIntervalMs: backgroundTaskConfig.cleanupIntervalMs },
  },
  schedules: { prepare: prepareScheduledFire },
  // Polls every 10s. Left to sleep until the next known fire, a schedule
  // created while the server runs is missed until a restart, because the
  // wake that create() publishes never reaches the running scheduler.
  scheduler: { enabled: true },
  storage:
    env.NODE_ENV === 'production'
      ? postgresStore
      : new MastraCompositeStore({
          id: 'composite-storage',
          default: postgresStore,
          domains: {
            observability: await new DuckDBStore({
              path: join(env.PROJECT_ROOT, 'observability.duckdb'),
            }).getStore('observability'),
          },
        }),
  observability: new Observability({
    configs: {
      default: {
        excludeSpanTypes: [
          SpanType.MAPPING,
          SpanType.MEMORY_OPERATION,
          // One span per model call, each holding the whole prompt: with
          // screenshots in context that is up to 60MB of base64 per step,
          // copied and serialized by tracing and the Langfuse exporter. A
          // 20-screenshot turn pushed gorkie past 2GB and froze it (Dec 6).
          SpanType.MODEL_INFERENCE,
          SpanType.MODEL_CHUNK,
          SpanType.MODEL_STEP,
          SpanType.PROCESSOR_RUN,
          SpanType.SKILL_ACTION,
          SpanType.WORKSPACE_ACTION,
        ],
        serviceName: 'orchestrator',
        exporters: [
          ...(env.NODE_ENV === 'production'
            ? []
            : [new MastraStorageExporter()]),
          new LangfuseFeedbackExporter(),
          new LangfuseExporter({
            baseUrl: env.LANGFUSE_BASE_URL,
            environment: env.NODE_ENV,
            publicKey: env.LANGFUSE_PUBLIC_KEY,
            realtime: env.NODE_ENV !== 'production',
            secretKey: env.LANGFUSE_SECRET_KEY,
          }),
        ],
        spanOutputProcessors: [slackIdentity],
      },
    },
  }),
  logger,
});

// The generated server entry calls mastra.shutdown() on SIGTERM.
const shutdownMastra = mastra.shutdown.bind(mastra);
mastra.shutdown = async ({ drainTimeout = shutdown.drainTimeoutMs } = {}) => {
  const deadline = Date.now() + drainTimeout;
  await drainTurns({ drainTimeout, mastra });
  await shutdownMastra({ drainTimeout: Math.max(0, deadline - Date.now()) });
};

await runMigrations();
setMastra(mastra);

const channels = orchestrator.getChannels();
if (!channels) {
  throw new Error('The orchestrator has no Slack channels configured.');
}
channels
  .initialize(mastra)
  .then(async () => {
    const { sdk } = channels;
    if (!sdk) {
      throw new Error('Channels initialized without a chat instance.');
    }
    setChat(sdk);
    await selfCheck();
    registerEvents();
    await buildAllowlist();
    await mastra.startWorkers();
    logger.info('[agent] online');
  })
  .catch((err: unknown) => {
    logger.error('[agent] initialization failed', { err });
    process.exit(1);
  });
