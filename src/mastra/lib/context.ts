import { RequestContext } from '@mastra/core/request-context';
import { type ChannelContext, channelContextSchema } from '../types';
import { logger } from './logger';

// Mastra stashes its live channel render context under this key. Mirrors
// `@mastra/core`'s CHAT_CHANNEL_RENDER_CONTEXT_KEY, which is not re-exported
// from a public entry point.
export const channelRenderKey = '__mastra_chat_channel_render';

// Tool approval predicates get a plain-object view of the request context.
export function channelContext(
  requestContext?: RequestContext | Record<string, unknown>
): ChannelContext {
  const raw =
    requestContext instanceof RequestContext
      ? requestContext.get('channel')
      : requestContext?.channel;
  if (!raw) {
    return {};
  }
  // Slack sets `channel` as an object, but the Studio/API request-context
  // boundary serializes it to a JSON string, so parse that back first.
  let value: unknown = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  const parsed = channelContextSchema.safeParse(value);
  if (!parsed.success) {
    logger.warn('[context] channel context did not match its shape', {
      issues: parsed.error.issues,
    });
    return {};
  }
  return parsed.data;
}
