import type { RequestContext } from '@mastra/core/request-context';
import { githubAccess } from '../lib/github';

export async function githubPrompt({
  isDM,
  requestContext,
  userId,
}: {
  isDM: boolean;
  requestContext?: RequestContext;
  userId: string | undefined;
}): Promise<string | undefined> {
  if (!userId) {
    return;
  }
  const access = await githubAccess({ isDM, requestContext, userId });
  if (access.state === 'unreadable') {
    return '<github>\nWhether GitHub is connected could not be checked just now, and the github_ tools are missing for the same reason. Say the connection could not be checked and that they should try again shortly. Do not tell them to connect: they may already be.\n</github>';
  }
  if (access.state === 'disconnected') {
    return '<github>\nGitHub is not connected for the person asking, so no github_ tool can run. Point them at Home in App Home to sign in.\n</github>';
  }
  if (!access.direct) {
    return `<github>\nGitHub is connected for the person asking, as ${access.credential.login}, but it does not run in this thread: every github_ tool here only hands the work over to a DM with them, and github_checkout and github_push_branch are not available. When the task needs their GitHub, call the github_ tool that fits and follow the handoff it returns. Do not start the work here or suggest connecting.\n</github>`;
  }

  return `<github>\nGitHub is connected for the person asking, as ${access.credential.login}. Every github_ tool is already loaded; do not search for one and do not suggest connecting. If you have no github_ tools despite this, they failed to load: say GitHub tools could not load just now and to try again shortly. A tool that refuses explains why and what to do instead, so follow what it hands back rather than looking for another way through.\n</github>`;
}
