import { createTool } from '@mastra/core/tools';
import { sh } from '../../lib/utils';
import { branchSchema, repositorySchema } from '../../types';
import { input } from '../../types/tools/index';
import { requireSandbox } from '../../workspace';
import { clonePath, git, withCredential } from './git';

export const pushTool = ({
  approval,
  userId,
}: {
  approval: boolean;
  userId: string;
}) =>
  createTool({
    id: 'github_push_branch',
    transform: { display: { input: () => ({ summary: 'pushing a branch' }) } },
    description:
      'Push a committed branch of a sandbox checkout to GitHub. The branch must already exist locally with the work committed; the default branch, main and master are refused. Then open the pull request with github_create_pull_request.',
    requireApproval: approval,
    inputSchema: input({
      repository: repositorySchema.describe(
        'Where to push, as "owner/repo". Usually the repo you checked out.'
      ),
      checkout: repositorySchema
        .optional()
        .describe(
          'The checked-out repo that holds this branch, when it differs from `repository`. Defaults to `repository`.'
        ),
      branch: branchSchema
        .refine(
          (value) => value !== 'main' && value !== 'master',
          'Direct pushes to main and master are not allowed. Push a feature branch and open a pull request.'
        )
        .describe('Local branch to push.'),
    }),
    execute: async ({ repository, branch, checkout }, context) => {
      const sandbox = await requireSandbox(context.requestContext);
      const path = clonePath(checkout ?? repository);
      const remote = `https://github.com/${repository}.git`;

      const missing = await git({
        command: `if [ ! -d ${sh(`${path}/.git`)} ]; then echo checkout; elif ! git -C ${sh(path)} rev-parse --verify --quiet ${sh(`refs/heads/${branch}`)} >/dev/null; then echo branch; fi`,
        sandbox,
      });
      if (missing === 'checkout') {
        throw new Error(
          `There is no checkout of ${checkout ?? repository} in the sandbox (it may have expired). Run github_checkout first, then redo the commit.`
        );
      }
      if (missing === 'branch') {
        throw new Error(
          `There is no local branch ${branch} in ${path}. Create it and commit there first (git checkout -b ${sh(branch)}), then push.`
        );
      }

      const push = () =>
        git({
          command: `git push ${sh(remote)} ${sh(`refs/heads/${branch}:refs/heads/${branch}`)}`,
          cwd: path,
          sandbox,
        });
      return await withCredential({
        operation: async () => {
          const head = await git({
            command: `git ls-remote --symref ${sh(remote)} HEAD`,
            sandbox,
          });
          if (head.startsWith(`ref: refs/heads/${branch}\t`)) {
            throw new Error(
              `${branch} is the default branch of ${repository}, and direct pushes to it are not allowed. Push a feature branch and open a pull request.`
            );
          }
          try {
            await push();
          } catch (error) {
            const message = error instanceof Error ? error.message : `${error}`;
            // The output also holds the branch and repository names, so these
            // match text with a space or bracket, which no name can contain.
            // github_checkout clones with --depth 50, and git refuses a push
            // whose history bottoms out at that boundary.
            if (/shallow update not allowed/i.test(message)) {
              await git({
                command: 'git fetch --unshallow',
                cwd: path,
                sandbox,
              });
              await push();
            } else if (/refusing to allow .*workflow/i.test(message)) {
              const file = /`?(\.github\/workflows\/[^`\s]+)`?/.exec(
                message
              )?.[1];
              throw new Error(
                `${message}\n\nGitHub refused the push because the branch changes a workflow file${file ? ` (${file})` : ''}, and this GitHub App is not allowed to edit workflows. Take that change out of the branch and push again, or hand the workflow change to them to push themselves.`,
                { cause: error }
              );
            } else if (message.includes('[rejected]')) {
              // Fetched here because outside the credential window a private
              // repo cannot be fetched at all.
              await git({
                command: `git fetch ${sh(remote)} ${sh(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)}`,
                cwd: path,
                sandbox,
              });
              throw new Error(
                `${message}\n\n${branch} on GitHub has commits this local branch lacks. They are now fetched to origin/${branch}: rebase onto it (git rebase ${sh(`origin/${branch}`)}), resolve any conflicts, and push again.`,
                { cause: error }
              );
            } else if (/error: 403|Permission to .* denied/i.test(message)) {
              throw new Error(
                `${message}\n\nThe account or the GitHub App installation has no write access to ${repository}. The commit is still in the sandbox. Say so, and offer to hand over the patch or have them add the repository to the App installation at https://github.com/settings/installations.`,
                { cause: error }
              );
            } else {
              throw error;
            }
          }
          return {
            branch,
            sha: await git({
              command: `git rev-parse ${sh(`refs/heads/${branch}`)}`,
              cwd: path,
              sandbox,
            }),
          };
        },
        sandbox,
        userId,
      });
    },
  });
