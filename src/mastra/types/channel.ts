import type { ChannelContext as MastraChannelContext } from '@mastra/core/channels';
import { z } from 'zod';

export type ChannelContext = Partial<MastraChannelContext> & {
  waitedMessageId?: string;
};

export const channelContextSchema = z.looseObject({
  botUserId: z.string().optional(),
  channelId: z.string().optional(),
  eventType: z.string().optional(),
  isDM: z.boolean().optional(),
  messageId: z.string().optional(),
  // Set only by the wait tool: the message a resumed turn is still answering.
  waitedMessageId: z.string().optional(),
  threadId: z.string().optional(),
  userId: z.string().optional(),
  userName: z.string().optional(),
});

export const membersPageSchema = z.looseObject({
  members: z.array(z.string()).optional(),
});

// What the Slack adapter keeps in a channel's metadata.
export const channelTextSchema = z.looseObject({
  purpose: z.string().optional(),
  topic: z.string().optional(),
});

export const slackErrorSchema = z.looseObject({
  data: z.looseObject({ error: z.string().optional() }).optional(),
});

export const slackRawTextSchema = z.looseObject({ text: z.string() });

export interface SlackId {
  channel: string | undefined;
  // The thread root, when a reply's permalink names it.
  threadTs?: string;
  ts: string | undefined;
}
