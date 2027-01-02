import type { Message, Thread } from 'chat';
import { z } from 'zod';

export type CommandHandler = (options: {
  message: Message;
  thread: Thread;
}) => Promise<void>;

export type SharedCommand = (options: {
  args: string;
  channelId: string;
  isDM: boolean;
  prefix: string;
  userId: string;
}) => Promise<string>;

export const slashCommandRawSchema = z.looseObject({
  response_url: z.url({ hostname: /^hooks\.slack\.com$/ }),
});
