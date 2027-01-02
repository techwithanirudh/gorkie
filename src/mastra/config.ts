import { env } from '@/env';
export const sandbox = {
  executionTimeout: 15 * 60 * 1000,
  autoBackgroundMs: 2 * 60 * 1000,
  // Starting a command takes under 2s on a healthy sandbox. A hung one took
  // 20 to 57s per spawn, and the model kept probing it for many minutes.
  spawnTimeoutMs: 20_000,
  // A Slack scan that needs longer than this should be narrowed, not waited on.
  codeModeTimeoutMs: 5 * 60 * 1000,
  maxJobs: 3,
  timeout: 16 * 60 * 1000,
  // A cold clone or a large push runs well past the 60s a command gets by
  // default.
  gitTimeout: 5 * 60 * 1000,
  workdir: '/home/user',
  daytona: {
    image: 'gorkie-workspace-2.0',
    // Daytona counts physical cores: 1 is 2 vCPUs.
    cores: 1,
    memoryMib: 1024,
    diskMaxMib: 20 * 1024,
    // Daytona bills a stopped sandbox's disk, so an unused one is deleted.
    idleExpirySeconds: 7 * 24 * 60 * 60,
    courierTimeoutSeconds: 15 * 60,
    maxTransferBytes: 1_000_000_000,
  },
};

// Cloudflare deletes an account made by `wrangler deploy --temporary` after this
// long unless someone claims it.
export const temporaryDeploy = {
  lifetimeMinutes: 60,
};

export const upload = {
  maxBytes: 1_000_000_000,
  maxFiles: 10,
  // Messages with files, not files.
  maxPerTurn: 5,
};

export const file = {
  // Without a cap, `fallocate -l 8G x && read_file x` OOMs the host (reachable
  // from injected repo content).
  maxReadBytes: 10 * 1024 * 1024,
};

export const image = {
  maxEditBytes: 8 * 1024 * 1024,
  requestTimeoutMs: 5 * 60 * 1000,
  // Matches Mastra read_file's 10MB media default.
  maxViewBytes: 10 * 1024 * 1024,
  // Vision models cap inline images per request (GLM: 8 images, 64 MiB total,
  // non-retryable 400 over that). Keep only the most recent within these bounds.
  maxContextImages: 8,
  maxContextBytes: 60 * 1024 * 1024,
};

export const agentmail = {
  inbox: 'gorkie@agentmail.to',
  // Attachments travel base64-encoded inside one API request, a third larger.
  maxAttachmentBytes: 10 * 1024 * 1024,
};

export const agent = {
  id: 'orchestrator',
  // TokenLimiterProcessor counts system and conversation messages with a
  // heuristic estimate, not tool schemas or the reply, so the 1M window also
  // has to hold the tool definitions, the 64k output and the estimate's error.
  maxTokens: { input: 800_000, output: 64_000 },
  maxProcessorRetries: 2,
  batchWindowMs: 500,
  maxSteps: 1000,
  modelTimeout: { firstChunkMs: 2 * 60 * 1000, stepMs: 5 * 60 * 1000 },
  turnTimeoutMs: 45 * 60 * 1000,
  // How often a message held back by someone else's turn checks for its own.
  turnPollMs: 250,
  // A thread refuses a message while an answer is still being posted, or for the
  // 15 seconds an expired run keeps its lease.
  refusedSendMs: 5 * 60_000,
};

// A YSWS turn cannot answer until ysws_check has run. The checker runs inline,
// so it gets its own short budget, and the steps on either side are capped so
// a turn that keeps calling tools still ends with a written answer.
export const yswsCheck = {
  timeoutMs: 4 * 60 * 1000,
  // The checker loses its tools here, so it writes its report before the timeout.
  reportAfterMs: 3 * 60 * 1000,
  maxSteps: 25,
  // Tool steps after the first ysws_lookup before the check is forced.
  stepsBeforeCheck: 15,
  // Tool steps after the check before the model must write its answer.
  stepsAfterCheck: 2,
};

// Slack documents 10 searches a minute per user token, with a daily limit behind
// it, and production was blocked after as few as 4 quick ones.
export const slackSearch = {
  pace: { limit: 2, intervalMs: 15_000 },
  // About 90 seconds of queue at that pace.
  maxQueued: 12,
  // Slack asks apps to stay under 10 searches for one question.
  maxPerTurn: 10,
  // How long after a person's message a turn resumed by wait may still search.
  waitGrantMs: 24 * 60 * 60 * 1000,
};

// The tags in a channel's topic and description that tell AI agents what they may
// do there. A sweep rereads every joined channel well before an entry expires.
export const agentRules = {
  joinedMs: 10 * 60_000,
  maxAgeMs: 30 * 60_000,
  maxChannels: 10_000,
  sweepMs: 10 * 60_000,
};

// Reconnecting to Slack after the network drops.
export const slackSocket = {
  requestTimeoutMs: 10_000,
  maxRetryDelayMs: 10_000,
  handshakeTimeoutMs: 15_000,
};

export const userMCP = {
  discoveryTimeoutMs: 10_000,
};

export const exa = {
  timeoutMs: 30_000,
  livecrawlTimeoutMs: 15_000,
};

export const gate = {
  maxTokens: { output: 16 },
  contextMessages: 8,
  maxMessageChars: 1200,
  timeoutMs: 10_000,
};

export const summarizer = {
  id: 'summarizer',
  maxTokens: { output: 32_768 },
};

export const scheduledTasks = {
  minInterval: env.NODE_ENV === 'production' ? 30 * 60 * 1000 : 60 * 1000,
};

export const limitWindowHours = 5;

export const dayMs = 24 * 60 * 60 * 1000;

export const limits = {
  tokens: { max: 3_000_000, noun: 'tokens' },
  web: { max: 300, noun: 'web lookups' },
  send: { max: 50, noun: 'messages sent' },
};

export const send = {
  maxMemberPages: 20,
};

export const shutdown = {
  // Mastra can spend this twice on SIGTERM, so a process manager's stop
  // timeout must exceed double it.
  drainTimeoutMs: env.NODE_ENV === 'production' ? 120_000 : 10_000,
  abortLeadMs: 10_000,
};

export const subagent = {
  maxSteps: 50,
};

export const wrapUp = {
  subagent: { warnBeforeMs: 3 * 60 * 1000, stopBeforeMs: 2 * 60 * 1000 },
  // The orchestrator needs time to write and post its answer, PR links included.
  orchestrator: { warnBeforeMs: 5 * 60 * 1000, stopBeforeMs: 2 * 60 * 1000 },
};

const taskTimeoutMs = 15 * 60 * 1000;

export const backgroundTasks = {
  globalConcurrency: 10,
  perAgentConcurrency: 5,
  timeoutMs: taskTimeoutMs,
  // How long an activity card follows a task before it calls it failed.
  followTimeoutMs: taskTimeoutMs + 5 * 60 * 1000,
  cleanupIntervalMs: 60 * 60 * 1000,
};

export const threadReads = {
  maxMessages: 2000,
  maxTranscriptChars: 400_000,
};

export const emoji = {
  listTtl: 5 * 60 * 1000,
  searchUrl: 'https://emojis.raygen.dev',
  proxyUrl: 'https://hackclub-slack-emoji-proxy.vercel.app/api/emoji',
  searchResults: 8,
  searchTimeoutMs: 3000,
};

export const activity = {
  // Slack refuses the bot past about 50 chat.update calls a minute across
  // every thread, so edits share one limiter at 40 a minute, smoothed.
  editIntervalMs: 2000,
  slackEdits: { limit: 2, interval: 3000 },
  maxPhases: 8,
  maxTools: 32,
  taskPollMs: 5000,
  // Slack rejects markdown_text past 12,000 characters, so a long answer moves
  // to a new message at the first line break past answerSplitChars.
  answerSplitChars: 10_000,
  maxMarkdownChars: 12_000,
  maxMessageChars: 11_500,
  maxTitleChars: 48,
  channelLookupMs: 1000,
};

export const optIn = {
  refreshMs: 10 * 60 * 1000,
};

export const database = {
  connectAttemptTimeoutMs: 2000,
  // A text this long is saved once per workflow snapshot, however often it repeats.
  sharedTextMinChars: 4096,
};
