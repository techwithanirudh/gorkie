import type { ChannelContext as MastraChannelContext } from '@mastra/core/channels';
import { z } from 'zod';

export type ChannelContext = Partial<MastraChannelContext>;

export const membersPageSchema = z.looseObject({
  members: z.array(z.string()).optional(),
});

export const slackErrorSchema = z.looseObject({
  data: z.looseObject({ error: z.string().optional() }).optional(),
});

export const slackRawTextSchema = z.looseObject({ text: z.string() });
