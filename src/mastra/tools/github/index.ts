import {
  createGithubTools,
  createOctokit,
  GITHUB_WRITE_TOOLS,
  type GithubTool,
  type GithubToolName,
} from '@github-tools/sdk';
import type { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { asksBefore } from '../../lib/approval';
import { githubAccess, githubAccessToken } from '../../lib/github';
import { rawId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import { checkoutTool } from './checkout';
import { pushTool } from './push';

// Which GitHub tools gorkie exposes: a security boundary, so an explicit
// reviewed list, not an SDK preset that could gain tools on a bump. Read/write
// is derived from the SDK at the call site.
const ALLOWLIST: GithubToolName[] = [
  'addAssignees',
  'addIssueComment',
  'addLabels',
  'addPullRequestComment',
  'closeIssue',
  'compareCommits',
  'createIssue',
  'createPullRequest',
  'getCiFailureContext',
  'getCommit',
  'getFileContent',
  'getIssueContext',
  'getPullRequestContext',
  'getRepository',
  'getRepositoryTree',
  'listBranches',
  'listCheckRuns',
  'listCommits',
  'listIssueComments',
  'listIssues',
  'listLabels',
  'listPullRequestFiles',
  'listPullRequestReviews',
  'listPullRequests',
  'removeAssignees',
  'removeLabel',
  'requestReviewers',
  'searchCode',
  'searchIssues',
  'searchRepositories',
  'updateIssue',
  'updatePullRequest',
];

const pullRequestRefSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  base: z.string(),
  head: z.string(),
});

const updatePullRequestSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  pullNumber: z.number(),
  title: z.string().optional(),
  body: z.string().optional(),
  state: z.string().optional(),
  base: z.string().optional(),
  draft: z.boolean().optional(),
});

type Execute = NonNullable<GithubTool['execute']>;

async function call({
  args,
  execute,
  name,
  options,
  token,
}: {
  args: unknown;
  execute: Execute;
  name: GithubToolName;
  options: Parameters<Execute>[1];
  token: () => Promise<string>;
}): Promise<unknown> {
  if (name === 'updatePullRequest') {
    const { owner, repo, pullNumber, draft, ...fields } =
      updatePullRequestSchema.parse(args);
    // The SDK always sends the REST PATCH, and GitHub rejects an empty one
    // ("Body should be a JSON object"), so a draft-only change goes to GraphQL.
    if (
      draft !== undefined &&
      Object.values(fields).every((field) => field === undefined)
    ) {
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
}

// Without this, the bare GitHub message ("Not Found", "Resource not accessible
// by integration") is all the model gets, and it guesses at the cause.
function explain({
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
  const pullRequest = pullRequestRefSchema.safeParse(args).data;
  if (
    name === 'createPullRequest' &&
    status &&
    pullRequest &&
    /not accessible by integration/i.test(status.message)
  ) {
    return new Error(
      `${status.message}\n\nThe GitHub App installation lacks pull-requests write on ${pullRequest.owner}/${pullRequest.repo}; the owner must accept the App's requested permissions. The branch is pushed, so they can open the pull request themselves: https://github.com/${pullRequest.owner}/${pullRequest.repo}/compare/${pullRequest.base}...${pullRequest.head}?expand=1`,
      { cause: error }
    );
  }
  if (status?.status === 404 && !(name in GITHUB_WRITE_TOOLS)) {
    return new Error(
      `${status.message}\n\nA 404 on a repository that exists usually means it is not in the repositories this GitHub App installation covers; GitHub says "not found" rather than "forbidden". They can add it at https://github.com/settings/installations.`,
      { cause: error }
    );
  }
  return error;
}

async function handoff({
  channelId,
  threadId,
  userId,
}: {
  channelId: string | undefined;
  threadId: string | undefined;
  userId: string;
}): Promise<{ message: string }> {
  let link: string | undefined;
  if (channelId && threadId) {
    try {
      const { threadTs } = slack.decodeThreadId(threadId);
      link = (
        await slack.webClient.chat.getPermalink({
          channel: rawId(channelId),
          message_ts: threadTs,
        })
      ).permalink;
    } catch (error) {
      logger.debug('[github] could not resolve a thread permalink', { error });
    }
  }

  return {
    message: `\
GitHub tools stay out of shared threads. A thread is shared, and the account they would act on belongs to one person, so the work moves to a DM with them.

Read this thread and find the task being asked for. DM it to <@${userId}> in this shape, and ask them to reply there when they are ready for you to start, or to correct the task first. The work continues in that DM, where these tools run normally:

${[
  'Task:',
  '<the task, as you understand it from this thread>',
  channelId ? `Channel: <#${rawId(channelId)}>` : undefined,
  link ? `Thread: ${link}` : undefined,
]
  .filter(Boolean)
  .join('\n')}`,
  };
}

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
    const { route } = access;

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
      const id = `github_${name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
      if (route.kind === 'handoff') {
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
        execute: (args: unknown, options: Parameters<Execute>[1]) =>
          call({ args, execute, name, options, token }).catch(
            (error: unknown) => {
              throw explain({ args, error, name });
            }
          ),
        needsApproval: asksBefore({
          kind: name in GITHUB_WRITE_TOOLS ? 'write' : 'read',
          level: route.level,
        }),
        ...(format && {
          toModelOutput: (result: unknown) =>
            result === undefined
              ? result
              : format({ input: undefined, output: result, toolCallId: '' }),
        }),
      };
    }
    if (route.kind === 'direct' && threadId) {
      Object.assign(tools, {
        github_checkout: checkoutTool({
          approval: !isDM || asksBefore({ kind: 'read', level: route.level }),
          userId,
        }),
        github_push_branch: pushTool({
          approval: asksBefore({ kind: 'write', level: route.level }),
          userId,
        }),
      });
    }
    return tools;
  } catch (error) {
    logger.warn('[github] failed to build tools', { error, userId });
    return {};
  }
}
