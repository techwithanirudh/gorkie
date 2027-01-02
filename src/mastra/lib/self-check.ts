import { sql } from 'drizzle-orm';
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
    name: 'daytona',
    required: false,
    run: async () => {
      const { status } = await daytona().images.get(sandbox.daytona.image);
      if (status !== 'ready') {
        throw new Error(`image ${sandbox.daytona.image} is ${status}`);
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
