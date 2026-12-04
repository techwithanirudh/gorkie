import {
  createGithubTools,
  createOctokit,
  type GithubTool,
  type GithubToolName,
} from '@github-tools/sdk';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { grantAllows } from '../../chat/state';
import { githubAccess, githubAccessToken } from '../../lib/github';
import { logger } from '../../lib/logger';
import {
  asksBefore,
  pullRequestRefSchema,
  updatePullRequestSchema,
} from '../../types';
import { ALLOWLIST, isWriteTool } from './allowlist';
import { checkoutTool } from './checkout';
import { handoff } from './handoff';
import { pushTool } from './push';

// Without this, the bare GitHub message ("Not Found", "Resource not accessible
// by integration") is all the model gets, and it guesses at the cause.
function explainGithubError({
  args,
  error,
  name,
}: {
  args: unknown;
  error: unknown;
  name: GithubToolName;
}): unknown {
  const status = z
    .object({ status: z.number(), message: z.string() })
    .safeParse(error).data;
  if (!status) {
    return error;
  }
  const pullRequest = pullRequestRefSchema.safeParse(args).data;
  if (
    name === 'createPullRequest' &&
    pullRequest &&
    /not accessible by integration/i.test(status.message)
  ) {
    return new Error(
      `${status.message}\n\nThe GitHub App installation lacks pull-requests write on ${pullRequest.owner}/${pullRequest.repo}; the owner must accept the App's requested permissions. The branch is pushed, so they can open the pull request themselves: https://github.com/${pullRequest.owner}/${pullRequest.repo}/compare/${pullRequest.base}...${pullRequest.head}?expand=1`,
      { cause: error }
    );
  }
  if (status.status === 404 && !isWriteTool(name)) {
    return new Error(
      `${status.message}\n\nA 404 on a repository that exists usually means it is not in the repositories this GitHub App installation covers; GitHub says "not found" rather than "forbidden". They can add it at https://github.com/settings/installations.`,
      { cause: error }
    );
  }
  return error;
}

// The SDK always sends the REST PATCH, and GitHub rejects an empty one ("Body
// should be a JSON object"), so a draft-only change goes straight to GraphQL.
async function updateDraftOnly({
  args,
  execute,
  options,
  token,
}: {
  args: unknown;
  execute: NonNullable<GithubTool['execute']>;
  options: Parameters<NonNullable<GithubTool['execute']>>[1];
  token: () => Promise<string>;
}): Promise<unknown> {
  const update = updatePullRequestSchema.parse(args);
  const { owner, repo, pullNumber, title, body, state, base, draft } = update;
  if (
    draft === undefined ||
    [title, body, state, base].some((field) => field !== undefined)
  ) {
    return execute(args, options);
  }
  const octokit = createOctokit(await token());
  const { data } = await octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  if (draft !== data.draft) {
    await octokit.graphql(
      draft
        ? 'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id } } }'
        : 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id } } }',
      { id: data.node_id }
    );
  }
  return {
    number: data.number,
    title: data.title,
    state: data.state,
    draft,
    url: data.html_url,
    base: data.base.ref,
    updatedAt: data.updated_at,
  };
}

async function runGithubTool({
  args,
  execute,
  name,
  options,
  token,
}: {
  args: unknown;
  execute: NonNullable<GithubTool['execute']>;
  name: GithubToolName;
  options: Parameters<NonNullable<GithubTool['execute']>>[1];
  token: () => Promise<string>;
}): Promise<unknown> {
  try {
    if (name === 'updatePullRequest') {
      return await updateDraftOnly({ args, execute, options, token });
    }
    const search = z.looseObject({ query: z.string() }).safeParse(args).data;
    if (
      name === 'searchIssues' &&
      search &&
      !/\b(?:is|type):(?:issue|pr|pull-request)\b/i.test(search.query)
    ) {
      return await execute(
        { ...search, query: `${search.query} is:issue` },
        options
      );
    }
    return await execute(args, options);
  } catch (error) {
    throw explainGithubError({ args, error, name });
  }
}

const githubToolId = (name: GithubToolName) =>
  `github_${name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;

export const githubToolIds = [
  ...ALLOWLIST.map(githubToolId),
  'github_checkout',
  'github_push_branch',
];

export async function githubTools({
  channelId,
  isDM,
  requestContext,
  threadId,
  userId,
}: {
  channelId: string | undefined;
  isDM: boolean;
  requestContext?: RequestContext;
  threadId: string | undefined;
  userId: string;
}): Promise<Record<string, unknown>> {
  try {
    const access = await githubAccess({ isDM, requestContext, userId });
    if (access.state !== 'connected') {
      return {};
    }
    const { direct, level } = access;

    const token = async () => {
      const fresh = await githubAccessToken(userId);
      if (!fresh) {
        throw new Error(
          'GitHub is no longer connected for this person. Ask them to sign in again from the Home tab.'
        );
      }
      return fresh;
    };
    const built = createGithubTools({ token });

    const tools: Record<string, unknown> = {};
    for (const name of ALLOWLIST) {
      // The SDK's formatter is AI SDK shaped; Mastra hands it the result alone.
      const { toModelOutput: format, execute, ...tool } = built[name];
      const id = githubToolId(name);
      if (!direct) {
        // The SDK's formatters assume a GitHub API result, and
        // listPullRequestFiles throws on a handoff message, so drop them.
        tools[id] = {
          ...tool,
          needsApproval: false,
          execute: () => handoff({ channelId, threadId, userId }),
        };
        continue;
      }
      if (!execute) {
        continue;
      }
      tools[id] = {
        ...tool,
        ...(name === 'searchIssues' && {
          description: `${tool.description} The query must say which kind: add is:issue or is:pr.`,
        }),
        execute: (args: unknown, options: Parameters<typeof execute>[1]) =>
          runGithubTool({ args, execute, name, options, token }),
        needsApproval:
          asksBefore({ kind: isWriteTool(name) ? 'write' : 'read', level }) &&
          (async () =>
            !(await grantAllows({
              everything: true,
              requestContext,
              toolName: id,
            }))),
        ...(format && {
          toModelOutput: (result: unknown) =>
            result === undefined
              ? result
              : format({ input: undefined, output: result, toolCallId: '' }),
        }),
      };
    }
    if (direct && threadId) {
      tools.github_checkout = checkoutTool({
        approval: !isDM || asksBefore({ kind: 'read', level }),
        userId,
      });
      tools.github_push_branch = pushTool({
        approval: asksBefore({ kind: 'write', level }),
        userId,
      });
    }
    return tools;
  } catch (error) {
    logger.warn('[github] failed to build tools', { error, userId });
    return {};
  }
}
