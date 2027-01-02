// Overwrites real values on purpose: a test must never reach a live service.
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
  SLACK_APP_TOKEN: 'test',
  SLACK_BOT_TOKEN: 'test',
  SLACK_USER_TOKEN: 'test',
});
