import { Actions, Button, Card, CardText, Field, Fields } from 'chat';
import { sentenceCase } from '../lib/utils';
import { slackDestination } from '../tools/slack/utils';
import { targetSchema } from '../types/target';
import { neutralizeBroadcasts } from './message';

function humanizeName(name: string): string {
  return sentenceCase(
    name
      .replace(/[_-]+/g, ' ')
      .replace(/\bgithub\b/gi, 'GitHub')
      .trim()
  );
}

// The button ids are the ones Mastra's approval handler listens for, so only
// the card around them changes.
export function approvalCard({
  args,
  decision,
  displayName,
  toolCallId,
}: {
  args: unknown;
  decision?: string;
  displayName: string;
  toolCallId: string;
}) {
  const entries =
    typeof args === 'object' && args !== null
      ? Object.entries(args).filter(
          ([, value]) => value !== undefined && value !== null && value !== ''
        )
      : [];
  return Card({
    title: `Approve: ${humanizeName(displayName)}`,
    children: [
      CardText(
        decision ??
          'gorkie wants to run this. Nothing happens until you approve.'
      ),
      ...(entries.length > 0
        ? [
            Fields(
              entries.slice(0, 10).map(([key, value]) => {
                // A Slack destination reads as #channel, a DM or a thread,
                // not as its JSON.
                const target = targetSchema.safeParse(value);
                const raw =
                  typeof value === 'string' ? value : JSON.stringify(value);
                const text = target.success
                  ? slackDestination(target.data).label
                  : raw;
                return Field({
                  label: humanizeName(key),
                  value: neutralizeBroadcasts(
                    text.length > 300 ? `${text.slice(0, 300)}…` : text
                  ),
                });
              })
            ),
          ]
        : []),
      ...(decision
        ? []
        : [
            Actions([
              Button({
                id: `tool_approve:${toolCallId}`,
                label: 'Approve',
                style: 'primary',
              }),
              Button({
                id: `tool_deny:${toolCallId}`,
                label: 'Deny',
                style: 'danger',
              }),
            ]),
          ]),
    ],
  });
}
