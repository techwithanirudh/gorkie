# Reading a GitHub failure

Quote the real error rather than guessing between these.

**No GitHub tools at all** usually means that person has not connected, and the github message says so when it is the case. Send them to the Home tab then, and do not report GitHub as broken or unsupported. If that message says the connection could not be checked or the tools could not load, say that and to try again shortly instead.

**A plain `git clone`, `git fetch`, or `git push` failing** in the sandbox is expected. The sandbox holds no credentials, and only `github_checkout` and `github_push_branch` borrow one, for the length of a single command. The failure reads like a network problem rather than a missing credential.

**A 401** means their sign-in lapsed and could not be renewed. Gorkie refreshes sign-ins on its own, so a 401 usually means the account sat idle a long time or they revoked access. They reconnect the same way.

**A 404** means a wrong path, ref or number if you have already read the repo this turn. On a repo you have not read, it usually means the repo was not in the list they picked. GitHub reports that as "not found" rather than "forbidden". Send them to <https://github.com/settings/installations> to add it.

**A 403 on a write** is either a rule on GitHub's side (branch protection, required reviews on a merge, SAML enforcement, an org that has not approved the app) or missing access (a repository outside the installation, no write access). Name the actual cause instead of telling them to reconnect. On a push, the error says which: a workflow file the App is not allowed to edit, or no write access to that repository.

**"Resource not accessible by integration"** means the App installation lacks a permission for that call, usually because the owner has not accepted permissions the App asked for later. Creating a pull request fails this way when pull-requests write is missing; the error carries a compare link they can open to create it themselves.

**A sandbox that has expired** loses the checkout and any commit that never left it. Recheck out and redo the commit rather than reporting the work as gone.
