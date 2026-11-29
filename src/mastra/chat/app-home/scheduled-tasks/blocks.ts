import { formatSlackDate } from '@chat-adapter/slack/format';
import { agent as agentConfig } from '../../../config';
import { chatChannelId } from '../../../lib/ids';
import { isAgentSchedule } from '../../../tools/scheduled-tasks/queries';
import { getMastra } from '../../instance';
import { heading, note, section } from '../blocks';
import type { HomeSection } from '../limit';
import { ids } from './ids';

export async function scheduledTasksBlocks(
  userId: string
): Promise<HomeSection> {
  const schedules = await getMastra().schedules.list({
    agentId: agentConfig.id,
    resourceId: chatChannelId(userId),
  });
  // A `wait` is a one-off timer the agent set for itself, not a task.
  const tasks = schedules
    .filter(isAgentSchedule)
    .filter((task) => task.metadata?.kind !== 'wait');
  const header = heading('Scheduled Tasks');

  if (tasks.length === 0) {
    return {
      fixed: [
        header,
        note('None yet. Ask Gorkie to schedule one in any conversation.'),
      ],
      trailing: [{ type: 'divider' }],
    };
  }

  return {
    fixed: [header],
    rows: tasks.map((task) => {
      const title =
        task.name ??
        (task.prompt.length > 60
          ? `${task.prompt.slice(0, 60)}\u2026`
          : task.prompt);
      return [
        section(`*${title}*`),
        note(
          [
            task.runAt === undefined
              ? `\`${task.cron}\`${task.timezone ? ` (${task.timezone})` : ''}`
              : `Once, ${formatSlackDate(new Date(task.runAt), '{date_short_pretty} at {time}', 'soon')}`,
            task.status === 'paused' ? '*Paused*' : undefined,
            task.status !== 'paused' && task.runAt === undefined
              ? `next run ${formatSlackDate(new Date(task.nextFireAt), '{date_short_pretty} at {time}', 'soon')}`
              : undefined,
          ]
            .filter(Boolean)
            .join(' \u00b7 ')
        ),
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Cancel' },
              action_id: ids.cancel,
              value: task.id,
              style: 'danger',
              confirm: {
                title: { type: 'plain_text', text: 'Cancel this task?' },
                text: {
                  type: 'mrkdwn',
                  text: `This permanently deletes "${title}".`,
                },
                confirm: { type: 'plain_text', text: 'Cancel task' },
                deny: { type: 'plain_text', text: 'Keep it' },
              },
            },
          ],
        },
      ];
    }),
    overflow: (dropped) =>
      section(`_\u2026and ${dropped} more. Cancel one above to see the rest._`),
    trailing: [{ type: 'divider' }],
  };
}
