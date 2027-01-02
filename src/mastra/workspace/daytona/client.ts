import { Daytona, type DaytonaV2Client } from '@daytona/sdk';
import { env } from '@/env';

let client: DaytonaV2Client | undefined;

export function daytona(): DaytonaV2Client {
  if (!env.DAYTONA_API_KEY) {
    throw new Error('DAYTONA_API_KEY is not set.');
  }
  client ??= new Daytona({ apiKey: env.DAYTONA_API_KEY }).v2;
  return client;
}
