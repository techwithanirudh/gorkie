import { chatChannelId } from '../../../lib/ids';
import { ownedSchedule } from '../../../tools/scheduled-tasks/queries';
import { chat, getMastra } from '../../instance';
import { guarded } from '../../moderation/gate';
import { publishHome } from '../view';
import { ids } from './ids';

export function registerScheduledTasks(): void {
  chat().onAction(
    ids.cancel,
    guarded(async (event) => {
      const id = event.value;
      if (!id) {
        return;
      }
      const mastra = getMastra();
      const schedule = await ownedSchedule({
        schedules: mastra.schedules,
        id,
        resourceId: chatChannelId(event.user.userId),
      });
      if (!schedule) {
        return;
      }
      await mastra.schedules.delete(id);
      await publishHome(event.user.userId);
    })
  );
}
