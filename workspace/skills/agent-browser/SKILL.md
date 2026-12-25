---
name: agent-browser
description: Browse and test websites with the agent-browser CLI in the sandbox. Use when a task needs a real browser, such as opening a web page, clicking through it, filling in a form, taking a screenshot, scraping a page that needs JavaScript, or testing and QA of a web app.
---

# agent-browser

The CLI is preinstalled and serves its own usage guide, always matching the installed version. Load it before running any `agent-browser` command:

```bash
agent-browser skills get core             # start here: workflows, common patterns, troubleshooting
agent-browser skills get core --full      # include full command reference and templates
```

Run `agent-browser skills list` to see the other guides, such as `dogfood` for exploratory testing and QA.

## Show the work

- That guide discourages screenshots nobody asked for. Here, still send them with `upload_file`, several in one call, for key steps and for before and after submitting a form, a payment or a deletion.
- When the task is a multi-step flow the user will want to trust or replay, record the session (agent-browser supports video recording) and upload the recording.

## Known bug: hung sessions

**Symptom**: `agent-browser open` or `agent-browser close` hangs and times out with no output at all, and a *new* `--session` name doesn't help: every subsequent agent-browser call hangs too, not just the one session.

**Cause**: the agent-browser daemon can get wedged, either by a crashed/frozen Chrome child that never gets reaped, or by a command that got killed mid-flight (e.g. by this sandbox's own `execute_command` timeout) without the daemon handling the cancellation cleanly. Once wedged, the daemon hangs on *every* call regardless of session name, because sessions share one daemon.

**Do not** just retry with a different `--session` name, that never fixes a wedged daemon and only burns turns (this has happened repeatedly and wasted a lot of time). Instead, the moment a second consecutive hang happens on the same task:

```bash
pkill -9 agent-browser; pkill -9 chrome    # no -f: it would match and kill this shell too
find ~/.agent-browser -maxdepth 1 \( -name '*.sock' -o -name '*.pid' \) -delete 2>/dev/null
```

Then retry once with a fresh session. If it hangs again, stop and report it instead of looping.

This sandbox also **persists across turns in the thread**, so a session left open (never `close`d) can carry a live Chrome process into the next turn and cause this same hang later. Always `agent-browser close --session <name>` when you're done with a session, not just when you hit an error.
