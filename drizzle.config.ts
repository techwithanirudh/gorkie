import { defineConfig } from 'drizzle-kit';
import { getTableName } from 'drizzle-orm';
import * as schema from './src/mastra/db/schema';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/mastra/db/schema.ts',
  out: './drizzle',
  // Scope drizzle-kit to gorkie's own tables. The same database holds Mastra's
  // tables (memory, channel state, schedules, background tasks), which drizzle
  // does not manage; without this, `db:push` would treat them as drift and
  // try to drop them.
  tablesFilter: Object.values(schema).map(getTableName),
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
});
