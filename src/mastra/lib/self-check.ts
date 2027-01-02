import { sql } from 'drizzle-orm';
import { Template } from 'e2b';
import { env } from '@/env';
import { slack } from '../chat/client';
import { sandbox } from '../config';
import { db } from '../db/client';
import { daytona } from '../workspace/daytona/client';
import { logger } from './logger';

const checks = [
  {
    name: 'slack',
    required: true,
    run: () => slack.webClient.auth.test(),
  },
  {
    name: 'postgres',
    required: true,
    run: () => db.execute(sql`select 1`),
  },
  {
    name: 'langfuse',
    required: false,
    run: async () => {
      const response = await fetch(env.LANGFUSE_BASE_URL, {
        method: 'HEAD',
        signal: AbortSignal.timeout(5000),
      });
      if (response.status >= 500) {
        throw new Error(`HTTP ${response.status}`);
      }
    },
  },
  {
    name: env.SANDBOX_PROVIDER,
    required: false,
    run: async () => {
      if (env.SANDBOX_PROVIDER === 'daytona') {
        const { status } = await daytona().images.get(sandbox.daytona.image);
        if (status !== 'ready') {
          throw new Error(`image ${sandbox.daytona.image} is ${status}`);
        }
        return;
      }
      // The alias lookup takes the template name without its build tag.
      const [name = sandbox.template] = sandbox.template.split(':');
      const exists = await Template.exists(name, {
        apiKey: env.E2B_API_KEY,
        requestTimeoutMs: 5000,
      });
      if (!exists) {
        throw new Error(`template ${sandbox.template} not found`);
      }
    },
  },
];

export async function selfCheck(): Promise<void> {
  const results = await Promise.allSettled(checks.map(({ run }) => run()));
  const failed = checks.filter((check, index) => {
    const result = results[index];
    if (result?.status === 'fulfilled') {
      logger.info(`[self-check] ${check.name}: pass`);
      return false;
    }
    logger.error(`[self-check] ${check.name}: fail`, { err: result?.reason });
    return check.required;
  });
  if (failed.length > 0) {
    throw new Error(
      `Startup check failed: ${failed.map(({ name }) => name).join(', ')}`
    );
  }
}
