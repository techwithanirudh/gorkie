# Brokered git credentials in the sandbox

The thread's sandbox never gets GitHub access. Daytona cannot add a header to a request. Its secrets replace a placeholder in requests to the hosts they allow, for as long as the sandbox runs, so a secret on the thread's sandbox would give everything in it that person's GitHub access.

Each checkout or push starts a second sandbox instead, the courier (`workspace/daytona/courier.ts`). It runs only gorkie's own git commands, can reach only `github.com`, and is deleted straight after. Even the courier holds a placeholder: the token is a Daytona secret limited to `github.com`, overwritten as soon as the work ends and deleted a few seconds later, when Daytona allows it. A secret left by a crash is deleted by the next checkout or push that runs 30 minutes or more after it was made. Until then it is stored at Daytona, and the token in it expires within 8 hours.

Git data moves between the two through the host (`tools/github/remote.ts`), up to 1 GB:

- **Checkout.** The courier mirrors the last 50 commits of the default branch and the requested branch. The thread's sandbox clones from that copy, and `origin` is then set to the GitHub URL.
- **Push.** The thread's sandbox writes its new commits to a git bundle. The courier fetches the commits they build on from GitHub, adds the bundle, and pushes. The checkout's own folder never goes to the courier, because its git settings can run programs.

A private checkout takes about 13 seconds and a push 7 to 12, mostly the courier starting.

Tested with a stand-in for GitHub inside the courier: checkout, push, a push with nothing new, a rejected push and rebase, a new branch, and a push to a fork. The secret was checked to reach an allowed host as the real value and to read as a placeholder inside the courier. Not yet tested with a real GitHub token.

Paths here are relative to `src/mastra/`.

`github_checkout` clones or fetches and is safe to re-run. Each repository has its own folder, `/home/user/<owner>__<repo>` in lower case (`clonePath` in `tools/github/git.ts`).

A turn, including an unattended scheduled one, acts with the credential of the person behind it. Approval depends on their App Home preset, on whether the turn is in a DM, and for a checkout on whether the repository is private.

`GIT_TERMINAL_PROMPT: '0'` is set in the sandbox `env` (`workspace/sandbox.ts`) so a 401 fails instead of blocking on a username prompt until the sandbox times out.

## Residual risk

This protects the token, not the repository. A checkout outlives the turn in a sandbox the whole thread shares, so anyone in that thread can later read the code it pulled down. Outbound traffic from that sandbox is open, so the code can also leave, which is inherent to running an agent that installs dependencies and runs tests.
