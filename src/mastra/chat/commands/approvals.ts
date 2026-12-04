import type { Thread } from 'chat';
import { userMCPTools } from '../../mcp/user-servers';
import { githubToolIds } from '../../tools/github';
import type { CommandHandler } from '../../types';
import { notify } from '../notify';
import {
  everyTool,
  grantApproval,
  liveGrants,
  setThreadState,
  threadState,
} from '../state';

const everythingCovers =
  'everything except MCP deletes, MCP servers set to ask before every tool, `github_push_branch`, and `post_message` anywhere but this thread or your DMs. Name one of those with `!approvals allow <tool>` to skip it too.';

const usage =
  '`!approvals` lists what you allowed in this thread, `!approvals allow <tool>` or `!approvals allow all` skips the approval card for you here, `!approvals reset` clears it.';

async function list({
  thread,
  userId,
}: {
  thread: Thread;
  userId: string;
}): Promise<string> {
  const grants = Object.entries(
    liveGrants({ state: await threadState(thread), userId })
  );
  if (grants.length === 0) {
    return `You haven't allowed anything in this thread, so every approval card still asks you. ${usage}`;
  }
  const lines = grants.map(
    ([tool, until]) =>
      `• ${tool === everyTool ? `everything: ${everythingCovers}` : `\`${tool}\``} (until <!date^${Math.floor(until / 1000)}^{date_short_pretty} {time}|${new Date(until).toISOString()}>)`
  );
  return `In this thread these run without asking you:\n${lines.join('\n')}\n\`!approvals reset\` clears them.`;
}

async function allow({
  name,
  thread,
  userId,
}: {
  name: string;
  thread: Thread;
  userId: string;
}): Promise<string> {
  if (name.toLowerCase() === 'all') {
    await grantApproval({ thread, tool: everyTool, userId });
    return `Done. For the next 24 hours in this thread, I skip the approval card for you on ${everythingCovers}`;
  }
  const tools = [
    'post_message',
    'edit_canvas',
    'update_canvas_table',
    ...githubToolIds,
    ...Object.keys(await userMCPTools({ userId })),
  ];
  if (!tools.includes(name)) {
    return `\`${name || ' '}\` isn't a tool that asks for approval. Pick one of: ${tools.map((tool) => `\`${tool}\``).join(', ')}, or \`all\`.`;
  }
  await grantApproval({ thread, tool: name, userId });
  return `Done. For the next 24 hours in this thread, \`${name}\` runs without asking you. Nobody else's calls are affected.`;
}

async function reply({
  args,
  thread,
  userId,
}: {
  args: string;
  thread: Thread;
  userId: string;
}): Promise<string> {
  const [verb = '', name = ''] = args.trim().split(/\s+/);
  switch (verb.toLowerCase()) {
    case '':
    case 'list':
      return await list({ thread, userId });
    case 'allow':
      return await allow({ name, thread, userId });
    case 'reset': {
      const state = await threadState(thread);
      await setThreadState({
        thread,
        patch: { approvalGrants: { ...state?.approvalGrants, [userId]: {} } },
      });
      return 'Cleared. Every approval card in this thread asks you again.';
    }
    default:
      return usage;
  }
}

// Only a typed command changes grants, never a tool, so text the model reads
// cannot switch approvals off.
export const approvals: CommandHandler = async ({ args, message, thread }) => {
  const text = await reply({ args, thread, userId: message.author.userId });
  await notify({ messageId: message.id, text, thread, user: message.author });
};
