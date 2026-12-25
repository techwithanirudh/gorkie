import { formatSlackDate } from '@chat-adapter/slack/format';
import { agent as agentConfig } from '../../../config';
import { chatChannelId } from '../../../lib/ids';
import { isAgentSchedule } from '../../../tools/scheduled-tasks/queries';
import type { HomeSection } from '../../../types';
import { getMastra } from '../../instance';
import { button, heading, note, section } from '../blocks';
import { ids } from './ids';

export async function scheduledTasksBlocks(
  userId: string
): Promise<HomeSection> {
  const schedules = await getMastra().schedules.list({
    agentId: agentConfig.id,
    resourceId: chatChannelId(userId),
  });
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
            button({
              id: ids.cancel,
              label: 'Cancel',
              value: task.id,
              confirm: {
                title: 'Cancel this task?',
                text: `This permanently deletes "${title}".`,
                yes: 'Cancel task',
                no: 'Keep it',
              },
            }),
          ],
        },
      ];
    }),
    overflow: (dropped) =>
      section(`_\u2026and ${dropped} more. Cancel one above to see the rest._`),
  };
}
