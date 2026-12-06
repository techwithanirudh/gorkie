import { formatSlackUser } from '@chat-adapter/slack/format';
import type { ActionEvent } from 'chat';
import ms, { type StringValue } from 'ms';
import { z } from 'zod';
import { env } from '@/env';
import { dayMs } from '../../config';
import {
  activeBan,
  activeBans,
  getModerationEvent,
  recordDecision,
} from '../../db/queries/moderation';
import { chatChannelId } from '../../lib/ids';
import { logger } from '../../lib/logger';
import type { SharedCommand } from '../../types/command';
import type { ModerationEvent } from '../../types/moderation';
import { slackUserIdSchema } from '../../types/user';
import { publishHome } from '../app-home/view';
import { slack } from '../client';
import { chat } from '../instance';
import { notify } from '../notify';
import {
  decisionCard,
  formatBanExpiry,
  moderationIds,
  moderatorsOnly,
  reportCard,
} from './cards';
import { guarded, isModerator } from './gate';

export const moderationUsage = {
  ban: '@user [90m|12h|6.5d|2w|perm] [reason]',
  unban: '@user [reason]',
};

// The pattern comes first: `ms('90')` reads a bare number as milliseconds.
const banDurationSchema = z.union([
  z.literal('perm').transform(() => undefined),
  z
    .string()
    .toLowerCase()
    .regex(/^\d+(\.\d+)?[smhdw]$/)
    .transform((text) => Math.round(ms(text as StringValue)))
    .pipe(z.number().int().positive()),
]);

async function recordModeration({
  actorId,
  decision,
  reason,
  userId,
}: {
  actorId: string;
  decision: { action: 'ban'; durationMs?: number } | { action: 'unban' };
  reason?: string;
  userId: string;
}): Promise<ModerationEvent> {
  const now = new Date();
  const durationMs =
    decision.action === 'ban' ? decision.durationMs : undefined;
  const event = await recordDecision({
    action: decision.action,
    actorId,
    userId,
    reason,
    createdAt: now,
    expiresAt: durationMs ? new Date(now.getTime() + durationMs) : undefined,
  });
  logger.info(`[moderation] ${decision.action}`, {
    actorId,
    durationMs,
    userId,
  });
  publishHome(userId).catch((error: unknown) =>
    logger.warn('[moderation] could not refresh App Home', { error, userId })
  );
  if (!env.LOGS_CHANNEL) {
    logger.warn('[moderation] LOGS_CHANNEL is not set, card not posted');
    return event;
  }
  await chat()
    .channel(chatChannelId(env.LOGS_CHANNEL))
    .post(decisionCard({ event }))
    .catch((error: unknown) =>
      logger.error('[moderation] could not post to the logs channel', {
        error,
      })
    );
  return event;
}

export const bans: SharedCommand = async ({ userId }) => {
  if (!isModerator(userId)) {
    return moderatorsOnly;
  }
  const active = await activeBans();
  const lines = active.map(
    ({ userId: banned, expiresAt, reason }) =>
      `• <@${banned}>, ${expiresAt ? 'until ' : ''}${formatBanExpiry(expiresAt)}${reason ? `: ${reason}` : ''}`
  );
  return `*Active bans*\n${lines.join('\n') || 'Nobody is banned right now.'}`;
};

// Slack adds the |name when the text was escaped, as it does with should_escape.
function target(args: string): { rest: string; userId: string } | undefined {
  const [, mention, rest = ''] =
    args.match(/^<@([^|>]+)(?:\|[^>]*)?>\s*(.*)$/s) ?? [];
  const userId = slackUserIdSchema.safeParse(mention).data;
  return userId ? { rest, userId } : undefined;
}

export const unban: SharedCommand = async ({
  args,
  prefix,
  userId: actorId,
}) => {
  if (!isModerator(actorId)) {
    return moderatorsOnly;
  }
  const parsed = target(args);
  if (!parsed) {
    return `Usage: \`${prefix}unban ${moderationUsage.unban}\``;
  }
  await recordModeration({
    actorId,
    decision: { action: 'unban' },
    reason: parsed.rest.trim() || undefined,
    userId: parsed.userId,
  });
  return `Unbanned <@${parsed.userId}>.`;
};

function banRefusal({
  actorId,
  userId,
}: {
  actorId: string;
  userId: string;
}): string | undefined {
  if (userId === actorId) {
    return "You can't ban yourself.";
  }
  if (isModerator(userId)) {
    return "Moderators can't be banned. Remove them from MODERATORS first.";
  }
  if (slack.botUserId && userId === slack.botUserId) {
    return "Gorkie can't ban itself.";
  }
}

export const ban: SharedCommand = async ({ args, prefix, userId: actorId }) => {
  if (!isModerator(actorId)) {
    return moderatorsOnly;
  }
  const parsed = target(args);
  if (!parsed) {
    return `Usage: \`${prefix}ban ${moderationUsage.ban}\``;
  }
  const { rest, userId } = parsed;
  const refusal = banRefusal({ actorId, userId });
  if (refusal) {
    return refusal;
  }
  const [first = '', ...words] = rest.trim().split(/\s+/);
  const duration = banDurationSchema.safeParse(first);
  if (!duration.success && /^\d/.test(first)) {
    return `I couldn't read \`${first}\` as a ban length. Use a number and a unit (s, m, h, d or w), like \`90m\` or \`6.5d\`, or \`perm\`.`;
  }
  const reason = (duration.success ? words : [first, ...words])
    .join(' ')
    .trim();
  await recordModeration({
    actorId,
    decision: { action: 'ban', durationMs: duration.data },
    reason: reason || undefined,
    userId,
  });
  return `Banned <@${userId}> (${duration.data ? first : 'permanent'}).`;
};

async function postReport(event: ActionEvent): Promise<string> {
  const senderId = slackUserIdSchema.safeParse(event.value).data;
  const failed =
    "Couldn't send that report. Message a gorkie moderator instead.";
  if (!env.LOGS_CHANNEL) {
    logger.warn('[moderation] report dropped, LOGS_CHANNEL is not set');
    return failed;
  }
  if (!senderId) {
    return failed;
  }
  const { channel } = slack.decodeThreadId(event.threadId);
  const key = `report:${event.user.userId}:${channel}:${event.messageId}`;
  const state = chat().getState();
  if (!(await state.setIfNotExists(key, true, dayMs))) {
    return 'You already reported this one.';
  }
  // A DM delivery is in a conversation no moderator can open, so the card
  // carries the text itself.
  const text = z
    .looseObject({ message: z.looseObject({ text: z.string() }) })
    .safeParse(event.raw).data?.message.text;
  const link = await slack.webClient.chat
    .getPermalink({ channel, message_ts: event.messageId })
    .then(({ permalink }) => permalink)
    .catch(() => undefined);
  try {
    await chat()
      .channel(chatChannelId(env.LOGS_CHANNEL))
      .post(
        reportCard({ link, reporterId: event.user.userId, senderId, text })
      );
  } catch (error) {
    logger.error('[moderation] could not post a report', { error });
    await state.delete(key);
    return failed;
  }
  logger.info('[moderation] report', {
    reporterId: event.user.userId,
    senderId,
  });
  return 'Thanks, the gorkie moderators have it.';
}

async function liftBan(event: ActionEvent): Promise<void> {
  const ban = event.value ? await getModerationEvent(event.value) : undefined;
  if (!ban) {
    return;
  }
  const active = await activeBan(ban.userId);
  let closed = 'Already lifted or expired.';
  if (active?.id === ban.id) {
    await recordModeration({
      actorId: event.user.userId,
      decision: { action: 'unban' },
      userId: ban.userId,
    });
    closed = `Lifted by ${formatSlackUser(event.user.userId)}.`;
  } else if (active) {
    closed =
      'Replaced by a newer ban, so nothing was lifted. Use the newest card.';
  }
  await slack
    .editMessage(
      event.threadId,
      event.messageId,
      decisionCard({ closed, event: ban })
    )
    .catch((error: unknown) =>
      logger.warn('[moderation] could not update the ban card', { error })
    );
}

const tell = ({ event, text }: { event: ActionEvent; text: string }) =>
  notify({
    messageId: event.messageId,
    text,
    thread: event.thread,
    user: event.user,
  });

export function registerModeration(): void {
  chat().onAction(
    moderationIds.report,
    guarded(async (event) => tell({ event, text: await postReport(event) }))
  );
  chat().onAction(moderationIds.unban, async (event) => {
    if (isModerator(event.user.userId)) {
      await liftBan(event);
      return;
    }
    await tell({ event, text: moderatorsOnly });
  });
}
