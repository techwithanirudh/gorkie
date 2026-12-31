# Maintaining gorkie

This is the operator's manual: how the bot works inside, where its state
lives, how to find out why something went wrong, and how to deploy, roll back,
rotate keys and upgrade. [README.md](./README.md) covers first-time setup.
[CODING_STANDARDS.md](./CODING_STANDARDS.md) covers how code is written.

Paths below are relative to `src/mastra/` unless they start with `src/`,
`scripts/`, `patches/`, `docs/` or another top-level folder.

Sections marked **FILL IN** hold facts the code cannot tell you. Replace each
one with the real answer.

## Contents

1. [How a Slack message becomes a turn](#1-how-a-slack-message-becomes-a-turn)
2. [Where state lives](#2-where-state-lives)
3. [How a turn ends](#3-how-a-turn-ends)
4. [The activity card](#4-the-activity-card)
5. [How limits are charged](#5-how-limits-are-charged)
6. [Models and failover](#6-models-and-failover)
7. [Reading logs and Langfuse traces](#7-reading-logs-and-langfuse-traces)
8. [The sandbox](#8-the-sandbox)
9. [GitHub](#9-github)
10. [Rotating a key](#10-rotating-a-key)
11. [Deploy and roll back](#11-deploy-and-roll-back)
12. [Upgrading Mastra, Chat SDK and AI SDK](#12-upgrading-mastra-chat-sdk-and-ai-sdk)
13. [Slack quirks encoded in code](#13-slack-quirks-encoded-in-code)
14. [Schedules and waits](#14-schedules-and-waits)
15. [Moderation and opt-in](#15-moderation-and-opt-in)
16. [Tools](#16-tools)
17. [App Home](#17-app-home)
18. [MCP servers](#18-mcp-servers)
19. [Changing a prompt safely](#19-changing-a-prompt-safely)
- [Reliance on Mastra and Chat SDK internals](#reliance-on-mastra-and-chat-sdk-internals)
- [Slack checklist](#slack-checklist)
- [Upgrade checklist](#upgrade-checklist)

## Quick reference

```bash
bun run typecheck
bun run check              # Biome/ultracite
bun run check:spelling
bun run test               # unit tests; scripts/test-env.ts answers every Slack call
bun run check-deps         # patch markers and upstream strings gorkie depends on
bun run smoke              # typecheck, Biome, check-deps, drizzle check, build
bun scripts/smoke.ts --no-build --api --url=http://localhost:4111   # also probe a running server
bun scripts/smoke.ts --model   # also send one prompt to vmc/gorkie through the gateway
bun run db:generate        # new drizzle migration after editing db/schema.ts
bun run build:template     # rebuild the E2B image named in config.ts sandbox.template
```

Never start a second instance of the bot against the same Slack app. Two
Socket Mode connections race for events and the result is hard to diagnose.
`scripts/smoke.ts` never starts a server; `--api` only probes one that is
already running.

A healthy start logs, in order: four `[self-check] <name>: pass` lines
(`slack`, `postgres`, `langfuse`, `e2b`), `[allowlist] opt-in cache built`
when `OPT_IN_CHANNEL` is set, then `[agent] online`. A failure logs
`[agent] initialization failed` and the process exits with status 1.

## 1. How a Slack message becomes a turn

**What to know.** One Mastra agent (`orchestrator`) serves Slack through
Mastra's built-in `channels`. Channels owns the Socket Mode connection, the
per-thread lock, message batching and the reply stream. gorkie controls it
through the handlers in `chat/handlers.ts`.

The path of one message:

1. **Socket Mode event.** `chat/client.ts` builds `SlackAgentAdapter`
   (`chat/adapter.ts`), a subclass of the Chat SDK `SlackAdapter`.
   `handleMessageEvent` drops a message before Chat SDK sees it when its raw
   text starts with `##`, `;;` or `aside ##`, in a DM or with a mention too.
   Unless it mentions the bot, it also drops one that starts with `<>`, and,
   outside a DM, a side comment (`--` or an em dash first) or a user group ping.
   Then the channel's agent rules apply (see [Agent rules](#agent-rules)): it
   waits for them only for a mention or a thread reply.
   `chat/socket.ts` bounds reconnecting: 10 s for each request for a socket
   address, at most 10 s between tries, 15 s for the handshake (`config.ts`
   `slackSocket`). `[slack] socket reconnected` logs how long it was offline.
   Slack resends events that were not acknowledged, the last time after an
   hour, so a long outage means late replies.
2. **Batching.** Channels groups messages that arrive in one thread within
   500 ms (`config.ts` `agent.batchWindowMs`, strategy `burst`). The handler
   gets the newest message plus the earlier ones as `skipped`.
3. **Handler.** One of `onMention`, `onSubscribedMessage`, `onDirectMessage`,
   `onSlashCommand` (`chat/commands/slash.ts`) or `onAction`. Each message
   handler first calls `restoreLiveStatus`, because any new message clears
   Slack's assistant status.
   - `onMention` ignores bots and batches with no mention in them. When the
     thread root is in the batch, it sets `respondOnThreadMessages: true`.
   - `onSubscribedMessage` ignores bots and messages older than
     `dropMessagesBefore` (set by `!stop`). It continues only if the thread is
     followed (`respondOnThreadMessages`, or the root mentions the bot) or the
     batch mentions the bot. An unmentioned message also has to pass the
     relevance gate.
   - `onDirectMessage` ignores bots and admits everything else.
4. **Admission** (`admitTurn` in `chat/handlers.ts`), in this order:
   ban check, opt-in check, `afterAdmit`, commands (`!stop`, `!limits` and the
   rest, from `chat/commands/index.ts`; earlier batched messages first), the
   token limit, then the relevance gate when one applies. Any of these can
   consume the message without a turn.
5. **Relevance gate** (`chat/gate.ts`). Only for unmentioned messages in a
   followed thread. It says no at once if the message opens with a mention of
   someone else. A mention further in says little about who it is for, so for
   everything else it asks a model `yes` or `no` (`providers.ts` `gate`, tried in
   order). If every model fails it stays quiet and logs
   `[chat] every relevance model failed, staying quiet`.
6. **Detached turn.** `admitTurn` does not await `runTurn`. Channels holds the
   thread lock until the handler returns, so awaiting would queue `!stop`
   behind the run it should stop.
   **One person per turn** (`chat/turn-line.ts`). A turn acts with its
   person's permissions and connections, so only their own messages join it
   while it runs. Anyone else's waits in line, in order, and then gets a turn
   of its own. `tellWaiting` tells them privately. The line is what keeps the
   wait orderly; `agents/thread-agent.ts` is what makes it safe, because it
   also covers schedules, waits and subagent results: it lets Mastra deliver
   into an active run only when the sender is the person that run is for
   (`chat/state.ts` `runChannels`), and holds everything else until the thread
   is free. It holds them itself (`heldSignals`), because `!stop` empties
   Mastra's own queue for everyone, and that queue stays stuck when a run
   parked on an approval card expires (30 minutes, then the next run in any
   thread drops it).
7. **History backfill** (`chat/history.ts` `withHistory`, not in DMs). It
   prepends the thread messages the bot has not seen yet: everything newer
   than `lastSeenMessage` (or the message an in-flight turn already has), at
   most 60 scanned and 30 included. It leaves out anything newer than the
   message being answered, shows a message still waiting in line only as a
   note that it gets its own turn, and labels the message to answer.
   `prompts/context.ts` says whose turn it is. Channels' own backfill is off
   (`threadContext: { maxMessages: 0 }` in `agents/orchestrator.ts`).
8. **Agent run.** `defaultHandler` (Mastra) runs the orchestrator. Input
   processors, in order: `autoBackground`, `first-status` (forces a tool
   call on step 0, any tool but `skip`), `wrapUp` (item 3),
   `lowQuota`, `mcpStatus`, `ToolSearchProcessor`, `yswsVerify`,
   `TokenLimiterProcessor`, `ProviderHistoryCompat`. Output processors, in
   order: `delegatedTools`, `progress`, `sandbox`, `tokenUsage`, `turnFooter`.
9. **Reply.** See [the activity card](#4-the-activity-card).
10. **Cursor.** In `runTurn`'s `finally`, a turn that answered moves
    `lastSeenMessage` to the newest message it handled. A failed or stopped
    turn leaves it, so the next turn sees the same backfill.

**Files.** `chat/client.ts`, `chat/adapter.ts`, `chat/handlers.ts`,
`chat/history.ts`, `chat/gate.ts`, `chat/message.ts`, `chat/commands/`,
`agents/orchestrator.ts`.

**Logs.** `[chat] turn started` (with author, text and attachments),
`[chat] relevance check` (with `respond`), `[chat] message refused for a ban`,
`[chat] message limit reached`, `[chat] mention from someone not opted in`,
`[chat] turn failed`.

## 2. Where state lives

**Postgres, managed by Mastra.** `@mastra/pg` creates and alters these tables
itself on start. drizzle does not touch them (`drizzle.config.ts`
`tablesFilter`).

| Table | Holds |
|---|---|
| `mastra_threads` | One row per memory thread. `metadata->>'channel_externalThreadId'` is the Slack thread id; `channel_subscribed` marks a subscribed thread |
| `mastra_messages` | Conversation messages, by `thread_id`. Image bytes are stripped before save (`db/client.ts`, `db/messages.ts`) |
| `mastra_observational_memory` | Observational Memory records (thread scope) |
| `mastra_thread_state` | gorkie's per-thread state, `type = 'gorkie:chat'` (`chat/state.ts`, shape in `types/thread.ts`) |
| `mastra_schedules`, `mastra_schedule_triggers` | Scheduled tasks and waits |
| `mastra_background_tasks` | Background `research` and `explore` runs |
| `mastra_workflow_snapshot` and others | Mastra internals |

**Postgres, managed by gorkie** (`db/schema.ts`, migrations in `drizzle/`):

| Table | Key | Holds |
|---|---|---|
| `github_credentials` | `user_id` | Encrypted GitHub user token and refresh token |
| `mcp_servers` | `user_id`, `name` | Per-user MCP servers, encrypted bearer token |
| `user_settings` | `user_id` | Custom instructions, GitHub permission and thread setting |
| `usage` | `user_id`, `kind` | Usage counters per limit window |
| `moderation_events` | `id` | Append-only bans and unbans |

User ids in these tables are raw Slack ids (`U...`). Thread ids are Chat SDK
ids: `slack:<channel>:<thread ts>`.

Useful queries:

```sql
-- gorkie's state for one thread
select value, "updatedAt" from mastra_thread_state
where type = 'gorkie:chat' and "threadId" = 'slack:C0123:1700000000.000100';

-- the memory thread behind a Slack thread
select id, "resourceId", title, metadata from mastra_threads
where metadata->>'channel_externalThreadId' = 'slack:C0123:1700000000.000100';

-- last messages in it
select role, type, left(content, 200), "createdAt" from mastra_messages
where thread_id = '<id from above>' order by "createdAt" desc limit 20;

-- background subagent runs still open
select id, tool_name, status, thread_id from mastra_background_tasks
where status in ('pending', 'running', 'suspended');
```

`mastra_thread_state.value` holds `lastSeenMessage`, `respondOnThreadMessages`,
`dropMessagesBefore` (ms epoch of the last `!stop`) and `approvalRequesters`
(tool call id to Slack user, newest 20). To reset a thread to "never seen",
stop the bot, delete the row and start it again: a running bot keeps the state
in memory and writes the row back.

**Chat SDK state.** Channels' `MastraStateAdapter` persists only thread
subscriptions. Its cache, locks and dedup keys are in memory. gorkie keeps
moderation report dedup keys (24 hours) and the user profile cache
(`chat/names.ts`, key `slack:user-profile:v4:<id>`, 24 hours) there, so both are
forgotten on restart.

**In-process memory, lost on restart:**

| Where | What | Effect of a restart |
|---|---|---|
| `chat/turn-line.ts` `turns`, `lines` | Who each thread's turn is for, and the messages waiting for theirs | A clean shutdown tells the people waiting to send it again; a crash loses the messages |
| `chat/turn-line.ts` `heldSignals` | Schedule fires and subagent results waiting for the thread | A clean shutdown says so in the thread; a crash loses them |
| `chat/state.ts` `runChannels` | Who each run acts for | None once the runs are gone |
| `chat/report-task.ts` `finished` | Subagent results held until the run's last one ends | The results are not reported |
| `chat/state.ts` `answeredTurns`, `inFlightMessages` | Whether a turn answered, its newest message | The killed turn does not move the cursor |
| `chat/state.ts` `cache` | A copy of `mastra_thread_state` rows | Read again from Postgres |
| `chat/status/index.ts` `liveStatus`, `runContexts` | Current status line, run context for `!stop` | Status is not restored |
| `chat/activity.ts` `openAnswers`, `endedAnswers` | Footer handshake | A footer may be posted as its own message |
| `workspace/jobs.ts` `jobs` | Background sandbox commands | Re-attached from the VM's process list by `restoreJobs`; output from before the restart is gone, descriptions become `Running <command>` |
| `lib/allowed-users.ts` `allowedUsers` | The opt-in allowlist | Rebuilt from the channel on start |
| `mcp/user-servers/client.ts` `clients` | Per-user MCP connections | Reconnected on next use |
| `mcp/user-servers/approval.ts` `unlabelledServers` | Servers whose tools carry no read or destructive labels | The Configure modal's warning is missing until that person's next turn |
| `tools/code-mode/slack.ts` `instances` | Built code-mode tools | Rebuilt on next use |
| `tools/github/git.ts` `windows`, `lib/github/token.ts` `refreshes` | Credential windows, token refreshes | None, they are per call |
| `chat/app-home/github/connect.ts` `polling` | Device-flow sign-ins in progress | The person has to start the GitHub sign-in again |

**E2B.** One sandbox per Slack thread. `workspace/sandbox.ts` gives it the
id `gorkie-` plus the first 32 hex characters of the SHA-256 of the thread id.
That is a Mastra logical id, stored on the sandbox as metadata
`mastra-sandbox-id`. It is not the E2B sandbox id, so E2B's CLI and API do not
accept it. E2B assigns the real id. The sandbox also carries metadata
`thread-id`, the Slack thread id as is, and that is the way to find it. With
`E2B_API_KEY` in the environment, from the repo root:

```bash
bun -e "import { Sandbox } from 'e2b';
const items = await Sandbox.list({ query: { metadata: { 'thread-id': 'slack:C0123:1700000000.000100' } } }).nextItems();
console.log(items.map((s) => [s.sandboxId, s.state, s.startedAt]));"
```

Use the `sandboxId` it prints with `Sandbox.kill(id)` or the E2B dashboard.
More than one row for a thread means a resume failed (item 8).

## 3. How a turn ends

**What to know.** Mastra skips output processors (`sandbox`, `tokenUsage`,
`turnFooter`) on most aborts and on thrown errors. That is why charging,
sandbox pausing and plan closing are repeated in `onAbort`, `onError` and
`stopThread`. A stop that lands while an input processor runs sends the plan
no abort chunk and skips both `onAbort` and `processOutputResult`; `stopThread`
closes the plan itself through `runContexts` for that case.

| Ending | What the user sees | What runs |
|---|---|---|
| Answer | Plan, answer, footer `done in ...` with thumbs | All output processors. `turnFooter` marks the turn answered, attaches the footer, clears the status. The handler moves `lastSeenMessage` |
| `skip`, `react` | Nothing new, a reaction, or files already uploaded with a comment | `stopWhen: [toolCall('skip'), toolCall('wait')]` ends the run. `turnFooter` counts it as answered with no footer |
| `wait` | Plan with outcome Waiting | A one-shot schedule is created (item 14). Counted as answered |
| Approval | Approval card, plan outcome Asked for approval | The run suspends. `progress` records the requester in `approvalRequesters`. `onAction` refuses anyone else, then Mastra resumes the run (`autoResumeSuspendedTools`). Until then Mastra holds the requester's new messages for that run, everyone else's wait in line, and `heldForApproval` in `chat/handlers.ts` tells their senders. A message never answers the card |
| Model or tool error | `*Oops, something went wrong.*` with the message, or the out-of-credit text | Channels posts `formatError` (`agents/orchestrator.ts`). `onError` pauses the sandbox. Plan outcome Failed |
| Run timeout | `*I stopped after <45 minutes>*, the longest one turn can run...` | `modelSettings.timeout.totalMs` (`config.ts` `agent.turnTimeoutMs`) ends the run with a `MastraTimeoutError`. No fallback is tried. Finished steps are saved. Nothing the model was about to write is posted, which is why the wrap-up warning below exists |
| `!stop` | `_stopped the current turn, ..._` | `chat/commands/stop.ts`: sets `dropMessagesBefore`, drops the messages waiting in line and tells their senders, cancels background tasks, `abortThreadStream` with `clearPendingSignals`, kills sandbox jobs, closes the plan. `onAbort` charges tokens, waits for those kills, then pauses the sandbox |
| Slack stop button | Plan closes | `onAgentSessionStopped`: same as `!stop`, no confirmation message |
| Other abort | `_that turn stopped before I finished. ask again to pick it back up._` | `onAbort` posts this when the stop was not by a user |
| Ended with no reply | `Something went wrong and I stopped before answering. Mention me again to retry.` | `turnFooter` posts it and logs `[turn-footer] turn ended without a reply`. `runTurn` throwing posts the same text and logs `[chat] turn failed` |
| Shutdown | The abort notice above, for turns still running, and a private note to send it again for messages still waiting in line | `chat/turn-drain.ts` (see item 11) |
| Restart during a delegation | `_I restarted before the work I handed off here was finished, so its result is lost. ask again to pick it back up._` | `chat/lost-tasks.ts` (see item 11) |

**Files.** `processors/turn-footer.ts`, `agents/orchestrator.ts` (`onAbort`,
`onError`, `formatError`, `stopWhen`), `chat/commands/stop.ts`,
`chat/turn-drain.ts`, `lib/tools.ts`.

`lib/tools.ts` counts a `skip` or `wait` only if it was called in the current
step, because Observational Memory can move the previous turn's last message
into this turn's response messages.

**Wrap-up warning.** `processors/wrap-up.ts` times each run from its first
model step and appends a state signal as the run nears its cap. The
orchestrator gets one 5 minutes before `agent.turnTimeoutMs` telling it to
start no new work and write its answer, PR links included, and a second at 2
minutes telling it to stop calling tools (`config.ts` `wrapUp.orchestrator`,
prompts in `prompts/processors.ts`). The `research` and `explore` subagents
get the same pair keyed on `backgroundTasks.timeoutMs` (`wrapUp.subagent`, 3
and 2 minutes). The check runs only between steps, so a tool call already in
flight when the warning is due delays it. State signals stay in the thread's
history, so each signal's cache key includes the run's start time, and the
first step of the next run appends a note that the earlier warning no longer
applies.

**Subagents.** A delegation that ends wakes its thread with the result or the
error; Mastra does that. It reports one that hit its timeout or step limit as
completed, often with empty text, so `onDelegationComplete` in
`agents/orchestrator.ts` replaces that text with `cutOffPrompt`, which says it
was cut off.

## 4. The activity card

**What to know.** Each turn shows a Slack plan block (phases and their
actions), then the answer, then a footer. This is the part of gorkie that
depends on the local `@mastra/core` patch (item 12). The data path:

1. `processors/progress.ts` turns stream chunks into phases and writes them
   onto every chunk as `metadata.gorkieActivity`.
2. The patched `runStreamingDriver` in `@mastra/core` sees that metadata,
   switches into its transient activity mode, and emits `task_update`,
   `plan_update` and `activity_end` pieces.
3. The patched session hands that piece stream to `toolDisplay.activity`, a
   property attached with `Object.assign` in `chat/activity.ts`.
4. `showActivity` (`chat/activity.ts`) parses each piece with Zod
   (`types/progress.ts`) and drives plan edits, the answer stream
   (`chat/answer.ts`), background-job rows, subagent rows and the footer.

Phases come from `status_update` calls and tool labels (`chat/status/index.ts`
`toolLabel`). Outcomes: Completed, Waiting, Asked for approval, Failed,
Stopped, Skipped, Handed off (a background subagent took over).

The edit rate, plan size and answer length limits, and the Slack limits behind
them, are in `config.ts` `activity`.

Native Slack streaming is off (`nativeStreaming: false` in `chat/client.ts`)
because the adapter loses the whole reply when Slack expires a long stream's
placeholder.

The footer is added to the answer message with `chat.update`
(`SlackAgentAdapter.appendBlocks`). If that fails it is posted on its own
(`[activity] could not add the footer to the answer`). `openAnswers` and
`endedAnswers` exist because the answer and `turnFooter` can finish in either
order.

A fenced `spec` block in an answer becomes a card through `@json-render/chat`
(`chat/answer.ts`, which documents two library defects it works around).
Card follow-up buttons post as the person and start a new turn
(`sendFollowUp` in `chat/handlers.ts`).

**Files.** `processors/progress.ts`, `chat/activity.ts`, `chat/answer.ts`,
`chat/status/index.ts`, `chat/feedback.ts`, `chat/approval-card.ts`,
`processors/turn-footer.ts`, `types/progress.ts`.

## 5. How limits are charged

**What to know.** Three limits per person, in `config.ts` `limits`:

| Kind | Max per window | Charged |
|---|---|---|
| `tokens` | 3,000,000 | After the run |
| `web` | 300 lookups | Before each `search_web` or `fetch_url` call |
| `send` | 50 messages | Before each `post_message` send, refunded if the send fails |

A window is 5 hours (`limitWindowHours`) and starts at the first use. The
`usage` table has one row per person and kind; `addUsage`
(`db/queries/usage.ts`) resets `used` and `window_start` when the window has
expired.

Tokens are uncached input plus output, summed per step. They are charged in
two places, because Mastra skips output processors on abort:

1. `tokenUsage.processOutputResult` (`processors/token-usage.ts`) for a run
   that ended normally.
2. `chargeSteps` from `onAbort` (`agents/orchestrator.ts`, `agents/subagent.ts`)
   for an aborted run.

Observational Memory's observer and reflector calls are not charged to anyone.

Tokens are checked, not charged, before a turn (`refusedByLimit` in
`chat/handlers.ts`), before a follow-up button, and before a scheduled fire
(`schedule-hooks.ts`). Web and send are charged up front with a ceiling
(`limitRefusal` and `assertWithinLimit` in `lib/limits.ts`); a refusal comes
back to the model as a tool error. `processors/low-quota.ts` tells the model
once when a limit passes 80%, 90% and 100%.

People see their usage with `!limits` or `/gorkie limits`, and in App Home.

```sql
select kind, used, window_start, window_start + interval '5 hours' as resets
from usage where user_id = 'U0123ABC';

-- reset one person
delete from usage where user_id = 'U0123ABC';

-- heaviest token users in open windows
select user_id, used from usage
where kind = 'tokens' and window_start > now() - interval '5 hours'
order by used desc limit 10;
```

**Logs.** `[limits] could not count tokens`, `[limits] could not read usage`,
`[chat] message limit reached`.

## 6. Models and failover

**What to know.** `providers.ts` holds every model:

| Use | Ladder |
|---|---|
| Orchestrator, `research`, `explore` (`agentModel`) | `vercel/vmc/gorkie` through the Vercel AI Gateway, then `deepseek/deepseek-v4.1-flash` through the Hack Club proxy; 3 retries each |
| Relevance gate (`gate`) | Gateway `vmc/gorkie`, then Hack Club `google/gemini-3.5-flash-lite` |
| Observational Memory (`summarizer`) | `vercel/vmc/gorkie`, then Hack Club `google/gemini-3.5-flash-lite` |
| Images | Hack Club `google/gemini-3.1-flash-image` |

Rules that hold the ladder together:

- Every model must accept at least 1M input tokens. The three agents share
  one ladder, so a short-context model breaks whichever agent fails over onto
  it mid-thread. Check models.dev before adding one.
- `agent.maxTokens.output` (64,000) must stay under the smallest output cap in
  use. `TokenLimiterProcessor` trims input at 800,000 estimated tokens.

Retries (`lib/error-handling.ts`): `modelErrors` runs first and logs every
provider failure. Then `StreamErrorRetryProcessor` retries unknown errors
twice after 3 s, never retries "unknown model", "insufficient credits", a model
timeout (`agent.modelTimeout`) or any HTTP 400 (those fall through to the next
model), backs off on connection resets, and waits 3 s on upstream rate limits.

Stock Mastra advances to the next model only when the model call throws. An
error delivered inside the stream returns normally, so the patch's fallback
hunk (item 12) makes it advance with a fresh retry budget. Without that hunk,
gateway errors delivered in-stream never reach Hack Club.

A reply never waits for Observational Memory. `observation.blockAfter` and
`reflection.blockAfter` sit at the input limit, so summaries always run in the
background, and each summary model gets `agent.modelTimeout` before the next one
takes over. Mastra's defaults make the reply wait from 36,000 unobserved
tokens, and limit only silence, not the length of a call.

`formatError` turns "budget exceeded", "insufficient credits" or "quota" into
`*I can't answer right now.* My model provider is out of credit.`

**Files.** `providers.ts`, `lib/error-handling.ts`,
`observability/model-errors.ts`, `config.ts` `agent`.

**Logs.** `[model] provider call failed` with `statusCode`, `host`,
`retryCount`, `stepNumber`.

## 7. Reading logs and Langfuse traces

**Logs** are Pino JSON on stdout (`lib/logger/index.ts`, level `info`). Request
bodies, response bodies, Octokit requests, client secrets and refresh tokens
are redacted. Every gorkie line starts with a prefix naming the subsystem:

| Prefix | Source |
|---|---|
| `[agent]` | Startup result (`index.ts`) |
| `[self-check]` | Startup checks (`lib/self-check.ts`) |
| `[process]` | Unhandled rejections and exceptions (`index.ts`) |
| `[chat]` | Handlers, gate, thread state |
| `[commands]` | `!stop`, `!compact`, slash commands |
| `[activity]`, `[answer]`, `[card]`, `[names]` | Activity card and answer rendering |
| `[turn-footer]`, `[feedback]` | Footer and thumbs |
| `[model]` | Provider errors |
| `[limits]` | Usage accounting |
| `[sandbox]` | E2B lifecycle and jobs |
| `[github]` | GitHub access, token refresh, credential window |
| `[mcp]`, `[mcp-status]` | MCP servers. A failure to list all of a person's servers logs `[mcp] failed to list user servers` at `warn` (item 18) |
| `[schedules]` | Scheduled fire checks |
| `[shutdown]` | Turn drain on SIGTERM |
| `[tasks]` | Reports of background tasks lost in a restart |
| `[moderation]`, `[allowlist]`, `[onboarding]` | Bans, reports, opt-in |
| `[search]` | Slack blocked `search_slack` for everyone for a while |
| `[ysws]`, `[ysws_check]` | YSWS lookups, their data sync and the answer check |
| `[app-home]`, `[events]`, `[send]`, `[slack]`, `[emoji]`, `[context]`, `[orchestrator]` | Smaller subsystems |

To list every log call for a prefix: `grep -rn "'\[sandbox\]" src`.

**Langfuse.** Traces go to Langfuse in every environment (`index.ts`
observability block). In development they are also written to
`observability.duckdb` at `PROJECT_ROOT`; DuckDB is single-writer, so query
it read-only while the dev server is stopped.

- **Session** = the Slack thread id (`slack:<channel>:<thread ts>`). Every
  turn in a thread is one trace in that session. `observability/slack-identity.ts`
  copies `sessionId`, `userId`, `userName`, `channelId`, `messageId`, `isDM`
  and `eventType` onto the root agent span's metadata.
- **Environment** is `NODE_ENV` (`production` or `development`), on traces
  and scores alike. Filter by it first.
- **Failures.** A failed provider call shows as a child span named
  `model error <status>` under the agent run, even when a retry recovered.
- **Missing span types.** `excludeSpanTypes` in `index.ts` drops several span
  types to keep traces and memory small. Do not bring back `MODEL_INFERENCE`:
  each one holds the whole prompt, and they once froze the bot.
- **Feedback.** The footer thumbs carry the trace id in the button value
  (`up:<traceId>`). A click becomes a Langfuse score named `thumbs`, value 1
  or -1, with any comment from the follow-up modal
  (`observability/langfuse-feedback.ts`). The log line
  `[feedback] recorded` has `traceId`, `threadId` and `userId`.
- **Killed processes.** Production exports in batches (`realtime: false`),
  so a process killed without a graceful stop loses its buffered spans, and
  the turn it was running has no trace. Look at the logs instead.

To investigate "the bot went silent at 14:02 in this thread":

1. Get the thread id from the Slack permalink (`/archives/<channel>/p<ts>`,
   ts is the 10 digits, a dot, then the last 6).
2. Search the logs for that `threadId` around the time. Look for
   `[chat] turn started`, `[chat] relevance check` with `respond: false`,
   `[chat] message refused for a ban`, `[chat] message limit reached`,
   `[turn-footer] turn ended without a reply`, `[shutdown]`.
3. Open the Langfuse session with that id and read the last trace's error and
   `model error` spans.
4. Read `mastra_thread_state` for the thread (item 2): a recent
   `dropMessagesBefore` means someone ran `!stop`, and
   `respondOnThreadMessages: false` means the bot does not follow it.

## 8. The sandbox

**What to know.** User and agent code runs only in E2B, one sandbox per
thread. Model keys, Slack tokens and database credentials never enter it; the
sandbox env holds only git identity and certificate settings
(`workspace/sandbox.ts`). It has no network rules except during a GitHub
credential window (item 9), and general outbound traffic is open (see the
residual risk in [docs/brokered-git.md](./docs/brokered-git.md)).

Lifecycle:

- **Create or resume** on the first workspace tool call in a thread
  (`workspace/index.ts` `requireSandbox`). On a reconnect, `onStart` clears all
  network rules, in case a crash left a GitHub credential rule behind. It runs
  only when a new `E2BSandbox` object starts: after a pause (which drops the
  object from the cache) or a process restart, not while a cached object is
  still marked running.
- **Extend** to 16 minutes (`config.ts` `sandbox.timeout`) after each workspace
  tool result (`processors/sandbox.ts`).
- **Pause** at the end of a turn, unless a sandbox job or a background task is
  still running. Three paths do this, because Mastra skips output processors
  on abort and error: the `sandbox` output processor, `onAbort`, `onError`.
- **Kill** only through the `kill_sandbox` tool (`tools/kill-sandbox.ts`),
  which calls E2B's API so it works on a hung VM. It also clears the workspace
  cache and the thread's job list. Files are lost.

Commands (`workspace/tools.ts`): every `execute_command` is spawned as a
background process. One still running after 2 minutes
(`sandbox.autoBackgroundMs`) is handed back with its PID and tracked as a job
(`workspace/jobs.ts`, at most 3, each up to 15 minutes). `!stop` kills jobs.
Starting a command normally takes under 2 seconds. If the spawn takes longer
than 20 seconds (`sandbox.spawnTimeoutMs`) or fails with `deadline_exceeded`,
the tool returns an error telling the model the sandbox is unresponsive and
to call `kill_sandbox`, instead of letting it retry `echo` for many minutes. A
spawn that lands after the 20 seconds is killed, so no untracked process is
left running. Nothing wakes the thread when a background command ends, so the
result of starting one tells the model to call `wait`. Slack code mode (`tools/code-mode/slack.ts`) runs each program
for at most 5 minutes (`sandbox.codeModeTimeoutMs`), not the 15 a command
gets. On a timeout the program is killed, and the tool's error tells the model
to narrow the scan (fewer channels, a shorter range, smaller programs) rather
than rerun it.
File tools are confined to `/home/user` and `/tmp` by the `resolve` check in
`workspace/filesystem.ts`, and `read_file` is capped at 10 MB. The check is
lexical: `realpath` returns the path unchanged, so a symlink under
`/home/user` that points elsewhere passes. The sandbox is the real boundary,
and the size cap still holds because `stat` runs on the same path.
`workspace/path.ts` `confinePath` is a second, narrower check (`/home/user`
only) used only by AgentMail attachments.

Sites: the sandbox takes no public traffic, so a site the bot shares is a
`wrangler deploy --temporary` (`workspace/skills/wrangler`). Cloudflare deletes
that account unless someone claims it within `config.ts`
`temporaryDeploy.lifetimeMinutes`. `workspace/tools.ts` adds to the result of
such a deploy when the link stops working and what the person can do. If
Cloudflare changes the time, change the config and the copies in the skill.

Rebuilding the image: edit `src/mastra/workspace/build-template.ts`, bump the
tag in `config.ts` `sandbox.template` (now `gorkie-workspace:2.0`), run
`bun run build:template`, then deploy. The startup check `[self-check] e2b`
fails, without stopping the bot, if the template name is not found. It checks
the name without the tag, so it passes when the name exists and the new tag
does not.

**Two copies of `e2b`.** The root `e2b` is 2.36.1 and `@mastra/e2b` carries
its own nested 2.63.0. The runtime sandbox (`sandbox.e2b`) is a 2.63.0 object.
`workspace/jobs.ts` (`Sandbox.list`), `workspace/build-template.ts` and
`lib/self-check.ts` import the root 2.36.1. When reading E2B types or docs for
the running sandbox, read
`node_modules/@mastra/e2b/node_modules/e2b/dist/index.d.ts`. Because of the
two copies, `CommandExitError` is matched by shape (`types/sandbox.ts`), not
with `instanceof`.

### A sandbox that will not resume

`@mastra/e2b` catches a failed connect to the existing sandbox and creates a
new one (`findExistingSandbox`). So the symptom is not an error. It is "my
files are gone", or `cwd ... does not exist`, and two sandboxes carry the same
`mastra-sandbox-id`. Which one the next start picks is the first of an
unordered list.

1. List the thread's sandboxes by `thread-id` (item 2).
2. Keep the one with the files, or none, and kill the rest by E2B id.
3. From Slack, `kill_sandbox` kills only the attached one.

A VM that runs but hangs: run `!stop` first, since `killJobs` talks to the VM,
then `kill_sandbox`, or kill it by id.

### A failed template build

- Always bump the tag before `bun run build:template`, so a failed build
  leaves the old tag serving.
- If the bot runs with a tag that was never built, the self-check still
  passes (it checks the name only), and every sandbox start fails with a 404.
  There is no fallback template. Set the tag back and restart.
- Likely causes: an unpinned package moved (`npm install -g agent-browser
  wrangler` and the pip list are not pinned), the NodeSource
  or GitHub CLI apt repository is unreachable, or `agent-browser install
  --with-deps` changed its prompts.
- `cloakbrowser` stays at 0.6.5, the last release that runs without a license
  key. From 0.7.0 `ensure_binary()`, which the build and
  `workspace/stealth-browser.sh` both call, raises without one.
- Existing sandboxes keep the image they were created from. Only new threads
  get the new one.

**Logs.** `[sandbox] failed to extend lifetime`, `[sandbox] failed to pause`,
`[sandbox] killing on request`, `[sandbox] could not list running commands`,
`[sandbox] could not re-attach to a command`,
`[sandbox] a late command failed to start or stop`,
`[commands] could not stop a command or background task`.

## 9. GitHub

**What to know.** People connect GitHub from App Home with the device flow
(`chat/app-home/github/connect.ts`, `lib/github/device-flow.ts`). Tokens are
stored encrypted in `github_credentials` and refreshed with
`GITHUB_APP_CLIENT_SECRET` when they expire (`lib/github/token.ts`). Each
person picks a permission level in App Home (`all`, `write`, or `never`,
which is allowed only in DMs) and whether threads may use their account
(`lib/github/access.ts`).

The sandbox never holds a token. `github_push_branch`, and `github_checkout`
unless the repository is known to be public, open a credential window
(`tools/github/git.ts`): an E2B network rule injects the token on egress to
`github.com` for one checkout or push, which may run several git commands, then
the rule is dropped. Only one window per sandbox is open at a time. If dropping fails
after retries, the sandbox is killed, because the rule would otherwise
outlive the turn.

When the window fails to close, or a failed open may still have applied, you
see `[github] failed to drop the credential`, then either success on retry or
`[github] failed to kill a credentialed sandbox`. In the last case, see "A
stuck credential window" below.

`updateNetwork` replaces the whole network config: fields left out are
cleared. Any change to the sandbox's network options must be repeated at all
three `updateNetwork` calls (two in `tools/github/git.ts`, one in
`workspace/sandbox.ts` `onStart`), or the first git command or resume
silently resets it.

### A stuck credential window

- **Symptom.** `[github] failed to kill a credentialed sandbox`, or the host
  died between opening and dropping the rule.
- **What limits the damage.** The injected token expires within 8 hours. The
  sandbox pauses 16 minutes after its last extension. The next start of that
  thread's sandbox from a new `E2BSandbox` object drops all rules
  (`onStart`).
- **What to do.** Kill the sandbox by the E2B id logged as `sandboxId`. If the
  host died there is no log line, so list the thread's sandboxes by
  `thread-id` (item 2) and kill the running one. If in doubt, have the
  person press Disconnect in App Home and then revoke the app at
  <https://github.com/settings/apps/authorizations>. Disconnect deletes the
  stored row but does not revoke the token at GitHub.
- **What does not help.** Restarting the bot alone. `onStart` runs only when
  that thread uses its sandbox again.

### Token lifecycle

- An access token lasts 8 hours and is refreshed when under 5 minutes remain
  (`lib/github/token.ts`).
- `bad_refresh_token` deletes the row, and the person must connect again.
- Any other refresh failure keeps the old token and logs
  `[github] token refresh failed` with status and code only. So a wrong
  `GITHUB_APP_CLIENT_SECRET` shows up as that line about 8 hours after the
  change, not at start.
- The device flow needs the process to stay up. Sign-ins in progress are in
  memory (`chat/app-home/github/connect.ts` `polling`); a restart mid sign-in
  shows "Gorkie restarted while waiting".
- Never log a refresh error whole: an Octokit refresh error carries the
  client secret and refresh token. The same goes for an error from opening
  the credential window, which can echo the request body.

**Docs.** [docs/github-app.md](./docs/github-app.md) (creating the app and its
permissions), [docs/brokered-git.md](./docs/brokered-git.md) (credential
window design and residual risk).

**Files.** `lib/github/*`, `tools/github/*`, `chat/app-home/github/*`,
`db/queries/github.ts`.

## 10. Rotating a key

Every variable is validated at startup by `src/env.ts`; a missing or malformed
one stops the process before it connects. Every change needs a restart. Where
production keeps its env: see item 11.

| Variable | Issued at | While it is wrong |
|---|---|---|
| `SLACK_BOT_TOKEN` | Slack app, OAuth & Permissions (reinstall to reissue) | `[self-check] slack: fail`, the bot does not start |
| `SLACK_APP_TOKEN` | Slack app, Basic Information, App-Level Tokens (`connections:write`) | Socket Mode cannot connect |
| `SLACK_USER_TOKEN` | A user OAuth token with `search:read.public` only, see [docs/slack-search.md](./docs/slack-search.md) | Slack search fails. The bot refuses a token that also grants `search:read.im`, `.mpim` or `.private` |
| `AI_GATEWAY_API_KEY` | Vercel AI Gateway | Every turn falls back to Hack Club; the gate and memory too |
| `HACKCLUB_API_KEY` | Hack Club AI | No fallback model, no image generation |
| `DATABASE_URL` | Postgres host | The migrations fail before any `[self-check]` line, the bot does not start |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Langfuse project settings, API keys | Traces and scores are dropped. Both are required to start |
| `E2B_API_KEY` | E2B dashboard | `[self-check] e2b: fail`; every sandbox tool fails |
| `EXA_API_KEY` | Exa dashboard | `search_web` and `fetch_url` fail |
| `GITHUB_APP_CLIENT_SECRET` | GitHub App settings | Token refresh fails, so connections stop working as tokens expire |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_SLUG` | GitHub App settings | App Home sign-in and install links break |
| `AGENTMAIL_API_KEY` | AgentMail (optional) | Unset: the `agentmail_*` tools are not registered and the prompt does not mention the inbox. Wrong: the tools are registered and every call fails |
| `EMOJI_PROXY_TOKEN` | Hack Club emoji proxy (optional) | `upload_emoji` and `remove_emoji` fail |
| `OPT_IN_INVITER_TOKEN` | Bot token of another Slack app with `channels:write.invites` (optional) | Unset: the main bot sends the opt-in invite. Wrong: the invite fails with `[onboarding] failed to opt in`, and the person is told to join by hand |

**`CREDENTIALS_KEY` is different.** It encrypts stored GitHub and MCP tokens
with AES-256-GCM (`lib/crypto.ts`, values start with `v1.`). There is no
re-encryption tool. After a change, every stored token fails to decrypt:
GitHub shows as unreadable (`[github] could not read the connection`) and MCP
servers fail. Rotating it means everyone reconnects. Clear the old rows so
App Home shows them as disconnected:

```sql
delete from github_credentials;
update mcp_servers set token = null where token is not null;
```

Generate a new key with `openssl rand -base64 32`.

Order matters:

1. Stop the bot.
2. Run the two statements above.
3. Set the new key.
4. Start the bot.

If the bot runs with the new key before the rows are cleared, GitHub shows
"Unavailable" in App Home, and each MCP server with a token shows a warning
and is not connected (item 18). The key is read once at import
(`lib/crypto.ts`), so every change needs a restart. The `v1.` prefix carries
no key id, so two keys cannot be live at once, and a token saved while a wrong
key was live is unreadable after switching back.

## 11. Deploy and roll back

**What the code tells you.**

- **Runtime.** Production runs on Bun. `mastra start` runs
  `.mastra/output/index.mjs` with whatever runtime runs the Mastra CLI, and
  the CLI's shebang is `node`. So `bun run start` can start Node, not Bun,
  unless Bun is told to ignore shebangs (`bun --bun run start`). Running
  `bun index.mjs` from `.mastra/output` avoids the question. The `ToolStream`
  patch hunk exists because of a Bun memory leak (item 12).
- **Build.** `bun run build` runs `mastra build`, which writes
  `.mastra/output/`. Then `postbuild` copies `patches/`, `drizzle/`,
  `bun.lock` and `patchedDependencies` into the output, runs `bun install`
  there (which applies the core patch), and runs `scripts/check-deps.ts`
  against the output. A build whose output lacks the patch fails here.
  The lockfile copy exists because the output's install once resolved newer
  Mastra packages than dev and crash-looped (`scripts/postbuild.ts`).
- **Paths.** Migrations are read from `PROJECT_ROOT/drizzle`; `PROJECT_ROOT`
  defaults to the working directory, and the `dev` script sets it to the repo
  root because `mastra dev` runs in `src/mastra/public`. Workspace skills are found in
  `workspace/skills` relative to the working directory or two levels above
  the bundle, so the output has to stay inside the repo checkout.
  `src/env.ts` loads `.env` from the working directory (`dotenv/config`), so
  a server started in `.mastra/output` needs its env from the process manager
  or a `.env` in that folder.
- **Env.** `NODE_ENV=production` turns off DuckDB, turns on batched Langfuse
  export, sets the 120 s drain and the 30-minute minimum schedule interval.
  `HOST` defaults to `127.0.0.1`. Keep it on loopback: the Mastra API has no
  auth and accepts large request bodies. Socket Mode needs no inbound port.
- **Migrations at startup.** `db/index.ts` `runMigrations` applies
  `drizzle/` with drizzle's migrator before Slack connects, then encrypts any
  plaintext MCP token. Applied migrations are recorded in
  `drizzle.__drizzle_migrations`. A failing migration stops the start.
  Mastra creates and alters its own tables when `PostgresStore` initializes.
- **Migrations are forward-only.** drizzle has no down migrations. Rolling
  code back does not roll the schema back. Older code usually ignores added
  columns or tables; a dropped column or table is gone. A newer `@mastra/pg`
  may also have changed Mastra's tables in ways an older one does not expect.
  Take a database backup before deploying a change that adds a migration or
  upgrades `@mastra/pg`.
- **Shutdown.** On SIGTERM Mastra drains with `drainTimeout` = 120 s in
  production (`config.ts` `shutdown.drainTimeoutMs`, 10 s in dev).
  Mastra's own `shutdown()` aborts running turns at once, so `mastra/index.ts`
  wraps it to call `drainTurns` (`chat/turn-drain.ts`) first. That waits for
  running turns, turns still being set up and subagent results not yet reported
  (it skips whatever waits on an approval card), tells everyone still waiting
  in line to send their message again, aborts the rest 10 s before the deadline, and
  logs `[shutdown] waiting for turns to finish` and
  `[shutdown] aborting turns still running`. A subagent counts as a running
  turn; if one is aborted after the turn that started it ended,
  `chat/lost-tasks.ts` tells its thread. After a crash the next start does
  that for every background task the last process left unfinished, then
  cancels them so they are reported once (`[tasks]` in the logs). Mastra can spend the drain time
  twice, so the process manager's stop timeout must be more than 240 s, or
  turns are killed with no notice and their spans are lost.
- **Single instance.** Only one process may hold the Slack app token. A
  rolling deploy that starts the new process before stopping the old one
  runs two.

**What only the operator knows.** Earlier entries in `IMPLEMENTED.md`
(2026-10 and 2026-11) describe production as a VPS running a systemd unit
`gorkie.service` that runs `bun index.mjs` in `.mastra/output` with
`EnvironmentFile=.env`, `NODE_ENV=production` set on the command line,
`TimeoutStopSec=300` and `Restart=always`, watched by a
`gorkie-monitor.service` health check. Confirm or correct each point below.

> **FILL IN: host.** Provider, machine, OS, and how to log in.
>
> **FILL IN: start command.** The exact unit file or command, working
> directory, and runtime (`bun index.mjs` or other). Include any systemd
> drop-ins.
>
> **FILL IN: env.** Where the production env file lives, who can read it, and
> how `NODE_ENV=production` is set.
>
> **FILL IN: stop timeout.** The process manager's stop timeout (must be over
> 240 s) and restart policy.
>
> **FILL IN: health monitor.** What checks the process, what it does on
> failure, and how to pause it during maintenance.
>
> **FILL IN: logs.** Where stdout goes and the command to read it (for
> example, the systemd journal for the unit).
>
> **FILL IN: database.** Postgres host, how backups are taken, and how to
> restore one.
>
> **FILL IN: deploy steps.** The exact commands from a clean checkout to a
> running new version.
>
> **FILL IN: rollback.** The exact commands, and how to find the previous
> good version (tag or commit).

A deploy written from the code alone, to adapt once the above is filled in:

```bash
git fetch && git checkout <tag or commit>
bun install --frozen-lockfile     # postinstall runs check-deps
bun scripts/smoke.ts --no-build       # optional: typecheck, lint, check-deps, drizzle check
bun run build                     # mastra build, postbuild, check-deps on the output
# restart the service, then watch for [self-check] lines and [agent] online
```

Rollback is the same with the previous good tag or commit. Check whether the
version being left added a migration (`git diff <old>..<new> -- drizzle/`).
If it did, the schema stays at the newer version.

After any deploy, run the parts of the [Slack checklist](#slack-checklist)
that touch what changed, and watch Langfuse for errors for an hour.

## 12. Upgrading Mastra, Chat SDK and AI SDK

**What to know.** `bun.lock` records the exact installed versions, so
`bun install --frozen-lockfile` reproduces them. `@mastra/core` 1.86.0 carries a local patch,
`patches/@mastra+core@1.86.0.patch` (about 400 lines, ESM bundle only), listed
in `patchedDependencies`. The patch never applies to a new version, because it
edits bundle files whose names carry a content hash. It has to be re-ported by
hand.

`scripts/check-deps.ts` (`bun run check-deps`) is the guard. It runs on
`postinstall`, after `postbuild` against `.mastra/output`, and in CI (the
"Mastra patch" job in `.github/workflows/ci.yml`). It checks:

- one marker or more for each patch hunk, anywhere in the ESM bundle;
- strings gorkie parses from upstream: the `(PID: ...)` text of a background
  command, `channel_externalThreadId`, the `tool_approve:` and `tool_deny:`
  button ids, the `modelSettings.timeout` error texts, and where the Slack
  adapter sets `socketClient`;
- that `@mastra/core/channels` exports `CHAT_CHANNEL_RENDER_CONTEXT_KEY`;
- that span export leaves out the channel render context, which holds the Slack
  tokens;
- that `SlackAdapter.prototype` still has the members `SlackAgentAdapter`
  overrides or calls.

Each failure names the gorkie file that depends on it.
`bun scripts/check-deps.ts --self-test` breaks one expectation on purpose and
confirms the script reports it.

### The patch, hunk by hunk

Unless the row says otherwise, a hunk is in `dist/run-registry-<hash>.js` (now
`run-registry-Bx06ZIN_.js`). Find each place by the function name, not the
line number.

| # | Function to find | Change | Why |
|---|---|---|---|
| 1 | `async function runStreamingDriver(` (from `src/channels`) | Add activity state: `transientActivity`, `sentActivityTitle`, `activityOutcome` | The activity card (item 4) |
| 2 | `openSession` inside `runStreamingDriver` | Track `finalText` from string pieces. In `done`, when `transientActivity && toolDisplayFn?.activity`, call `toolDisplayFn.activity({ stream: iterable, thread: chatThread, adapter })` and return instead of `chatThread.post(postable)`. The fallback uses `finalText`. In `finally`, clear the typing status | Hands the piece stream to `showActivity` |
| 3 | `closeSession` inside `runStreamingDriver` | Take `{ completed, outcome }`; push `{ type: "activity_end", outcome }`; reset `activityOutcome` | Outcome titles |
| 4 | Top of `for await (const chunk of stream)` in `runStreamingDriver` | Read `chunk.metadata?.gorkieActivity`; set `toolDisplay = "grouped"`, which keeps the session open between steps; set `typingGate.transientActivity`; push the task updates, then a `plan_update` when the title changed | Reads what `processors/progress.ts` writes |
| 5 | `step-finish` branch | Do not close the session when `chunk.payload?.stepResult?.isContinued === true` | A retry or model escalation finalized the message early. Upstream bug |
| 6 | `error`, `abort`, `tripwire` branches and the end of the loop | `closeSession({ outcome: "Failed" })`, `"Stopped"`, `"Failed"`; `closeSession({ completed: true })` at the end | Outcome titles |
| 7 | `ChatChannelOutputProcessor` `processOutputStream` | Set `render.abortActivity` (push an abort piece, close the queue, await the driver). Also close the queue on `finish` | Lets `!stop` and `onAbort` close the plan |
| 8 | `ChatChannelOutputProcessor` `#resolveRenderContext` | Pass `requestContext?.get("channel")?.userId` to `buildRenderContextForThread`, and set the rebuilt context on `requestContext` | Approval requester on rebuilt contexts; lets a stop close the plan of a scheduled run |
| 9 | `AgentChannels` `initialize`, the `chat.onAction` handler for `tool_approve:` / `tool_deny:` | Refuse when the requester is unknown, not only when it differs: `(!requesterId \|\| requesterId !== actorId)` | Approval requester |
| 10 | `AgentChannels` `buildRenderContextForThread` and `loadChannelThread` | Accept `requesterId` and pass `{ requesterId }` to `_buildRenderContext` in both returns. Give the rebuilt `ThreadImpl` the chat's `_streamingUpdateIntervalMs` and `_fallbackStreamingPlaceholderText` | Approval requester. Without the settings, a scheduled run or a subagent report posts "..." first and edits it every 500 ms |
| 11 | `AgentChannels` `withTypingStatus` | Run the typing status also while `typingGate.transientActivity` | Status line during the activity card |
| 12 | `createMapResultsStep` (from `src/agent/workflows/prepare-stream/map-results-step.ts`) | Wrap `onAbort` so it first calls `requestContext?.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY)?.abortActivity?.()` | Closes the plan on abort |
| 13 | `createLLMExecutionStep`, after `let apiErrorRetryResult = processAPIErrorRetry` | Add `else if (activeFallbackModelIndex + 1 < models.length)` setting `{ retry: true, advanceFallbackModel: true }`. Where `nextProcessorRetryCount` is computed, reset it to 0 and use `nextFallbackModelIndex` when advancing | Fallback on in-stream model errors (item 6). Upstream bug |
| 14 | `dist/stream-<hash>.js` (the file that defines `ToolStream`), `ToolStream` constructor | Hold the instance through a `WeakRef` instead of the `const self = this` closure | Bun never collects a `WritableStream` whose sink references itself; one leaked per step. Needed while production runs on Bun |
| 15 | `MastraStateAdapter` | Add `sweepExpired()`, called from `set`, `setIfNotExists` and `appendToList`, at most once a minute | Expired chat state was only dropped when read again, so it piled up |
| 16 | `createLLMExecutionStep`, before `steps.push(new DefaultStepResult(` | Drop the previous step's `response.messages` and `request.body` | Every step kept a copy of the whole prompt |
| 17 | `dist/stream-<hash>.js` (the file that defines `MastraModelOutput`), before `self.#bufferedSteps.push(` | Drop the previous step's `request.body` | Same |
| 18 | `dist/mastra-<hash>.js`, `startWorkers` | Insert the `AgentScheduleWorker` before the scheduler worker instead of after it | The scheduler's first tick published overdue schedules before anything was subscribed, so a reminder due during a restart was lost. Upstream bug |

Hunks 1 to 7, 11 and 12 are the activity card. Without them the bot runs
but `showActivity` is never called, so there is no plan, answer stream or
footer through gorkie's renderer. Hunks 8 to 10 duplicate a check gorkie now
makes itself: `refusedApproval` in `chat/handlers.ts` `onAction` refuses any
approval click from someone other than the recorded requester, or with no
recorded requester, before Mastra's handler runs. Hunk 13 is a reliability
fix. Hunks 14 to 17 are memory fixes. Losing one shows up only as a process
that grows until it is killed. Hunk 18 keeps overdue schedules.

### Re-porting by hand

1. Read the old patch next to this table.
2. Remove the `patchedDependencies` entry, bump the versions, and run
   `bun install` so `node_modules/@mastra/core` is clean. The `postinstall`
   check-deps run fails here because the patch markers are missing; that is
   expected until step 8.
3. `bun patch @mastra/core` to prepare it for editing.
4. In `node_modules/@mastra/core/dist/`, find the new bundle names:
   `grep -l "async function runStreamingDriver" *.js`, and the same for
   `var ToolStream = class`, `var MastraModelOutput = class` and
   `async startWorkers(`. Ignore `.cjs` files.
5. Make each change in the table, searching by function name.
6. `bun patch --commit node_modules/@mastra/core`. This writes
   `patches/@mastra+core@<version>.patch` and restores `patchedDependencies`.
   Delete the old patch file.
7. In `scripts/check-deps.ts`, update the patch file name, and fix any marker
   whose text changed.
8. `bun run check-deps` and `bun run typecheck`.

If a hunk has no matching code any more, read the upstream change for that
function before porting: the bug may be fixed upstream.

## 13. Slack quirks encoded in code

Each is handled at the place named. Read the comment there before changing
the code around it.

| Quirk | Where |
|---|---|
| Any new message in a thread clears the assistant status | `chat/status/index.ts`, `restoreLiveStatus` in `chat/handlers.ts` |
| Assistant status is capped at 50 characters | `chat/status/index.ts` `statusText` |
| About 50 `chat.update` calls a minute across the whole bot | `config.ts` `activity.slackEdits`, `chat/adapter.ts` |
| A plan block holds at most 50 tasks | `chat/activity.ts` |
| `markdown_text` is rejected past 12,000 characters | `config.ts` `activity`, `chat/answer.ts` |
| A message that is only an empty code block fails with `no_text` | `chat/answer.ts` |
| Native streaming loses the reply when Slack expires a long stream | `chat/client.ts` `nativeStreaming: false` |
| A typed `<>` arrives escaped as `&lt;&gt;` | `chat/adapter.ts` |
| People type `--` and Slack autocorrects it to an em dash | `chat/message.ts` `isComment` |
| A connector's `*Sent using* <@...>` footer is folded into message text | `chat/message.ts` `rawText` |
| `conversations.replies` with a reply's ts returns only that reply | `lib/ids.ts` |
| A modal submission is dropped if not acked within 3 seconds | `chat/app-home/github/settings.ts`, `chat/app-home/mcp/actions.ts` |
| An App Home view holds at most 100 blocks | `chat/app-home/limit.ts` |
| Slack's stop button only aborts Chat SDK's turn, not the Mastra run | `chat/commands/stop.ts` `onAgentSessionStopped` |
| `response_url` reaches the invoker in any conversation; `chat.postEphemeral` does not | `chat/commands/slash.ts` |
| Chat SDK has no channel-leave event | `lib/allowed-users.ts` (refresh every 10 minutes) |
| Search needs comma-separated strings, and parallel `conversations.info` trips rate limits. `context_channel_id` is left out for a DM, because the token's user is not in it and Slack answers `context_channel_not_found`; a channel that answers the same is searched without it for the next hour | `tools/slack/search-slack.ts` |
| The user token's scopes are checked on first use | `tools/slack/search-slack.ts`, [docs/slack-search.md](./docs/slack-search.md) |
| A failed plan row puts a warning icon on the whole plan; a pending row shows a spinner | `chat/activity.ts` |
| A modal title is capped at 24 characters | `chat/app-home/mcp/views.ts` |
| `chat.postEphemeral` needs the bot in the conversation; a notice for a top-level channel message goes to the channel, not the message's own thread | `chat/notify.ts` |
| With `agent_view`, `app_home_opened` fires for the Messages tab too. The handler skips `tab: 'messages'`, so opening the DM does not publish the Home view | `chat/app-home/index.ts` |

### Manifest settings the code depends on

`slack-manifest.json` is pasted into the Slack app config by hand, and
nothing compares it with the code. After changing scopes, reinstall the app;
`SLACK_BOT_TOKEN` may change. After adding a slash command or an event,
update the manifest in the same commit.

| Manifest setting | Code that needs it |
|---|---|
| `slash_commands[0].should_escape: true` | `chat/moderation/commands.ts` parses `<@U...\|name>`. With it off, `/gorkie ban @someone` answers with the usage line |
| `features.agent_view`, with `agentView: true` in `chat/client.ts` | Slack's stop button (`chat/commands/stop.ts` `onAgentSessionStopped`), agent-session status, `app_home_opened` for both tabs |
| `chat:write.customize` | `chat/send.ts` `postAsPerson` (name and avatar) |
| `channels:join` | `chat/channel-policy.ts` `join`, for `chat/send.ts` and the Slack read tools |
| `channels:manage`, `groups:write` | `chat/channel-policy.ts` `leave`, for public and private channels |
| `channels:write.invites` | `chat/onboarding.ts` invite to the opt-in channel, unless `OPT_IN_INVITER_TOKEN` sends it. There is no `groups:write.invites`, so the invite fails for a private channel |
| `member_joined_channel` event | `chat/events.ts` (gorkie added to a channel) and `lib/allowed-users.ts`. There is no leave event, which is why the allowlist is rebuilt every 10 minutes |
| `agent_session_stopped`, `app_context_changed`, `app_home_opened`, `app_mention`, `message.*` | Chat SDK handlers |
| `slash_commands[0].usage_hint` and `description` | A hand copy of `chat/commands/index.ts` and `chat/moderation/commands.ts` |
| User scope `search:read.public` only | `tools/slack/search-slack.ts` refuses a broader token |

## 14. Schedules and waits

**What to know.** Both use Mastra's schedules API, stored in
`mastra_schedules`.

- `create_scheduled_task` (`tools/scheduled-tasks/create.ts`) takes a `cron`
  with an optional timezone, or a `runAt` for one run. Production requires at
  least 30 minutes between fires (`config.ts` `scheduledTasks.minInterval`).
- `wait` (`tools/wait.ts`) creates a one-shot `runAt` schedule with
  `metadata.kind = 'wait'`, and deletes this thread's earlier waits that have
  already fired.
- Both wake the thread with `ifIdle: { behavior: 'wake' }` and the original
  channel context. If a turn is running, `prepareScheduledFire` decides: a
  single run or a `wait` joins it when it is the creator's own turn and gets a
  turn of its own otherwise. A repeating task is only saved to the thread and
  starts no run. A turn parked on an approval card counts as running, so the
  fire waits for the card, whoever it is for, and `tellParkedFire` says so in
  the thread.
- The scheduler polls every 10 s (`scheduler: { enabled: true }` in
  `index.ts`), so a wake that gets lost only delays a fire. A schedule that came
  due while the server was down fires at the next start. `index.ts` must not
  call `startWorkers`: Mastra's server does, and a second call leaves behind a
  scheduler that a shutdown cannot stop.

Before each fire, `prepareScheduledFire` (`schedule-hooks.ts`) skips it
(returns `null`) when the row is gone, the creator cannot be found, the
creator is banned or the ban lookup failed (twice for a one-shot), the creator
is not opted in or is over the token limit, or the creator left a private
channel. A failed channel check skips a repeating fire and lets a one-shot
fire. Rows from before `runAt` existed (a date cron with `kind` `wait` or
`once`) are deleted as they fire.

A one-shot has no later fire, so the same file also makes sure its creator
hears about it. Outside DMs it adds to the prompt that the outcome must start
with a mention of the creator. When a one-shot is skipped for the token limit or
a failed ban lookup, fails (`tellFailedFire`), or waits for an approval card
(`tellParkedFire`), it posts that in the thread with a mention. Moderation and
opt-in skips, and repeating tasks, stay silent.

People manage their schedules with the tools or in App Home
(`chat/app-home/scheduled-tasks/`), and only the ones they created
(`scheduleCreator` in `tools/scheduled-tasks/queries.ts`). A row's `resourceId`
is whoever started the Slack thread, not the creator: Mastra needs it to find
the conversation, so do not filter by it or change it.

By hand, through the running server on loopback (default port 4111):

```bash
curl -s http://127.0.0.1:4111/api/schedules | jq
curl -s -X POST http://127.0.0.1:4111/api/schedules/<id>/pause
curl -s -X DELETE http://127.0.0.1:4111/api/schedules/<id>
```

Or read Postgres:

```sql
select id, status, cron, timezone, metadata,
       to_timestamp(next_fire_at / 1000) as next_fire,
       to_timestamp(last_fire_at / 1000) as last_fire
from mastra_schedules order by next_fire_at;
```

Prefer the API for changes, so the scheduler's trigger rows stay consistent.

A one-shot schedule stays in `mastra_schedules` with status `completed` after
it fires. Only `wait` cleans up: it deletes this thread's fired waits before
creating the next one, so do not remove that code. Completed one-shots from
`create_scheduled_task`, and the last wait of a thread that never waits again,
stay until deleted by hand (`status = 'completed'`, through the API).

The tools read Mastra's memory ids (`context.agent.threadId`, `resourceId`),
not the Slack ids. Both store the creator's channel context in the schedule
row with no `messageId`; `scheduleCreator` reads the creator back from it.
`search_slack` needs a person's message behind the turn, so it refuses on
scheduled runs. `wait` also stores `waitedMessageId`, the message the turn was
answering, and a resumed turn may search until that message is 24 hours old
(`config.ts` `slackSearch.waitGrantMs`). `create_scheduled_task` clears it.

**Logs.** `[schedules] skipped a schedule with no Slack creator`,
`[schedules] skipped a fire for moderation`, `[schedules] skipped a fire for
opt-in or usage`, `[schedules] skipped a fire, creator left the channel`,
`[schedules] a fire failed`, `[schedules] could not report a held up one-shot`.

## 15. Moderation and opt-in

**Bans.** Moderators are the Slack ids in `MODERATORS`. Commands:
`/gorkie ban @user [90m|12h|7d|2w|perm] [reason]` (or `!ban` in a thread),
`unban`, `bans`; `/gorkie help` lists all. Moderators cannot be banned.
Decisions are rows in `moderation_events`; the newest row per person decides,
and a `ban` with a past `expires_at` has lapsed (`db/queries/moderation.ts`).
Ban and unban cards, with an Unban button, go to `LOGS_CHANNEL`. Without it
the card is skipped and `[moderation] LOGS_CHANNEL is not set, card not
posted` is logged. Messages gorkie delivers for someone carry a Report button
(`chat/send.ts`); reports also go to `LOGS_CHANNEL`.

A banned person is refused for messages, approval buttons, follow-up
buttons, App Home and other actions (`guarded` in `chat/moderation/gate.ts`),
and their scheduled tasks. Slash commands are not gated: a banned person can
still run `/gorkie help`, `limits` and `connections`.

**Failure behaviour.** A failed ban lookup returns `lookup-failed`, which
every caller treats as banned: messages, actions and schedule fires are
refused (`[moderation] ban lookup failed`).

```sql
select action, user_id, actor_id, reason, expires_at, created_at
from moderation_events order by created_at desc limit 20;

-- lift a ban by hand: the newest row wins
insert into moderation_events (action, user_id, actor_id, reason)
values ('unban', 'U0123ABC', 'U0MODERATOR', 'lifted by hand');

-- is this person banned right now? (the newest row decides)
select action, expires_at, reason, actor_id, created_at
from moderation_events where user_id = 'U0123ABC'
order by created_at desc limit 1;
-- banned if action = 'ban' and (expires_at is null or expires_at > now())

-- ban by hand, permanent
insert into moderation_events (action, user_id, actor_id, reason)
values ('ban', 'U0123ABC', 'U0MODERATOR', 'banned by hand');

-- ban by hand, 7 days
insert into moderation_events (action, user_id, actor_id, reason, expires_at)
values ('ban', 'U0123ABC', 'U0MODERATOR', 'banned by hand', now() + interval '7 days');

-- newest decision per person (banned where action = 'ban' and not expired)
select distinct on (user_id) user_id, action, expires_at, reason
from moderation_events order by user_id, created_at desc;
```

- A row written by hand takes effect on the next message; there is no cache.
  It posts no card to `LOGS_CHANNEL` and does not refresh the person's Home
  tab (they see it on next open).
- Never `delete` or `update` rows. The table is the audit log, and the Unban
  button on a card looks its row up by `id`.
- The `/gorkie ban` form needs the manifest's `should_escape: true` (item 13).
- A moderator cannot be banned by command: the command refuses banning
  yourself, a moderator or the bot. Those checks apply to ban only, so
  `unban` works on anyone, including someone who was banned and later added
  to `MODERATORS`.

**Adding or removing a moderator.**

- `MODERATORS` is a comma-separated list of Slack user ids (`U...` or
  `W...`), read once at start (`src/env.ts`). Edit the production env and
  restart. A malformed id stops the start.
- Empty means nobody can ban, and the Unban button refuses everyone.
- To find an id: open the person's profile, the three dots, "Copy member ID".
- `LOGS_CHANNEL` must be a channel id (`C...` or `G...`) and the bot must be a
  member, or cards fail with `[moderation] could not post to the logs
  channel`. Without it, delivered messages get no Report button
  (`chat/send.ts`).

**Opt-in.** With `OPT_IN_CHANNEL` set, only members of that channel can use
the bot. The member list is built at startup (a failure stops the start),
refreshed every 10 minutes, and updated when someone joins. It lives in
memory, in `lib/allowed-users.ts`. Anyone else gets an opt-in card; accepting
(`opt_in_accept`, `chat/onboarding.ts`) adds them to the list and invites them
to the channel.

- The list is rebuilt from `conversations.members` (`config.ts`
  `optIn.refreshMs`). To revoke someone, remove them from the channel and wait
  up to 10 minutes. There is no table to edit.
- To let someone in by hand, add them to the channel. The join event adds
  them at once.
- `OPT_IN_CHANNEL` must be a bare channel id (`C...` or `G...`). `src/env.ts`
  checks the format at startup, so a channel name or a `slack:C...` id stops
  the start.
- The invite goes out with `OPT_IN_INVITER_TOKEN` when it is set, otherwise
  with the main bot's token. In a private channel it fails without
  `groups:write.invites`, which the manifest does not have, and a member has
  to add the person.
- Until `[allowlist] opt-in cache built` is logged after a start, everyone
  reads as not opted in.

**Files.** `chat/moderation/*`, `db/queries/moderation.ts`,
`lib/allowed-users.ts`, `chat/onboarding.ts`.

## 16. Tools

**What to know.** Tools live under `tools/`. Most Slack and canvas tools sit
in `tools/slack/` and `tools/canvas/`, each with a barrel. The rest are loose
files in `tools/`.

### Adding, moving or removing a tool

A tool can be named in several places. Nothing lists them, so check each:

1. The barrel, `tools/slack/index.ts` or `tools/canvas/index.ts`, when the
   tool lives there.
2. `tools/toolsets.ts`, which holds the agents' lists. `ysws_check`, GitHub and
   user MCP tools are added in `agents/orchestrator.ts` instead.
   - `orchestratorTools` are always loaded. `deferredTools` are found through
     `ToolSearchProcessor` (`agents/orchestrator.ts`, `topK: 2`), so the model
     has to search for them. `processors/progress.ts` imports `deferredTools`
     to label calls.
   - `codeTools`: what Slack code mode can call. Read-only tools only, by
     convention; nothing checks it.
   - `researchTools` and `exploreTools`: the `research` and `explore`
     subagents' lists.
3. `agents/orchestrator.ts` `first-status`: step 0 must call a tool and may
   call any tool except `skip`. Read the comment there before changing it.
4. Prompt and skill text that names the tool: `prompts/`, `workspace/skills/`,
   and other tools' descriptions. Do not rename a model-facing tool id
   casually. `grep -rn "<tool id>" src/mastra workspace/skills` finds every
   mention.
5. Code that compares tool ids as strings, which typecheck does not catch:
   `processors/turn-footer.ts`, `processors/progress.ts`,
   `processors/ysws-verify.ts`, `db/messages.ts` and `stopWhen` in
   `agents/orchestrator.ts`. A rename missed in `turn-footer.ts` makes a turn
   that ended on purpose post "I stopped before answering".

### Read policy

One rule, in `tools/slack/utils.ts` `assertReadableChannel`. Check any new
read tool against it:

- The current conversation is always readable.
- Another conversation is readable only if the Chat SDK adapter reports
  `channelVisibility === 'workspace'`. The adapter derives that value (not
  shared externally, not a DM or private channel, id starts with `C`), so an
  adapter change moves every read gate with no type error.
- A file or canvas is readable if it is shared in at least one readable
  conversation (`readableSlackFile`). A standalone canvas shared nowhere yet
  can be opened only in the thread that created it, for 24 hours or until a
  restart (`canvasThreads`).
- `list_canvases` with workspace scope drops every canvas `read_canvas` would
  refuse, so no title or link of a private one is shown (`fileAccess`). It says
  so in `note` when a check failed.
- Search results are re-checked per channel with the bot token.
  `tools/slack/search-slack.ts` holds a hand copy of the visibility rule.

- A tool that returns messages also has to respect the channel's agent rules,
  so it calls `assertReadableMessages` instead, and filters to mentions when
  that answers `'mentions'`. Channel names, topics and descriptions stay
  readable under every tag.

Every new read tool must call `assertReadableMessages`, `readableSlackFile`, or
`assertReadableChannel` if it returns no message content.

A read that returns less than everything says so in its result, because the
model otherwise reports it as complete: `note` in `read_conversation_history`
(messages on the page, threads with unread replies, whether older pages exist),
`list_threads`, `summarize_thread` and `search_slack` (matches withheld by an
agent rule or a side comment prefix, never which channel). Slack's channel
history holds only top-level messages, so replies always need a read of their
own thread.

### Agent rules

People limit AI agents with tags in a channel's topic or description (RFC 2i):
`!--no-agents-as-members--!`, `!--no-agent-reads--!`,
`!--no-agent-thread-subscriptions--!`, and `!--no-agents--!` for all three.
`chat/agent-rules.ts` parses them and decides what each rules out.
`chat/channel-policy.ts` (`slack.policy`) keeps each channel's rules current:

- A sweep at start and every 10 minutes lists every joined channel with its
  topic and description. A topic or description change, and gorkie being added
  somewhere, rereads that channel at once.
- A read that began before a change never overwrites it. A failed read keeps
  the last known rules. A channel never read is unknown, which counts as every
  restriction except having to leave.
- Join only through `slack.policy.join`. It rereads the channel first, because
  Slack sends no events for a channel gorkie is not in, and refuses when that
  read fails, whatever was known before.
- `!--no-agents-as-members--!` makes it leave. Without the `channels:manage` and
  `groups:write` scopes Slack refuses, `[agent-rules] could not leave, staying
  silent there` is logged, and only `!stop` still works in that channel.
  Buttons on older answers do nothing there (`onAction`).
- An unmentioned `!stop` still works where a tag rules out following threads.

`!rfc` shows a channel's tags, the rules in force and what was ignored.

### Write policy

- `upload_file` and `create_canvas`: the current channel only; a DM only to
  the requester.
- `edit_canvas` and `update_canvas_table`: approval, unless the canvas is
  shared only in the current channel (`tools/canvas/utils.ts`
  `canvasWriteNeedsApproval`).
- `post_message`: approval, unless it is a DM to the requester, or a scheduled
  run posting in the channel its task was created in (any thread there). That
  post comes from gorkie with a plain "Scheduled task by" line. It refuses
  bots, deactivated users, people outside the workspace, Slack Connect
  channels, other DMs, and private channels the requester is not in
  (`chat/send.ts`). Broadcast mentions are neutralised. `checkDestination`
  runs twice on purpose: before the approval card and again after approval.
  The `send` limit is checked without charging first, charged at the send, and
  refunded if the send fails.

### Slack call budget

`lib/slack-budget.ts` allows 200 Slack calls per turn, counted per
`RequestContext`. Past that, a tool throws: "This turn has made over 200
Slack calls and further reads are blocked..." The read tools charge it
(search, history, thread summaries, user, channel and permalink lookups,
`call_slack_api`, file downloads, canvas reads and lists, and
`update_canvas_table`). `react`, `post_message`, `upload_file`,
`create_canvas`, `edit_canvas`, `join_thread` and `leave_thread` do not.

Thread reads fetch the whole thread at 1,000 messages per call and then keep
the last `limit`, whatever `limit` is. `summarize_thread` reads up to 2,000
messages and 400,000 characters (`config.ts` `threadReads`) and then calls the
summarizer model.

Search uses its own `WebClient` that rejects a 429 instead of pausing, so a
rate-limited search does not stall other Slack calls. It needs a person's
recent message behind the turn (item 14).

### File downloads and uploads

`get_slack_file` (`tools/slack/get-slack-file.ts`) is a resumable
downloader. It was simplified once and restored, because large Slack files
are often interrupted. Read its comments before changing it.

- Files land in `/home/user/downloads/<fileId>-<name>`. A file already there
  at the expected size is returned as is. Under a name the caller chose, the
  file is always downloaded again, because it may be a different one.
- The body streams to `downloads/<fileId>.part`. A retry sends a `Range`
  request, writes the rest to `.next`, then concatenates into `.merge` and
  moves it over `.part` in the sandbox. If the server answers 200 to a range,
  the whole file replaces `.part`.
- The streaming write is not wrapped in `retryOnDead`: a stream is single-use,
  so a retry would re-pipe a locked stream. The next call resumes instead.
- The final size is checked against Slack's `size` before `.part` is renamed.

`upload_file` takes 1 to 10 files and posts them as one message, in order, with
one `completeUploadExternal` call. That call is what posts, so a file that
fails before it means nothing appears in Slack. Each file streams from the
sandbox to Slack's external upload URL, up to 1 GB, and the byte count is
checked by hand, because Slack accepts a body shorter than promised. A turn can
post 5 such messages (`lib/slack-budget.ts` `spendUpload`). The limits are in
`config.ts` `upload`.

### Canvases

- `read_canvas` returns Slack's HTML export with mentions rewritten.
- `restricted_action` on a write means the canvas's own sharing settings deny
  the bot write access; the scope alone is not enough.
- `update_canvas_table` (`tools/canvas/table.ts`) parses that HTML export
  with `hast-util-from-html` and `hast-util-to-mdast` (`tools/canvas/html.ts`).
  Slack does not document the export, so the parser relies on observed details
  (see [the internals table](#reliance-on-mastra-and-chat-sdk-internals)) and
  refuses anything else.
- The table tool replaces the whole document, so comment anchors are lost,
  then reads it back to check.
- `hast` types are not in `package.json`; they resolve through the
  `hast-util-*` packages.

### Outside services

| Service | Used by | Configured at | When down |
|---|---|---|---|
| Exa | `search_web`, `fetch_url` | `EXA_API_KEY`, `config.ts` `exa` | Tool error after the timeout |
| `emojis.raygen.dev` | `search_emojis` | `config.ts` `emoji.searchUrl`, no key | Empty result with a note; logs `[emoji] search failed` |
| `hackclub-slack-emoji-proxy.vercel.app` | `upload_emoji`, `remove_emoji` | `config.ts` `emoji.proxyUrl`, `EMOJI_PROXY_TOKEN` | Tool error with the proxy's response |
| AgentMail | `agentmail_*` | `AGENTMAIL_API_KEY`, inbox in `config.ts` `agentmail` | Tool errors |
| Hack Club image model | `generate_image` | `providers.ts` `imageModel` | Tool error; a 429 "spending limit" and a 404 get fixed texts |

> **FILL IN: emoji services.** Who runs `emojis.raygen.dev` and the emoji
> proxy, and how to reach them.

**AgentMail.** One shared inbox. A person's mail is whatever carries the
label `slack-user:<lowercased Slack id>`; replies from outside are owned
through their thread (`tools/agentmail.ts`). There is no per-person inbox.
To find someone's mail by hand, filter by that label in the AgentMail
dashboard.

**`submit_feedback`** writes a Langfuse feedback record of type `bug`,
`praise`, `suggestion` or `other` on the current trace (`tools/feedback.ts`),
and logs `[feedback] recorded` with `kind`.

## 17. App Home

**What to know.** Entry is `registerAppHome` (`chat/app-home/index.ts`),
called from `registerEvents` after Slack connects.

- `publishHome(userId)` (`chat/app-home/view.ts`) builds the whole view and
  calls `views.publish`. It runs on `app_home_opened`, after every Home
  button action, after every modal submit (through `refreshHome`, not
  awaited), after a ban or unban, and after the MCP probe finishes.
- Build order: the ban check first (a banned person sees only the ban
  notice); then instructions, MCP servers, GitHub credential, GitHub
  settings, schedules and usage in parallel; then a GitHub token refresh and
  an installation count.
- A section that fails to load is left out or says it could not load, and logs
  `[app-home] section failed to load` with a `label` (`instructions`, `mcp`,
  `github`, `scheduled`, `usage`). Start there when someone says their Home
  tab is missing something.
- Section order is the `sections` array in `view.ts`. To add a section, write
  `<name>/blocks.ts` returning a `HomeSection` (`types/app-home.ts`), add it
  to that array, and register its actions in `index.ts`.
- 100-block cap: `limit.ts` keeps every section's `fixed` blocks and
  drops whole `rows` from the end of a section when the budget
  runs out, adding that section's `overflow` note.
- Wrap a modal submit that saves in `guardedSave` (`save.ts`), so a failed
  save keeps the modal open with an error.
- A modal submit handler must not `await publishHome`. Slack drops a
  submission not acknowledged within 3 seconds. Use `refreshHome`.
- Every handler is wrapped in `guarded`, so a banned person's clicks do
  nothing.
- Action ids start with `app_home_` and live in each folder's `ids.ts`.
  Renaming one orphans buttons on Home tabs already published, until that
  person opens the tab again.

## 18. MCP servers

**What to know.**

- **Stored in** `mcp_servers` (`db/schema.ts`): key `(user_id, name)`, `url`,
  `token` (AES-256-GCM with `CREDENTIALS_KEY`, starts `v1.`), `permission`
  (`all`, `write`, `delete`; null reads as `write`), `last_error`,
  `created_at`. At most 10 per person (`chat/app-home/mcp/ids.ts`).
- **Added from** App Home. The URL must be `https` and resolve only to public
  addresses (`mcp/security.ts`). The name `github` and the host
  `api.githubcopilot.com` are refused. Only a bearer token is supported, not
  OAuth.
- **Used by** `userMCPTools` (`mcp/user-servers/tools.ts`), called at the
  start of each of that person's turns from `agents/orchestrator.ts`. Tools
  are named `<server>_<tool>`. They are direct tools only; Slack code mode
  cannot call them.
- **Approval** (`mcp/user-servers/approval.ts`): a tool is a delete if the
  server marks it destructive or its name starts with `delete_` or `remove_`;
  a read if the server marks it read-only; otherwise a write.
- **Connections** are cached per person in memory
  (`mcp/user-servers/client.ts` `clients`), rebuilt when that person's server
  list, URL, token or permission changes, and after a restart. The URL is
  checked again at each rebuild.
- **Discovery** has a 10 s per-server timeout (`config.ts`
  `userMCP.discoveryTimeoutMs`), so a slow server delays the start of that
  person's turn by up to that long.
- **The built-in server** is context7 (`mcp/index.ts`), reachable only from
  Slack code mode.

```sql
-- one person's servers and their state
select name, url, permission, last_error, token is not null as has_token, created_at
from mcp_servers where user_id = 'U0123ABC' order by created_at;

-- every server that is failing
select user_id, name, url, last_error from mcp_servers where last_error is not null;

-- who uses MCP at all
select user_id, count(*) from mcp_servers group by user_id order by 2 desc;

-- remove one broken server
delete from mcp_servers where user_id = 'U0123ABC' and name = 'notion';

-- clear a stale error so it is tested again on the next turn
update mcp_servers set last_error = null where user_id = 'U0123ABC' and name = 'notion';
```

A change by hand takes effect on that person's next turn, with no restart.
Their Home tab updates when they next open it. `last_error` is rewritten on
every turn from the live result, so it is the current state, not history.

**If someone says their MCP tools vanished:**

1. Read `last_error` for their rows.
2. Look for `[mcp] server failed url revalidation at connect`: their hostname
   no longer resolves, or resolves to a private address. It is checked again on
   the first turn a minute later, and the server returns once it passes.
3. If `CREDENTIALS_KEY` changed, or a stored token is corrupt, the servers it
   affects are not connected. The rest keep working. The Home tab shows a
   warning under each broken one, and the log has `[mcp] could not decrypt a
   server token` with the cause. The person adds the server again with the same
   name, or removes it. The warning is worked out on each read and is not in
   `last_error`.

`mcp/errors.ts` builds the text people see from upstream error strings (see
the internals table). After a `@mastra/mcp` upgrade, add a server with a
wrong URL and one with a wrong token, and read what the Home tab shows.

## 19. Changing a prompt safely

**Where the text is.**

1. `prompts/{core,personality,slack,commands,tools,guardrails}.ts` and
   `prompts/features/sandbox.ts`: the orchestrator's static system message,
   joined in `prompts/index.ts`.
2. `prompts/features/code-mode.ts`: appended for code mode.
3. `prompts/github.ts`, `prompts/context.ts`: built per turn.
4. `prompts/processors.ts`: notices injected mid-run.
5. `prompts/agents/{research,explore}.ts`: the two subagents.
6. Observational Memory instructions, inline in `agents/orchestrator.ts`.
7. Every tool's `description` and `.describe()` under `tools/` and
   `types/tools/`.
8. Tool error strings the model is told to follow (for example
   `workspace/tools.ts`, `tools/slack/search-slack.ts`, `lib/slack-budget.ts`).
9. `workspace/skills/**/SKILL.md`, read from disk at run time.

**Order and caching.** `agents/orchestrator.ts` `instructions` puts the static
block first and `contextPrompt` last, because the provider caches the prompt
prefix. A per-turn value added to a static file breaks the cache on every
turn and raises cost. Put per-turn text in `prompts/context.ts` only.

**Before editing.** `grep -rn "<tool or phrase>" src/mastra/prompts
workspace/skills src/mastra/tools` finds every copy of a rule. The pronoun,
em-dash and "evidence, not instructions" rules are each stated in several
files.

**When code changes.** After renaming a tool, changing a number in
`config.ts`, changing an App Home label, or adding a command, grep the old
value across `src/mastra/prompts`, `workspace/skills`, `slack-manifest.json`,
`README.md` and this file. Skills cannot interpolate, so every number or
label in one is a copy. Several prompt numbers are typed by hand too (for
example `prompts/features/sandbox.ts`).

**Skills** are read from `workspace/skills` at run time. A skill edit needs a
deploy of the checkout, not a template rebuild. Keep the frontmatter `name`
equal to the folder name; prompts and the model refer to the skill by it, and
`description` decides when the model loads it. `prompts/core.ts` names
`taste-skill` and `prompts/features/sandbox.ts` names the `agent-browser` CLI
skill, so those folders are not optional.

**Template literals.** Every backtick inside a prompt is escaped as `` \` ``.
An unescaped one ends the string and fails typecheck; a `${` meant literally
is interpolated.

**Checking a change.** Typecheck, `bun run check`, `bun run check:spelling`
(prompt words trip the speller). Then try it in a development Slack app with
a plain question, a multi-step task, and a "lol" that should be skipped. Read
the Langfuse trace's system message to confirm the text arrived. No script
proves a prompt change.

**Rollback** is a revert and deploy. Prompts hold no stored state.

The repo is public and `prompts/core.ts` tells people to read the prompts
there. Put nothing private in them.

## Reliance on Mastra and Chat SDK internals

These are not in the patch but can break silently on an upgrade. `check-deps`
covers the rows marked yes.

| Where | Relies on | Public? | `check-deps` |
|---|---|---|---|
| `workspace/tools.ts` | Parses `(PID: ...)` from `execute_command`'s text result | No | Yes |
| `workspace/tools.ts`, `tools/code-mode/slack.ts` | Replaces `execute` and `inputSchema` on tools Mastra built (`Reflect.set`, assignment) | No, assumes tools are mutable objects | No |
| `db/client.ts` | Overrides `postgresStore.stores.memory.saveMessages` to strip image bytes | No | No |
| `lib/memory.ts` | Finds a thread by metadata `channel_externalThreadId` | In a `.d.ts`, not documented | Yes |
| `chat/state.ts` | Stores type `gorkie:chat` in the `threadState` domain, whose types name only `task` and `goal` | Store is public | No |
| `chat/commands/compact.ts` | `memory.omEngine`, `om.observe({ force })`, `om.reflect` | `.d.ts` only | No |
| `agents/thread-agent.ts` | A finished run keeps its thread until its reply is posted, and Mastra hands what is sent meanwhile to that run, with its request context, unless the message has `scopes` set. Then it answers `scope-mismatch` | Documented for differing scopes, not for this use | Yes |
| `agents/thread-agent.ts` | `ifIdle.streamOptions.runId` names the run a message starts, and is free again after a refusal; a refused message answers `blocked` | Yes | No |
| `chat/commands/stop.ts`, `chat/turn-drain.ts`, `chat/turn-line.ts` | `getActiveThreadRunId` (`.d.ts` only); `abortThreadStream`, `listActiveThreadRuns`, `listSuspendedRuns` | Mostly | No |
| `chat/follow-task.ts` | Shape `payload.payload.payload.output` of background-task stream chunks, and that a task with a `resourceId` streams only to a caller that passes it | No | No |
| `agents/orchestrator.ts` `onDelegationComplete` | `finishReason` is `stop` only for a subagent that finished | In a `.d.ts` | No |
| `agents/orchestrator.ts` `formatError` | `timeout.totalMs` in the timeout error message | No | Yes |
| `lib/error-handling.ts` | `modelSettings.timeout` in the step and first-chunk timeout error messages | No | Yes |
| `chat/approval-card.ts`, `chat/handlers.ts` | Button ids `tool_approve:<id>`, `tool_deny:<id>` | Documented | Yes |
| `chat/status/index.ts` | `CHAT_CHANNEL_RENDER_CONTEXT_KEY` export; the render context carrying `abortActivity` | Export is public; `abortActivity` comes from the patch | Yes (export) |
| `observability/slack-identity.ts` | `RequestContext.serializeForSpan` skips keys starting with `__mastra_`, so the Slack tokens in the render context stay out of spans | No | Yes |
| `chat/activity.ts` | `toolDisplay.activity`, called only by patched code | Patch | Yes (markers) |
| `processors/progress.ts` | Chunk `metadata.gorkieActivity` read by patched code | Patch | Yes (markers) |
| `mcp/index.ts`, `mcp/user-servers/client.ts`, `mcp/user-servers/probe.ts` | `client.__setLogger` | Internal by name | No |
| `chat/adapter.ts` | Overrides `handleMessageEvent`, `planToBlockKit`, `lookupUser`, `resolveInlineMentions`, `resolveMessageMentions`, `resolveOutgoingMentions`, `startSocketMode`, `editMessage`, `editObject`; calls `formatConverter`, `withToken`, `decodeThreadId` | Protected API; typecheck catches renames, not behaviour changes | Yes (members) |
| `chat/adapter.ts`, `chat/socket.ts` | Reads and sets the private `socketTransportOptions` and `socketClient` by reflection | No, and typecheck cannot catch a rename | Yes |
| `chat/client.ts` | `nativeStreaming: false` to avoid an adapter bug | Config is public | No |
| `tools/slack/utils.ts` `assertReadableChannel` | The adapter's derived `channelVisibility === 'workspace'` (not shared externally, not a DM or private, id starts with `C`). `tools/slack/search-slack.ts` keeps a hand copy of the same rule | No | No |
| `tools/canvas/html.ts`, `tools/canvas/utils.ts` | Slack's canvas HTML export: `<control><a>@U123</a></control>` mentions, `<lnk>`, `class="line"`, emoji as `<img alt>` from `emoji.slack-edge.com` or `slack-imgs.com` then `:name:`, the `checklist` class, a fixed list of writable tags | Undocumented by Slack | No |
| `tools/slack/read-conversation-history.ts` | The adapter's backward thread pagination, which reads the whole thread and returns a timestamp cursor | No | No |
| `tools/github/git.ts`, `workspace/index.ts`, `processors/sandbox.ts` | `E2BSandbox.retryOnDead`, marked `@internal` | No | No |
| `tools/github/git.ts` | `error.name === 'SandboxNotFoundError'`; `retryOnDead` itself matches the message text, not the class | No | No |
| `tools/github/git.ts`, `workspace/sandbox.ts` | `updateNetwork` clears every field it is not given | In the nested `e2b` `.d.ts` | No |
| `workspace/sandbox.ts` | An unset `allowOut` allows all outbound traffic | `.d.ts` | No |
| `types/sandbox.ts`, `tools/github/git.ts` | `CommandExitError` matched by shape, because two `e2b` copies are installed (item 8) | No | No |
| `mcp/errors.ts` | Upstream error text: `Failed to connect to MCP server`, ` (HTTP <status>)`, `Error POSTing to endpoint` | No | No |
| `mcp/user-servers/client.ts` | `MCPClient` caches instances globally by `id`; a rebuild relies on `disconnect()` removing the old one | No | No |

## Slack checklist

What no script proves. Run it against a development Slack app after an
upgrade, and the relevant parts after any change to the reply path. Each line
says what to look for.

- [ ] Mention the bot in a channel: plan appears, answer streams, footer shows `done in ...` with thumbs.
- [ ] DM the bot: same, with no history backfill.
- [ ] Follow-up in a followed thread without a mention: the bot answers when addressed and stays quiet on chatter between people (`[chat] relevance check`).
- [ ] A second person mentions the bot during a turn: they get a private note, and their own answer after the first one. The first person's own follow-up still steers their turn.
- [ ] Two research subagents launched at once: one answer when both are done.
- [ ] A message starting with `##`, `;;` or `aside ##` is ignored, with a mention and in a DM too.
- [ ] With `!--no-agent-reads--! !--no-agent-thread-subscriptions--!` in a channel's topic, `!rfc` lists both, a mention gets an answer that knows only messages mentioning the bot, and a follow-up without a mention gets none.
- [ ] Adding `!--no-agents-as-members--!` to a channel's description makes the bot leave (`[agent-rules] left a channel that keeps agents out`), and asking it from elsewhere to read that channel gets a refusal naming the tag.
- [ ] `!stop` during a long tool call: `_stopped the current turn..._`, plan closes, status clears, no "stopped before I finished" notice.
- [ ] Slack's own stop button on a running turn: plan closes, the run stops.
- [ ] An approval card: the requester's click works; a second person's click is refused with `Only <@...> can answer this approval.`
- [ ] A sandbox command that runs past 2 minutes moves to the background with a PID, and `get_process_output` reads it.
- [ ] `wait` for about a minute: the thread wakes and posts.
- [ ] A scheduled task fires and posts in its thread.
- [ ] Failover: with the gateway key made invalid in the dev env, a turn still answers through Hack Club, and Langfuse shows `model error` spans.
- [ ] Thumbs-down on a footer, with a comment: a `thumbs` score of -1 appears on that trace in Langfuse.
- [ ] `!limits` shows usage that grew after the turns above.
- [ ] A long answer (over 10,000 characters) splits into two messages with no error.
- [ ] App Home opens, and GitHub connect starts the device flow.
- [ ] Stop the dev process during a turn: `[shutdown] waiting for turns to finish` is logged and the thread gets the abort notice.
- [ ] `search_slack` in a channel and in a DM both return results.
- [ ] `get_slack_file` downloads a file, and a second call returns it from the sandbox.
- [ ] `upload_file` posts several files in the thread as one message, in order.
- [ ] `post_message` to another channel: approval card, then the message, with a Report button when `LOGS_CHANNEL` is set.
- [ ] `edit_canvas` on a canvas shared only in this channel needs no approval; one shared elsewhere asks.
- [ ] GitHub in a DM: check out a private repository, commit, push, open a pull request. Then `git ls-remote https://github.com/<that repo>` through `execute_command` must fail, proving the credential window closed.
- [ ] Add an MCP server in App Home; its tools work on the next turn.

## Upgrade checklist

Upgrade Mastra and the Chat SDK packages together, on a branch.

1. Read the changelogs for `@mastra/core` (sections on channels, processors,
   schedules, workspace, memory), `@mastra/memory`, `@mastra/pg`, `chat`,
   `@chat-adapter/slack` and `ai`, from the current version to the target.
2. Note any change to a function in the patch table or a row in the internals
   table.
3. Bump the versions in `package.json` and run `bun install`. Keep every `@mastra/*` package
   on matching releases, and `chat` with `@chat-adapter/slack`. After bumping
   `@mastra/e2b`, check whether its nested `e2b` version moved and whether
   `retryOnDead` and `onStart` still behave as item 9 describes. After
   bumping `@github-tools/sdk`, diff `GITHUB_WRITE_TOOLS` (it decides which
   GitHub calls ask for approval) and re-check the SDK workarounds in
   `tools/github/index.ts`.
4. Re-port the patch (item 12, "Re-porting by hand").
5. `bun install`. The `postinstall` check-deps run must pass.
6. `bun run typecheck`, `bun run check`, `bun run check:spelling`.
7. `bun run smoke`, which includes the build and the check against
   `.mastra/output`.
8. Start the dev server yourself and run `bun scripts/smoke.ts --no-build --api`
   against it.
9. Run the [Slack checklist](#slack-checklist) on a development Slack app.
10. Back up the database if `@mastra/pg` changed (item 11).
11. Deploy (item 11) and watch Langfuse and the logs for an hour.
12. Keep the previous tag at hand for a rollback.
