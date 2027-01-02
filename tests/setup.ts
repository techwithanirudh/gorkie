import { SlackAdapter } from '@chat-adapter/slack';
import { WebClient } from '@slack/web-api';

// Overwrites a real .env, so a test can never reach Slack or the database as
// gorkie.
Object.assign(process.env, {
  AI_GATEWAY_API_KEY: 'test',
  CREDENTIALS_KEY: Buffer.alloc(32).toString('base64'),
  DAYTONA_API_KEY: 'test',
  DATABASE_URL: 'postgres://test:test@127.0.0.1:1/test',
  EXA_API_KEY: 'test',
  GITHUB_APP_CLIENT_ID: 'test',
  GITHUB_APP_CLIENT_SECRET: 'test',
  GITHUB_APP_SLUG: 'test',
  HACKCLUB_API_KEY: 'test',
  LANGFUSE_PUBLIC_KEY: 'test',
  LANGFUSE_SECRET_KEY: 'test',
  NODE_ENV: 'test',
  SLACK_APP_TOKEN: 'xapp-test',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_USER_TOKEN: 'xoxp-test',
});

type Answer = (args: Record<string, unknown>) => object;

// Every Slack call a test makes is answered from here, and one nobody expected
// fails instead of leaving the machine.
export const slackApi = new Map<string, Answer>();

export const slackCalls: { args: Record<string, unknown>; method: string }[] =
  [];

function answer(method: string, args: Record<string, unknown> = {}) {
  slackCalls.push({ args, method });
  const respond = slackApi.get(method);
  return respond
    ? Promise.resolve({ ok: true, ...respond(args) })
    : Promise.reject(new Error(`Unexpected Slack call: ${method}`));
}

// The adapter bundles its own copy of the client.
const adapterClient = new SlackAdapter({
  appToken: 'xapp-test',
  botToken: 'xoxb-test',
  mode: 'socket',
}).webClient;
for (const prototype of [
  WebClient.prototype,
  Object.getPrototypeOf(adapterClient),
]) {
  Reflect.set(prototype, 'apiCall', answer);
}
