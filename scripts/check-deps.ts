import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const args = process.argv.slice(2);
const selfTest = args.includes('--self-test');
// postbuild runs this from .mastra/output with '.', so the packages checked are
// the ones the built server installs, not the repo's.
const root = resolve(args.find((arg) => !arg.startsWith('--')) ?? '.');
const repo = join(import.meta.dir, '..');

const patchMarkers = [
  'pendingActivity',
  'await toolDisplayFn.activity({ stream: iterable, thread: chatThread, adapter })',
  'const completeActivity = () =>',
  'gorkieActivity',
  'type: "activity_end"',
  'render.abortActivity = async () =>',
  'get(CHAT_CHANNEL_RENDER_CONTEXT_KEY)?.abortActivity?.()',
  'typingGate.transientActivity',
  'advanceFallbackModel',
  'rendersToolsInPlan || toolDisplayFn',
  'stepIsContinued',
  "gorkie's activity display throttles and dedupes its own edits",
  '(!requesterId || requesterId !== actorId)',
  'buildRenderContextForThread(threadId, requestContext?.get("channel")?.userId)',
  '"__mastra_chat_channel_render"',
  'title: `Requesting approval: ',
];

const sources = new Map<string, string>();
function packageSource(name: string): string {
  const cached = sources.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const dist = join(root, 'node_modules', name, 'dist');
  const source = readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js'))
    .map((file) => readFileSync(join(dist, file), 'utf8'))
    .join('\n');
  sources.set(name, source);
  return source;
}

const textChecks = [
  {
    name: 'execute_command background result carries "(PID: <pid>)"',
    pkg: '@mastra/core',
    match: /\(PID: \$\{handle\.pid\}\)/,
    dependent: 'src/mastra/workspace/tools.ts (parses /PID: ([^)]+)\\)/)',
  },
  {
    name: 'Slack adapter keeps its socket client in socketClient before connecting',
    pkg: '@chat-adapter/slack',
    match:
      /this\.socketClient = new SocketModeClient\(\{\s*appToken: this\.appToken,\s*\.\.\.this\.socketTransportOptions\(\)/,
    dependent: 'src/mastra/chat/adapter.ts, src/mastra/chat/socket.ts',
  },
  {
    name: 'channel threads store channel_externalThreadId metadata',
    pkg: '@mastra/core',
    match: /channel_externalThreadId: externalThreadId/,
    dependent: 'src/mastra/lib/memory.ts',
  },
  {
    name: 'approval buttons use the tool_approve: id prefix',
    pkg: '@mastra/core',
    match: /actionId\.startsWith\("tool_approve:"\)/,
    dependent: 'src/mastra/chat/approval-card.ts, src/mastra/chat/handlers.ts',
  },
  {
    name: 'approval buttons use the tool_deny: id prefix',
    pkg: '@mastra/core',
    match: /actionId\.startsWith\("tool_deny:"\)/,
    dependent: 'src/mastra/chat/approval-card.ts, src/mastra/chat/handlers.ts',
  },
  {
    name: 'run timeout error names timeout.totalMs',
    pkg: '@mastra/core',
    match: /\(modelSettings\.timeout\.totalMs\)/,
    dependent: 'src/mastra/agents/orchestrator.ts (formatError)',
  },
].map((check, index) =>
  selfTest && index === 0
    ? { ...check, match: new RegExp(`${check.match.source} gorkie-self-test`) }
    : check
);

const slackAdapterMembers = [
  'handleMessageEvent',
  'planToBlockKit',
  'lookupUser',
  'resolveInlineMentions',
  'resolveMessageMentions',
  'withToken',
  'decodeThreadId',
  'editMessage',
  'editObject',
  'botUserId',
  'webClient',
  'startSocketMode',
  'socketTransportOptions',
];

async function importInstalled(specifier: string): Promise<unknown> {
  return await import(Bun.resolveSync(specifier, root));
}

const checks: {
  name: string;
  dependent: string;
  run: () => string | undefined | Promise<string | undefined>;
}[] = [
  {
    name: '@mastra/core patch markers',
    dependent: 'patches/@mastra+core@1.86.0.patch, src/mastra/chat/activity.ts',
    run: () => {
      const file = join(
        root,
        'node_modules/@mastra/core/dist/run-registry-Bx06ZIN_.js'
      );
      if (!existsSync(file)) {
        return 'run-registry-Bx06ZIN_.js not found, rebuild the patch for the new @mastra/core version';
      }
      const source = readFileSync(file, 'utf8');
      const missing = patchMarkers.filter((marker) => !source.includes(marker));
      return missing.length > 0
        ? `missing in run-registry-Bx06ZIN_.js: ${missing.join(' | ')}`
        : undefined;
    },
  },
  ...textChecks.map((check) => ({
    name: check.name,
    dependent: check.dependent,
    run: () =>
      check.match.test(packageSource(check.pkg))
        ? undefined
        : `${check.pkg} no longer matches ${check.match}`,
  })),
  {
    name: '@mastra/core/channels exports CHAT_CHANNEL_RENDER_CONTEXT_KEY',
    dependent: 'src/mastra/chat/status/index.ts',
    run: async () =>
      z
        .object({ CHAT_CHANNEL_RENDER_CONTEXT_KEY: z.string() })
        .safeParse(await importInstalled('@mastra/core/channels')).success
        ? undefined
        : 'the export is missing or no longer a string',
  },
  {
    // The render context holds the Slack adapter and with it both Slack tokens.
    name: 'spans leave out the channel render context',
    dependent: 'src/mastra/observability/slack-identity.ts',
    run: async () => {
      const { RequestContext } = z
        .object({
          RequestContext: z.custom<
            new (
              entries: [string, unknown][]
            ) => { serializeForSpan: () => unknown }
          >((value) => typeof value === 'function'),
        })
        .parse(await importInstalled('@mastra/core/request-context'));
      const span = new RequestContext([
        ['__mastra_chat_channel_render', { adapter: 'live' }],
      ]).serializeForSpan();
      return JSON.stringify(span) === '{}'
        ? undefined
        : 'serializeForSpan exports it, so Slack tokens would reach Langfuse';
    },
  },
  {
    name: 'Slack adapter stream segment age matches config',
    dependent: 'src/mastra/config.ts (activity.streamSegmentMaxAgeMs)',
    run: () => {
      const upstream = /DEFAULT_STREAM_SEGMENT_MAX_AGE_MS = ([\d.e_]+);/.exec(
        packageSource('@chat-adapter/slack')
      )?.[1];
      const ours = /streamSegmentMaxAgeMs: ([\d_]+),/.exec(
        readFileSync(join(repo, 'src/mastra/config.ts'), 'utf8')
      )?.[1];
      if (!(upstream && ours)) {
        return `could not read the value (adapter: ${upstream}, config: ${ours})`;
      }
      return Number(upstream) === Number(ours.replaceAll('_', ''))
        ? undefined
        : `adapter uses ${Number(upstream)}, config.ts has ${ours}`;
    },
  },
  {
    name: 'SlackAdapter.prototype has the members SlackAgentAdapter uses',
    dependent: 'src/mastra/chat/adapter.ts',
    run: async () => {
      const parsed = z
        .object({
          SlackAdapter: z.custom<{ prototype: object }>(
            (value) => typeof value === 'function'
          ),
        })
        .safeParse(await importInstalled('@chat-adapter/slack'));
      if (!parsed.success) {
        return 'SlackAdapter is no longer exported';
      }
      const { prototype } = parsed.data.SlackAdapter;
      const missing = slackAdapterMembers.filter(
        (member) => !(member in prototype)
      );
      return missing.length > 0 ? `missing: ${missing.join(', ')}` : undefined;
    },
  },
];

const results = await Promise.all(
  checks.map(async (check) => ({
    ...check,
    failure: await Promise.resolve()
      .then(check.run)
      .catch((error: unknown) => `threw: ${String(error)}`),
  }))
);

for (const { name, dependent, failure } of results) {
  console.log(
    failure
      ? `[check-deps] FAIL ${name}: ${failure}. Look at ${dependent}.`
      : `[check-deps] ok   ${name}`
  );
}

if (selfTest) {
  const [expected] = textChecks;
  const failed = results.filter((result) => result.failure);
  const named = failed.length === 1 && failed[0]?.name === expected?.name;
  console.log(
    named
      ? `[check-deps] self-test passed: the broken expectation failed and named ${expected?.dependent}.`
      : '[check-deps] self-test failed: expected exactly the first text check to fail.'
  );
  process.exit(named ? 0 : 1);
}

if (results.some((result) => result.failure)) {
  process.exit(1);
}
console.log('[check-deps] all dependency checks passed.');
