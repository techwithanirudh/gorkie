import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { PostgresStore } from '@mastra/pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { env } from '@/env';
import { database as config } from '../config';
import { excludeImageData } from './messages';
import { packWorkflowSnapshots } from './snapshots';

// Node gives each resolved address 250 ms before trying the next, and Neon's
// us-east-2 addresses can take over 300 ms to accept from here, so every IPv4
// attempt is cut off and the connection fails with ETIMEDOUT.
setDefaultAutoSelectFamilyAttemptTimeout(config.connectAttemptTimeoutMs);

export const postgresStore = new PostgresStore({
  id: 'main-storage',
  connectionString: env.DATABASE_URL,
});

const { memory, workflows } = postgresStore.stores;
if (!(memory && workflows)) {
  throw new Error('Postgres memory and workflow storage are required.');
}
const saveMessages = memory.saveMessages.bind(memory);
memory.saveMessages = (args) =>
  saveMessages({ ...args, messages: excludeImageData(args) });
packWorkflowSnapshots(workflows);

export const db = drizzle({ client: postgresStore.pool });
