import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const args = process.argv.slice(2);
const url =
  args.find((arg) => arg.startsWith('--url='))?.slice('--url='.length) ??
  'http://localhost:4111';
const repo = join(import.meta.dir, '..');

const results: {
  step: string;
  status: 'PASS' | 'FAIL' | 'SKIP';
  note: string;
}[] = [];

function run({
  step,
  cmd,
  quiet = false,
}: {
  step: string;
  cmd: string[];
  quiet?: boolean;
}): string {
  console.log(`\n[smoke] ${step}: ${cmd.join(' ')}`);
  const started = performance.now();
  const proc = Bun.spawnSync(cmd, {
    cwd: repo,
    stdout: quiet ? 'pipe' : 'inherit',
    stderr: 'inherit',
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  results.push({
    step,
    status: proc.exitCode === 0 ? 'PASS' : 'FAIL',
    note: `exit ${proc.exitCode}, ${seconds}s`,
  });
  return proc.stdout?.toString() ?? '';
}

run({ step: 'typecheck', cmd: ['bun', 'run', 'typecheck'] });
// `bun run check` sees 0 files inside a .claude/worktrees checkout, because
// biome.jsonc ignores **/.claude, so Biome is pointed at the folders directly.
run({ step: 'biome', cmd: ['npx', 'biome', 'check', 'src', 'scripts'] });
run({ step: 'check-deps', cmd: ['bun', 'scripts/check-deps.ts'] });

const manifest = z
  .looseObject({
    dependencies: z.record(z.string(), z.string()).optional(),
    devDependencies: z.record(z.string(), z.string()).optional(),
  })
  .parse(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')));
if (
  manifest.dependencies?.['drizzle-kit'] ||
  manifest.devDependencies?.['drizzle-kit']
) {
  run({ step: 'drizzle-kit check', cmd: ['bunx', 'drizzle-kit', 'check'] });
} else {
  results.push({
    step: 'drizzle-kit check',
    status: 'SKIP',
    note: 'drizzle-kit is not a dependency',
  });
}

if (args.includes('--no-build')) {
  results.push({ step: 'build', status: 'SKIP', note: '--no-build' });
} else {
  run({ step: 'build', cmd: ['bun', 'run', 'build'] });
}

async function checkServer(): Promise<void> {
  // Only probes a server the owner already runs. Starting one here would race
  // the live bot for its Slack Socket Mode connection.
  const probe = await fetch(`${url}/api/agents`, {
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined);
  if (!probe) {
    results.push({
      step: 'mastra api',
      status: 'FAIL',
      note: `no Mastra server answered at ${url}. Start yours first (this script never starts one), or pass --url=<url>.`,
    });
    return;
  }

  const output = run({
    step: 'mastra api agent list',
    cmd: ['bunx', 'mastra', 'api', '--url', url, 'agent', 'list'],
    quiet: true,
  });
  const listed = z
    .string()
    .transform((text, ctx) => {
      try {
        return JSON.parse(text);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'not JSON' });
        return z.NEVER;
      }
    })
    .pipe(
      z.looseObject({
        data: z.array(z.looseObject({ id: z.string().optional() })),
      })
    )
    .safeParse(output);
  console.log(
    listed.success
      ? `[smoke] agents: ${listed.data.data.map((agent) => agent.id ?? '?').join(', ')}`
      : `[smoke] agent list output was not the expected { data: [...] } JSON:\n${output.slice(0, 500)}`
  );

  // mastra 1.40's `api` command has no schedule subcommand, so schedules come
  // from the same server's REST route.
  const response = await fetch(`${url}/api/schedules`, {
    signal: AbortSignal.timeout(10_000),
  }).catch((error: unknown) => String(error));
  const schedules =
    typeof response === 'string' || !response.ok
      ? undefined
      : z
          .object({
            schedules: z.array(
              z.looseObject({ id: z.string(), status: z.string().optional() })
            ),
          })
          .safeParse(await response.json()).data?.schedules;
  results.push(
    schedules
      ? {
          step: 'GET /api/schedules',
          status: 'PASS',
          note: `${schedules.length} schedules`,
        }
      : {
          step: 'GET /api/schedules',
          status: 'FAIL',
          note:
            typeof response === 'string'
              ? response
              : `HTTP ${response.status} or unexpected body`,
        }
  );
}

if (args.includes('--api')) {
  await checkServer();
}

async function checkModel(): Promise<void> {
  // Loaded only here: src/env.ts validates every secret at import time.
  const { env } = await import('../src/env');
  const { createGateway, generateText } = await import('ai');
  const started = performance.now();
  const reply = await generateText({
    model: createGateway({ apiKey: env.AI_GATEWAY_API_KEY })('vmc/gorkie'),
    prompt: 'Reply with the single word: ok',
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const { inputTokens, outputTokens } = reply.usage;
  results.push({
    step: 'vmc/gorkie prompt',
    status: reply.text.length > 0 ? 'PASS' : 'FAIL',
    note: `${reply.text.length} chars, ${inputTokens} in / ${outputTokens} out tokens, ${seconds}s`,
  });
}

if (args.includes('--model')) {
  await checkModel().catch((error: unknown) => {
    results.push({
      step: 'vmc/gorkie prompt',
      status: 'FAIL',
      note: String(error),
    });
  });
}

const width = Math.max(...results.map((result) => result.step.length));
console.log('\n[smoke] summary');
for (const { step, status, note } of results) {
  console.log(`  ${status}  ${step.padEnd(width)}  ${note}`);
}
if (results.some((result) => result.status === 'FAIL')) {
  process.exit(1);
}
