import type { Message, Thread } from 'chat';
import { logger } from '../../lib/logger';
import type { CommandHandler, SharedCommand } from '../../types';
import { rawText, withoutLeadingMentions } from '../message';
import { ban, bans, unban } from '../moderation/commands';
import { notify } from '../notify';
import { compact } from './compact';
import { connections } from './connections';
import { help } from './help';
import { limits } from './limits';
import { rfc } from './rfc';
import { stop } from './stop';

export const threadCommands = new Map<string, CommandHandler>(
  Object.entries({ compact, stop })
);

const sharedCommands = new Map<string, SharedCommand>(
  Object.entries({
    ban,
    bans,
    connections,
    help,
    limits,
    mcps: connections,
    rfc,
    unban,
  })
);

export async function runShared({
  name,
  ...options
}: Parameters<SharedCommand>[0] & { name: string }): Promise<
  string | undefined
> {
  try {
    return await sharedCommands.get(name)?.(options);
  } catch (error) {
    logger.error('[commands] command failed', {
      error,
      name,
      userId: options.userId,
    });
    return 'something went wrong running that. try again in a minute.';
  }
}

export async function handleCommand({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): Promise<boolean> {
  const body = withoutLeadingMentions(rawText(message)).trim();
  const [, name = '', args = ''] = body.match(/^!(\w+)\b\s*(.*)$/is) ?? [];
  const threadCommand = threadCommands.get(name.toLowerCase());
  if (threadCommand) {
    await threadCommand({ message, thread });
    return true;
  }
  const text = await runShared({
    args,
    channelId: thread.channelId,
    isDM: thread.isDM,
    name: name.toLowerCase(),
    prefix: '!',
    userId: message.author.userId,
  });
  if (text === undefined) {
    return false;
  }
  await notify({
    messageId: message.id,
    text,
    thread,
    user: message.author,
  });
  return true;
}
