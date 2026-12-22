import { RequestContext } from '@mastra/core/request-context';
import { slackSearch } from '../config';
import { type ChannelContext, channelContextSchema } from '../types';
import { logger } from './logger';

// The workspace search identity needs a person behind the turn: their live
// message, or the recent one a turn resumed by the wait tool is still answering.
export function searchAllowed({
  messageId,
  waitedMessageId,
}: ChannelContext): boolean {
  if (messageId) {
    return true;
  }
  const sentAt = Number(waitedMessageId) * 1000;
  return Date.now() - sentAt < slackSearch.waitGrantMs;
}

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
