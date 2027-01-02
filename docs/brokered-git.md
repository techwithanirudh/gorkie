# Brokered git credentials in the sandbox

The sandbox holds no GitHub token. `github_checkout` and `github_push_branch` borrow one at the E2B firewall for the length of one checkout or push, which may run several git commands. A checkout of a repository known to be public borrows none. The rule injects `Authorization: Basic base64(x-access-token:TOKEN)` on egress to `github.com`, so the remote URL stays clean and nothing lands in `.git/config`.

Ported from [`vercel-labs/eve-software-factory-template`](https://github.com/vercel-labs/eve-software-factory-template) at commit `0d630a2`.

The code is `tools/github/git.ts` (`withCredential`, the credential window), `checkout.ts` and `push.ts` beside it. Paths here are relative to `src/mastra/`.

Two deliberate differences. eve clones once at template build so its checkout tool only fetches; gorkie has no bootstrap step, so `github_checkout` clones or fetches and is safe to re-run. eve serves one repository from one directory; gorkie derives `/home/user/<owner>__<repo>` (lower case) per repository.

eve's approval policies key on trusted, autonomous, and schedule callers, which gorkie has no equivalent of. A turn, including an unattended scheduled one, acts with the credential of the person behind it. Approval depends on their App Home preset, on whether the turn is in a DM, and for a checkout on whether the repository is private.

## Verified

Against `gorkie-workspace:2.0` and a real private repository:

- A clone with no `github.com` rule fails (`could not read Username`); with the rule it succeeds.
- `git push` authenticates, and `.git/config` and the sandbox environment hold no credential.
- Clearing the rule mid-run revokes access immediately.
- Re-running checkout reuses the existing clone and fetches a branch that exists only on the remote.

Git never sees the header the firewall adds: a failing clone, a `GIT_TRACE_CURL=1` run producing 3.7MB of trace, and `curl -v` all come back with nothing credential-shaped, so git output needs no scrubbing before it is quoted back.

`Bearer` returns 401 from GitHub's git endpoint, so the header must be `Basic`. Git trusts E2B's interception CA with no extra configuration, so `GIT_SSL_CAINFO` is unnecessary. `GIT_TERMINAL_PROMPT: '0'` is set in the sandbox `env` (`workspace/sandbox.ts`) so a 401 fails instead of blocking on a username prompt until the sandbox times out.

Tested with a `gho_` token from the `gh` CLI rather than a `ghu_` device-flow token. Both are user access tokens presented the same way, but worth reconfirming on the first real device-flow push.

## Residual risk

This protects the token, not the repository. While the rule is live, anything running in the sandbox can make authenticated git requests to github.com, not only the command intended. The bound is the person's own GitHub App installation. General egress stays open throughout, so repository contents can still leave, which is inherent to running an agent that installs dependencies and runs tests.

A checkout also outlives the turn in a sandbox the whole thread shares, so anyone in that thread can later read the code it pulled down.

## On Daytona

Daytona cannot add a header to a request. Its secrets replace a placeholder in requests to the hosts they allow, for as long as the sandbox runs, so a secret on the thread's sandbox would give everything in it that person's GitHub access. With `SANDBOX_PROVIDER=daytona` the thread's sandbox therefore gets no GitHub access at all, and the residual risk above does not apply.

Each checkout or push starts a second sandbox, the courier (`workspace/daytona/courier.ts`). It runs only gorkie's own git commands, can reach only `github.com`, and is deleted straight after. Even the courier holds a placeholder: the token is a Daytona secret limited to `github.com`, overwritten as soon as the work ends and deleted a few seconds later, when Daytona allows it. A secret left by a crash is deleted by the next checkout or push that runs 30 minutes or more after it was made. Until then it is stored at Daytona, and the token in it expires within 8 hours.

Git data moves between the two through the host (`tools/github/remote.ts`), up to 1 GB:

- **Checkout.** The courier mirrors the last 50 commits of the default branch and the requested branch. The thread's sandbox clones from that copy, and `origin` is then set to the GitHub URL.
- **Push.** The thread's sandbox writes its new commits to a git bundle. The courier fetches the commits they build on from GitHub, adds the bundle, and pushes. The checkout's own folder never goes to the courier, because its git settings can run programs.

A private checkout takes about 13 seconds and a push 7 to 12, mostly the courier starting.

Tested with a stand-in for GitHub inside the courier: checkout, push, a push with nothing new, a rejected push and rebase, a new branch, and a push to a fork. The secret was checked to reach an allowed host as the real value and to read as a placeholder inside the courier. Not yet tested with a real GitHub token.
