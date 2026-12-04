import { createTool } from '@mastra/core/tools';
import { grantAllows } from '../../chat/state';
import { githubAccessToken } from '../../lib/github';
import { repoAccess } from '../../lib/github/api';
import { sh } from '../../lib/utils';
import { branchSchema, type RepoPush, repositorySchema } from '../../types';
import { input } from '../../types/tools/index';
import { requireSandbox } from '../../workspace';
import { clonePath, git, withCredential } from './git';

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
    return { private: true, push: 'denied' };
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
      ? async ({ repository }, ctx) =>
          !(await grantAllows({
            everything: true,
            requestContext: ctx?.requestContext,
            toolName: 'github_checkout',
          })) && (await checkoutAccess({ repository, userId })).private
      : false,
    inputSchema: input({
      repository: repositorySchema.describe(
        'Repository to check out, as "owner/repo".'
      ),
      branch: branchSchema
        .optional()
        .describe(
          'Branch to work on. A branch already in the sandbox is checked out as is, keeping unpushed commits; one on GitHub is fetched; a new name is created from the default branch. Omit for the default branch.'
        ),
    }),
    execute: async ({ repository, branch }, context) => {
      const sandbox = await requireSandbox(context.requestContext);
      const path = clonePath(repository);
      const remote = `https://github.com/${repository}.git`;

      const access = await checkoutAccess({ repository, userId });

      const clone = async () => {
        await git({
          // Not blobless: later git ops would lazy-fetch blobs outside the
          // credential window, which fails on a private repo.
          command: `test -d ${sh(`${path}/.git`)} || git clone --depth 50 ${sh(remote)} ${sh(path)}`,
          sandbox,
        });
        // origin/HEAD is unreliable in a reused or shallow clone, so the
        // default branch is asked of the remote each time.
        const fetchDefault = `default=$(git ls-remote --symref ${sh(remote)} HEAD | awk '/^ref:/ { sub("refs/heads/", "", $2); print $2 }') && [ -n "$default" ] && git fetch ${sh(remote)} "$default"`;
        // Exit 2 from ls-remote --exit-code means the branch is not on the
        // remote; anything else is a real failure and must not read as "new".
        const command = branch
          ? `b=${sh(branch)}
if git rev-parse --verify --quiet "refs/heads/$b" >/dev/null; then git checkout "$b" && echo local; exit; fi
git ls-remote --exit-code ${sh(remote)} "refs/heads/$b" >/dev/null; s=$?
if [ $s -eq 0 ]; then git fetch ${sh(remote)} "$b" && git checkout -b "$b" FETCH_HEAD && echo fetched
elif [ $s -eq 2 ]; then ${fetchDefault} && git checkout -b "$b" FETCH_HEAD && echo created
else exit $s; fi`
          : `${fetchDefault} && git checkout -B "$default" FETCH_HEAD`;
        const source = await git({ command, cwd: path, sandbox });
        return {
          created: source === 'created',
          sha: await git({ command: 'git rev-parse HEAD', cwd: path, sandbox }),
        };
      };

      const { created, sha } = access.private
        ? await withCredential({ operation: clone, sandbox, userId })
        : await clone();

      return {
        path,
        sha,
        note: `Edit files in the sandbox under ${path}.${
          created && branch
            ? ` ${branch} did not exist, so it was created from the default branch.`
            : ''
        } ${
          {
            allowed:
              'You can push to this repo: github_push_branch to push a branch, then github_create_pull_request. No API tool writes files or branches, and you cannot touch a default branch.',
            denied:
              'This account has no push access to this repo. You can read and open issues here, but not push changes. Say so rather than attempting a push that will fail.',
            'not-installed':
              'This account can push here, but the GitHub App is not installed on this repo, so a push will fail. Say so, and offer to hand over the patch or have them add the repo at https://github.com/settings/installations.',
          }[access.push]
        }`,
      };
    },
  });
