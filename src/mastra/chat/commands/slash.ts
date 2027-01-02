import type { SlashCommandChannelHandler } from '@mastra/core/channels';
import { logger } from '../../lib/logger';
import { slashCommandRawSchema } from '../../types';
import { commandList } from './help';
import { runShared, threadCommands } from './index';

async function reply({
  raw,
  text,
}: {
  raw: unknown;
  text: string;
}): Promise<void> {
  const parsed = slashCommandRawSchema.safeParse(raw);
  if (!parsed.success) {
    logger.warn('[commands] slash command had no response_url');
    return;
  }
  // response_url reaches the invoker privately in any conversation, including
  // ones the bot is not in, which chat.postEphemeral cannot.
  try {
    const { ok, status } = await fetch(parsed.data.response_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ response_type: 'ephemeral', text }),
    });
    if (!ok) {
      throw new Error(`Slack answered ${status}.`);
    }
  } catch (error) {
    logger.warn('[commands] could not answer the slash command', { error });
  }
}

export const onSlashCommand: SlashCommandChannelHandler = async (event) => {
  const { userId } = event.user;
  const [, word = '', args = ''] =
    event.text.trim().match(/^(\S*)\s*(.*)$/s) ?? [];
  const name = word.toLowerCase() || 'help';
  const answer = await runShared({
    args,
    channelId: event.channel.id,
    isDM: event.channel.isDM,
    name,
    prefix: `${event.command} `,
    userId,
  });
  const fallback = threadCommands.has(name)
    ? `\`!${name}\` acts on a thread, so type it as a message in the thread instead.`
    : `\`${event.command} ${word}\` isn't a valid command. Here's what you can use:\n\n${commandList(userId)}`;
  await reply({ raw: event.raw, text: answer ?? fallback });
};
