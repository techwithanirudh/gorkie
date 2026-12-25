import { z } from 'zod';
import { chatChannelId } from '../../lib/ids';

export const slackMessageSchema = z.strictObject({
  id: z.string(),
  threadId: z.string().optional(),
  text: z.string(),
  author: z.strictObject({
    userId: z.string(),
    userName: z.string().optional(),
    fullName: z.string().optional(),
    isBot: z.union([z.boolean(), z.literal('unknown')]),
    isMe: z.boolean(),
  }),
  dateSent: z.string(),
  edited: z.boolean(),
  isMention: z.boolean().optional(),
  attachments: z.array(
    z.strictObject({
      type: z.string(),
      name: z.string().optional(),
      mimeType: z.string().optional(),
      url: z.string().optional(),
    })
  ),
});

const contextMessageSchema = z
  .looseObject({
    channel_id: z.string().optional(),
    text: z.string().optional(),
    ts: z.string().optional(),
    user_id: z.string().optional(),
  })
  .transform((message) => ({
    text: message.text ?? '',
    ts: message.ts,
    userId: message.user_id,
    channelId: message.channel_id
      ? chatChannelId(message.channel_id)
      : undefined,
  }));

export const searchResponseSchema = z.looseObject({
  response_metadata: z
    .looseObject({ next_cursor: z.string().optional() })
    .optional(),
  results: z
    .looseObject({
      messages: z
        .array(
          z
            .looseObject({
              author_name: z.string().optional(),
              author_user_id: z.string().optional(),
              channel_id: z.string().optional(),
              channel_name: z.string().optional(),
              content: z.string().optional(),
              context_messages: z
                .looseObject({
                  after: z.array(contextMessageSchema).optional(),
                  before: z.array(contextMessageSchema).optional(),
                })
                .optional(),
              permalink: z.string().optional(),
              team_id: z.string().optional(),
            })
            .transform((message) => ({
              author: message.author_name,
              userId: message.author_user_id,
              channelId: message.channel_id
                ? chatChannelId(message.channel_id)
                : undefined,
              channelName: message.channel_name,
              text: (message.content ?? '').slice(0, 1200),
              before: (message.context_messages?.before ?? []).slice(-3),
              after: (message.context_messages?.after ?? []).slice(0, 3),
              permalink: message.permalink,
            }))
        )
        .optional(),
      channels: z
        .array(
          z
            .looseObject({
              name: z.string().optional(),
              permalink: z.string().optional(),
              purpose: z.string().optional(),
              topic: z.string().optional(),
            })
            .transform((channel) => {
              // Slack sends no id field for a channel result, only the permalink.
              const id = channel.permalink?.match(
                /\/archives\/([CG][A-Z0-9]+)/
              )?.[1];
              return {
                channelId: id ? chatChannelId(id) : undefined,
                name: channel.name,
                topic: channel.topic || undefined,
                purpose: channel.purpose || undefined,
                permalink: channel.permalink,
              };
            })
        )
        .optional(),
    })
    .optional(),
});

export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const authTestSchema = z.looseObject({
  response_metadata: z
    .looseObject({ scopes: z.array(z.string()).optional() })
    .optional(),
});

export const rateLimitSchema = z.looseObject({
  retryAfter: z.number().optional(),
});

export const emojiNameSchema = z
  .string()
  .regex(
    /^[a-z0-9_+-]+$/,
    'Emoji names are lowercase letters, numbers, dashes, and underscores only, no spaces or colons.'
  );

export const emojiSearchResponseSchema = z.object({
  results: z.array(
    z.looseObject({ name: z.string(), summary: z.string().optional() })
  ),
});
