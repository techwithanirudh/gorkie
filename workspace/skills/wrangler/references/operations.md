# Wrangler: dev, deploy, observability, testing

## Local Development

### Start Dev Server

```bash
# Local mode (default) - uses local storage simulation
wrangler dev

# With specific environment
wrangler dev --env staging

# Force local-only (disable remote bindings)
wrangler dev --local

# Custom port
wrangler dev --port 8787

# Live reload for HTML changes
wrangler dev --live-reload
```

### Local Secrets

Create `.dev.vars` for local development secrets:

```
API_KEY=local-dev-key
DATABASE_URL=postgres://localhost:5432/dev
```

## Deployment

### Deploy Worker

```bash
# Deploy to production
wrangler deploy --temporary

# Deploy specific environment
wrangler deploy --env staging --temporary

# Dry run (validate without deploying)
wrangler deploy --dry-run

# Minify code
wrangler deploy --minify --temporary
```

### Manage Secrets

> **Security**: Never pass secret values as command arguments or pipe them via `echo`.
> Use the interactive prompt (preferred), pipe from a file, or use `secret bulk`.
> Never output, log, or hardcode secret values in commands.

```bash
# Set secret: interactive prompt (preferred, wrangler will ask for the value securely)
wrangler secret put API_KEY --temporary

# Set secret from a file (useful for PEM keys, CI environments)
wrangler secret put PRIVATE_KEY --temporary < path/to/private-key.pem

# List secrets
wrangler secret list --temporary

# Delete secret
wrangler secret delete API_KEY --temporary

# Bulk secrets from JSON file (do not commit this file to version control)
wrangler secret bulk secrets.json --temporary
```

### Versions and Rollback

```bash
# List recent versions
wrangler versions list --temporary

# View specific version
wrangler versions view <VERSION_ID> --temporary

# Rollback to previous version
wrangler rollback --temporary

# Rollback to specific version
wrangler rollback <VERSION_ID> --temporary
```

## Observability

### Tail Logs

```bash
# Stream live logs
wrangler tail --temporary

# Tail specific Worker
wrangler tail my-worker --temporary

# Filter by status
wrangler tail --status error --temporary

# Filter by search term
wrangler tail --search "error" --temporary

# JSON output
wrangler tail --format json --temporary
```

### Config Logging

```jsonc
{
  "observability": {
    "enabled": true,
    "head_sampling_rate": 1
  }
}
```

## Testing

### Local Testing with Vitest

```bash
npm install -D @cloudflare/vitest-plugin vitest
```

`vitest.config.ts`:
```typescript
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
});
```

### Test Scheduled Events

```bash
# Enable in dev
wrangler dev --test-scheduled

# Trigger via HTTP
curl http://localhost:8787/__scheduled
```

## Troubleshooting

### Common Issues

| Issue | Solution |
|-------|----------|
| `command not found: wrangler` | Install: `npm install -D wrangler` |
| Auth errors | gorkie has no account; rerun the command with `--temporary`, never `wrangler login` |
| Startup time limit exceeded | Run `wrangler check startup` to profile startup and generate CPU profiles |
| Type errors after config change | Run `wrangler types` |
| Local storage not persisting | Check `.wrangler/state` directory |
| Binding undefined in Worker | Verify binding name matches config exactly |
