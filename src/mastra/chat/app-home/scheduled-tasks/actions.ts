import { ownsSchedule } from '../../../tools/scheduled-tasks/queries';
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
      const { schedules } = getMastra();
      if (!(await ownsSchedule({ schedules, id, userId: event.user.userId }))) {
        return;
      }
      await schedules.delete(id);
      await publishHome(event.user.userId);
    })
  );
}
