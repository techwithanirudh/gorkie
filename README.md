<div align="center">
  <img alt="gorkie banner" src="./.github/banner.png" />
  <h1>gorkie</h1>
  <p>An AI assistant for Slack, built on Mastra.</p>
</div>

## Introduction

gorkie answers mentions, DMs, and subscribed threads, and runs code in a
sandbox to get those answers. It also runs recurring scheduled tasks on its
own.

The bot is a long-lived Bun process. [Mastra][mastra]'s built-in
[channels][channels] feature handles Slack events, wiring the [Vercel Chat
SDK][chat-sdk] Slack adapter in Socket Mode while the agent runs on Mastra's
native runtime. Each Slack thread gets its own [E2B][e2b] sandbox, so gorkie
runs commands and inspects files without touching the host machine.

## Features

- Slack-native replies for mentions, DMs, and subscribed thread follow-ups,
  streamed as they generate, with a typing indicator.
- Moderator bans: `/gorkie ban @user [90m|12h|7d|2w|perm] [reason]` (or `!ban` in a thread), `unban` and `bans`; `/gorkie help` or `!help` lists every command,
  limited to `MODERATORS`, logged as cards with an Unban button in the logs
  channel (`LOGS_CHANNEL`). A banned person is turned away everywhere,
  including tool approval buttons, App Home, and their scheduled tasks.
- Optional opt-in allowlist (`OPT_IN_CHANNEL`): gate access to members of one
  channel, with an in-Slack opt-in card for everyone else.
- Per-thread [E2B][e2b] sandbox sessions: isolated cloud VMs, never the host.
  Full filesystem access (`read_file`/`write_file`/`edit_file`/`list_files`/
  `delete_file`/`file_stat`) plus shell command execution
  (`execute_command`) with background process support (`get_process_output`,
  `kill_process`).
- Delegated helper agents for research (Slack and web lookups) and codebase
  exploration (read-only workspace inspection), so multi-step digging stays
  out of the main conversation.
- Web search and page fetching via [Exa][exa], plus a Slack "code mode" tool
  for query-driven or exhaustive conversation analysis.
- Slack-native tools: read/summarize conversation history, list threads and
  channels, inspect channels and users, post to another thread/channel/DM,
  upload and download files, react, leave a thread. It reads only the current
  conversation and public channels, and DMs only the person who asked.
- Slack Canvas tools: create, list, read, edit, and look up sections.
- Recurring scheduled tasks (cron-based, create/list/pause/resume/delete).
  Each run posts back into the conversation where it was scheduled.
- AI image generation, uploaded back into the Slack thread as a file.
- Most tools load on demand through tool search, so the base tool list and the
  prompt stay small.
- [Observational Memory][om] compresses a long conversation into an
  observation log instead of carrying the full raw history.
- Mastra Observability tracing to [Langfuse][langfuse], with each Slack thread
  as one session and the footer thumbs recorded as scores.

See [TODO.md](./TODO.md) for open work and known issues, and
[MAINTAINING.md](./MAINTAINING.md) for how to run, debug, deploy and upgrade
the bot.

## Tech stack

- [Bun][bun] and TypeScript
- [Mastra][mastra], agent runtime + [channels][channels]
- [Vercel Chat SDK][chat-sdk] with `@chat-adapter/slack` (via Mastra channels)
- Model routing through the [Vercel AI Gateway][ai-gateway] `vmc/gorkie` config,
  falling back to the [Hack Club][hackclub] proxy when the gateway fails
- [E2B][e2b] sandbox sessions
- [Exa][exa] for web search and page fetching
- [PostgreSQL][postgres] via `@mastra/pg`
- Mastra Observability, exported to [Langfuse][langfuse] (plus a local
  [DuckDB][duckdb] file in development)

## Getting started

Create a new [Slack app](https://api.slack.com/apps) from a manifest using
[`slack-manifest.json`](./slack-manifest.json), which turns on Socket Mode,
the App Home, scopes, and event subscriptions. You also need [Bun][bun], a
[PostgreSQL][postgres] database, an [E2B][e2b] API key, an [Exa][exa] API key,
and model keys for both [Vercel AI Gateway][ai-gateway] and [Hack Club][hackclub].

```bash
# Clone this repository
git clone https://github.com/techwithanirudh/gorkie.git
cd gorkie

# Install dependencies
bun install

# Copy and fill in the environment
cp .env.example .env

# Build the configured E2B sandbox image
bun run build:template

# Run the bot locally (also serves Mastra Studio at http://localhost:4111)
bun run dev
```

Local development uses Slack Socket Mode, so the bot needs no public HTTP
tunnel to receive Slack events. It logs `[agent] online` once connected, after
one `[self-check]` line each for Slack, Postgres, Langfuse and E2B.

Do not run two local instances against the same Slack app token. Their Socket
Mode connections race, and the resulting behavior is hard to diagnose.

For a production-style run: `bun run build`, then start
`.mastra/output/index.mjs` with Bun (`cd .mastra/output && bun index.mjs`, with
the environment exported, since `.env` is read from the working directory).
`bun run start` runs `mastra start`, whose CLI starts the server with Node
unless Bun overrides the shebang. See [MAINTAINING.md](./MAINTAINING.md#11-deploy-and-roll-back).

### Local Postgres database

The default `DATABASE_URL` in [`.env.example`](./.env.example) points at a
local database named `gorkie`. Mastra creates its own tables on first run, and
gorkie applies the migrations in [`drizzle/`](./drizzle) for its own tables at
every start.

## Environment

| Variable | Required | Description |
|---|---|---|
| `SLACK_BOT_TOKEN` | yes | Bot User OAuth token (`xoxb-…`) |
| `SLACK_APP_TOKEN` | yes | App-level token with `connections:write` (`xapp-…`) |
| `SLACK_USER_TOKEN` | yes | Slack user token, not the bot token, used for public-channel search. Mint it with `search:read.public` only; gorkie verifies the granted scopes on first use and refuses the token if it also carries `search:read.im`, `search:read.mpim`, or `search:read.private`. See [docs/slack-search.md](docs/slack-search.md) |
| `OPT_IN_CHANNEL` | no | Slack channel id gating access to members only (opt-in allowlist); unset means everyone is allowed |
| `LOGS_CHANNEL` | no | Slack channel id where ban and unban cards are posted (invite the bot); unset means no card is posted |
| `MODERATORS` | no | Comma-separated Slack user ids allowed to `/gorkie ban` and `/gorkie unban`. Empty means nobody can ban |
| `AI_GATEWAY_API_KEY` | yes | Vercel AI Gateway key, used for the `vmc/gorkie` model config |
| `HACKCLUB_API_KEY` | yes | Hack Club AI proxy key, the fallback and the image model |
| `DATABASE_URL` | yes | Postgres connection string |
| `LANGFUSE_PUBLIC_KEY` | yes | Langfuse public key. Tracing is the only production exporter, so the agent refuses to start without it |
| `LANGFUSE_SECRET_KEY` | yes | Langfuse secret key |
| `LANGFUSE_BASE_URL` | no | Self-hosted Langfuse only; defaults to `https://cloud.langfuse.com` |
| `E2B_API_KEY` | yes | E2B sandbox key (`e2b_…`) |
| `CREDENTIALS_KEY` | yes | Encrypts connected GitHub and MCP tokens at rest (`openssl rand -base64 32`) |
| `GITHUB_APP_SLUG` | yes | The app's URL slug, used to link people to the install page |
| `GITHUB_APP_CLIENT_ID` | yes | GitHub App client id, for the App Home sign-in (see [docs/github-app.md](./docs/github-app.md)) |
| `GITHUB_APP_CLIENT_SECRET` | yes | GitHub App client secret, used to refresh expiring user tokens |
| `EXA_API_KEY` | yes | Exa key, powers `search_web`/`fetch_url` |
| `AGENTMAIL_API_KEY` | no | Enables the host-side `agentmail_*` tools for `gorkie@agentmail.to`. The key never reaches the sandbox |

See [`.env.example`](./.env.example) for the full annotated list.

## Project structure

```text
src/
  env.ts                Zod-validated environment (the only reader of process.env)
  mastra/
    index.ts            Mastra instance: storage, observability, scheduler, startup
    config.ts           Limits, timeouts and sizes for every subsystem
    providers.ts        Model ladders (agents, relevance gate, memory, images)
    schedule-hooks.ts   Checks run before each scheduled fire
    agents/             Orchestrator, research and explore helpers, summarizer
    chat/               Slack adapter, handlers, commands, activity card, App Home, moderation
    db/                 Postgres store, drizzle schema and queries for gorkie's own tables
    lib/                Shared helpers: limits, GitHub access, crypto, logger, self-check
    mcp/                Global and per-user MCP clients
    observability/      Langfuse feedback exporter, Slack identity on spans, model error spans
    processors/         Input and output processors (progress, sandbox, token usage, footer)
    prompts/            System prompt sections
    tools/              Tool registry: Slack, canvas, GitHub, schedules, web, code mode
    types/              Shared types and Zod schemas
    workspace/          E2B sandbox workspace (per-thread, isolated), jobs, template build
drizzle/                Migrations for gorkie's tables, applied at startup
patches/                Local patch to @mastra/core (see MAINTAINING.md)
scripts/                postbuild, check-deps and smoke scripts
workspace/skills/       Skills the agent can load
```

Constructing the Mastra instance registers the agent, which opens the Slack
Socket Mode connection.

## Development

```bash
bun run dev             # Mastra Studio and the Slack bot
bun run build           # Production build
bun run start           # Run the production build
bun run build:template  # Build the configured E2B image
bun run typecheck
bun run check           # Biome/ultracite
bun run check:spelling
bun run check-deps      # Patch markers and upstream strings gorkie relies on
bun run smoke           # Typecheck, lint, check-deps, drizzle check, build
```

## License

[AGPL-3.0](./LICENSE)

[mastra]: https://mastra.ai
[channels]: https://mastra.ai/docs/channels/overview
[chat-sdk]: https://github.com/vercel/chat-sdk
[e2b]: https://e2b.dev
[exa]: https://exa.ai
[hackclub]: https://ai.hackclub.com
[ai-gateway]: https://vercel.com/docs/ai-gateway
[postgres]: https://www.postgresql.org
[duckdb]: https://duckdb.org
[langfuse]: https://langfuse.com
[bun]: https://bun.sh
[om]: https://mastra.ai/docs/memory/observational-memory
