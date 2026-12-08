import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '@mastra/core/channels';
import type { AnySpan, SpanOutputProcessor } from '@mastra/core/observability';
import { SpanType } from '@mastra/core/observability';
import { channelContext } from '../lib/context';

// Mastra's live channel render context, under CHAT_CHANNEL_RENDER_CONTEXT_KEY, holds the
// Slack adapter carrying SLACK_BOT_TOKEN and SLACK_APP_TOKEN.
// `RequestContext.serializeForSpan` passes plain objects through by reference, so
// the render context reaches the span exporters: drop the whole entry here rather
// than trust field-name redaction to catch every token nested in the adapter.
export const slackIdentity: SpanOutputProcessor = {
  name: 'slack-identity',
  process(span?: AnySpan): AnySpan | undefined {
    if (!span) {
      return span;
    }

    const context = span.requestContext;
    if (
      context &&
      typeof context === 'object' &&
      CHAT_CHANNEL_RENDER_CONTEXT_KEY in context
    ) {
      // Export a copy without the adapter rather than mutating the live
      // context, which a running turn still needs to render under realtime
      // export. Keeps requestContext.channel for the identity below.
      const sanitized = { ...context };
      Reflect.deleteProperty(sanitized, CHAT_CHANNEL_RENDER_CONTEXT_KEY);
      span.requestContext = sanitized;
    }

    if (span.type !== SpanType.AGENT_RUN || span.getParentSpanId()) {
      return span;
    }
    if (!span.requestContext?.['channel']) {
      return span;
    }
    const slack = channelContext(span.requestContext);
    span.metadata = {
      ...span.metadata,
      channelId: slack.channelId,
      eventType: slack.eventType,
      isDM: slack.isDM,
      messageId: slack.messageId,
      sessionId: slack.threadId,
      userId: slack.userId,
      userName: slack.userName,
    };
    return span;
  },
  shutdown() {
    return Promise.resolve();
  },
};
