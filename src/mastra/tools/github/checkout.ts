import { createTool } from '@mastra/core/tools';
import { githubAccessToken } from '../../lib/github';
import { repoAccess } from '../../lib/github/api';
import { sh } from '../../lib/utils';
import { branchSchema, type RepoPush, repositorySchema } from '../../types';
import { input } from '../../types/tools/index';
import { requireSandbox } from '../../workspace';
import { clonePath, git } from './git';
import { githubUrl, withCloneRemote } from './remote';

async function checkoutAccess({
  repository,
  userId,
}: {
  repository: string;
  userId: string;
}): Promise<{ private: boolean; push: RepoPush }> {
  const token = await githubAccessToken(userId);
  const access = token ? await repoAccess({ repository, token }) : undefined;
  if (!access || 'error' in access) {
    return { private: true, push: 'unknown' };
  }
  return access;
}

export const checkoutTool = ({
  approval,
  userId,
}: {
  approval: boolean;
  userId: string;
}) =>
  createTool({
    id: 'github_checkout',
    transform: {
      display: { input: () => ({ summary: 'checking out a repository' }) },
    },
    description:
      'Clone a repository into the sandbox and check out a branch, so you can build, test, and edit across many files. Required before github_push_branch: pushing needs the repo present in the sandbox first. Safe to run again.',
    requireApproval: approval
      ? async ({ repository }) =>
          (await checkoutAccess({ repository, userId })).private
      : false,
    inputSchema: input({
      repository: repositorySchema.describe(
        'Repository to check out, as "owner/repo".'
      ),
      branch: branchSchema
        .optional()
        .describe(
          'Branch to work on. A branch already in the sandbox is checked out as is, keeping unpushed commits; one on GitHub is fetched; a new name is created from the default branch. Omit for the default branch, updated when nothing local is in the way.'
        ),
    }),
    execute: async ({ repository, branch }, context) => {
      const sandbox = await requireSandbox(context.requestContext);
      const path = clonePath(repository);

      const access = await checkoutAccess({ repository, userId });

      const clone = async (remote: string) => {
        await git({
          // Not blobless: later git ops would lazy-fetch blobs from GitHub, which
          // the thread's sandbox cannot do for a private repo.
          command: `test -d ${sh(`${path}/.git`)} || git clone --depth 50 ${sh(remote)} ${sh(path)}`,
          sandbox,
        });
        // origin/HEAD is unreliable in a reused or shallow clone, so the
        // default branch is asked of the remote each time.
        const fetchDefault = `default=$(git ls-remote --symref ${sh(remote)} HEAD | awk '/^ref:/ { sub("refs/heads/", "", $2); print $2 }') && [ -n "$default" ] && git fetch --update-shallow ${sh(remote)} "$default"`;
        // Exit 2 from ls-remote --exit-code means the branch is not on the
        // remote; anything else is a real failure and must not read as "new".
        const command = branch
          ? `b=${sh(branch)}
if git rev-parse --verify --quiet "refs/heads/$b" >/dev/null; then git checkout "$b" && echo local; exit; fi
git ls-remote --exit-code ${sh(remote)} "refs/heads/$b" >/dev/null; s=$?
if [ $s -eq 0 ]; then git fetch --update-shallow ${sh(remote)} "$b" && git checkout -b "$b" FETCH_HEAD && echo fetched
elif [ $s -eq 2 ]; then ${fetchDefault} && git checkout -b "$b" FETCH_HEAD && echo created
else exit $s; fi`
          : `${fetchDefault} && { git branch "$default" FETCH_HEAD 2>/dev/null; git checkout "$default" >/dev/null; } && { git merge --ff-only --quiet FETCH_HEAD || echo kept; }`;
        const source = await git({ command, cwd: path, sandbox });
        return {
          source,
          sha: await git({ command: 'git rev-parse HEAD', cwd: path, sandbox }),
        };
      };

      const { source, sha } = access.private
        ? await withCloneRemote({
            branch,
            operation: clone,
            repository,
            sandbox,
            userId,
          })
        : await clone(githubUrl(repository));

      return {
        path,
        sha,
        note: `Edit files in the sandbox under ${path}.${
          source === 'created'
            ? ` ${branch} did not exist, so it was created from the default branch.`
            : ''
        }${
          source === 'kept'
            ? ' The default branch here has commits or edits that conflict with the latest on GitHub, so it was left as it was and may be behind. The latest is at FETCH_HEAD.'
            : ''
        } ${
          {
            allowed:
              'You can push to this repo: github_push_branch to push a branch, then github_create_pull_request. No API tool writes files or branches, and you cannot touch a default branch.',
            denied:
              'This account has no push access to this repo. You can read and open issues here, but not push changes. Say so rather than attempting a push that will fail.',
            'not-installed':
              'This account can push here, but the GitHub App is not installed on this repo, so a push will fail. Say so, and offer to hand over the patch or have them add the repo at https://github.com/settings/installations.',
            unknown:
              'GitHub did not answer the check for push access, so it is not known whether this account can push here. Run github_checkout again before relying on it.',
          }[access.push]
        }`,
      };
    },
  });
