import { formatSlackDate, formatSlackUser } from '@chat-adapter/slack/format';
import { Actions, Button, Card, CardText, Field, Fields } from 'chat';
import { formatDuration, intervalToDuration } from 'date-fns';
import type { BanStatus, ModerationEvent } from '../../types';

export const moderationIds = {
  report: 'moderation_report',
  unban: 'moderation_unban',
};

export const moderatorsOnly = 'Only Gorkie moderators can do that.';

// Slack renders the date token in each reader's own timezone.
export function formatBanExpiry(expiresAt: Date | null): string {
  return expiresAt
    ? formatSlackDate(
        expiresAt,
        '{date_short_pretty} at {time}',
        expiresAt.toUTCString()
      )
    : 'permanent';
}

export function reportCard({
  link,
  reporterId,
  senderId,
  text,
}: {
  link?: string;
  reporterId: string;
  senderId: string;
  text?: string;
}) {
  return Card({
    title: 'Report on a message sent through gorkie',
    children: [
      Fields([
        Field({ label: 'Reported by', value: formatSlackUser(reporterId) }),
        Field({ label: 'Sent for', value: formatSlackUser(senderId) }),
      ]),
      ...(text
        ? [CardText(`> ${text.slice(0, 2000).replace(/\n/g, '\n> ')}`)]
        : []),
      CardText(link ? `<${link}|View the message>` : 'No link to the message.'),
    ],
  });
}

export function decisionCard({
  closed,
  event,
}: {
  closed?: string;
  event: ModerationEvent;
}) {
  const isBan = event.action === 'ban';
  return Card({
    title: isBan ? 'Banned' : 'Unbanned',
    children: [
      Fields([
        Field({ label: 'User', value: formatSlackUser(event.userId) }),
        Field({ label: 'By', value: formatSlackUser(event.actorId) }),
        ...(isBan
          ? [
              Field({
                label: 'Duration',
                value: event.expiresAt
                  ? `${
                      formatDuration(
                        intervalToDuration({
                          start: event.createdAt,
                          end: event.expiresAt,
                        })
                      ) || 'under a minute'
                    }, until ${formatBanExpiry(event.expiresAt)}`
                  : 'Permanent',
              }),
            ]
          : []),
      ]),
      CardText(`*Reason:* ${event.reason ?? 'none given'}`),
      ...(closed ? [CardText(`_${closed}_`)] : []),
      ...(isBan && !closed
        ? [
            Actions([
              Button({
                id: moderationIds.unban,
                label: 'Unban',
                value: event.id,
              }),
            ]),
          ]
        : []),
    ],
  });
}

export function banNotice(expiresAt: Date | null): string {
  return `You're banned from Gorkie${expiresAt ? ` until ${formatBanExpiry(expiresAt)}` : ''}. Talk to a moderator if you think this is a mistake.`;
}

export function banRefusal(result: BanStatus): string {
  return result.status === 'banned'
    ? banNotice(result.ban.expiresAt)
    : "I couldn't check whether you're banned just now. Try again in a minute.";
}
