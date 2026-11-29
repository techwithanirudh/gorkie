import { agent as agentConfig } from '../../../config';
import { chatChannelId } from '../../../lib/ids';
import { isAgentSchedule } from '../../../tools/scheduled-tasks/queries';
import { chat } from '../../instance';
import { getMastra } from '../../mastra-instance';
import { ignoringBannedUsers } from '../../moderation/gate';
import { publishHome } from '../view';
import { ids } from './ids';

export function registerScheduledTasks(): void {
  chat().onAction(
    ids.cancel,
    ignoringBannedUsers(async (event) => {
      const id = event.value;
      if (!id) {
        return;
      }
      const mastra = getMastra();
      const schedule = await mastra.schedules.get(id);
      const resourceId = chatChannelId(event.user.userId);
      if (
        !(schedule && isAgentSchedule(schedule)) ||
        schedule.agentId !== agentConfig.id ||
        schedule.resourceId !== resourceId
      ) {
        return;
      }
      await mastra.schedules.delete(id);
      await publishHome(event.user.userId);
    })
  );
}
