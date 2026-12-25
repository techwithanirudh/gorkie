import { removeGitHubCredential } from '../../../db/queries/github';
import {
  clearGitHubSettings,
  getGitHubSettings,
  setGitHubSettings,
} from '../../../db/queries/settings';
import { logger } from '../../../lib/logger';
import { githubPermissionSchema } from '../../../types';
import { slack } from '../../client';
import { chat } from '../../instance';
import { guarded } from '../../moderation/gate';
import { guardedSave } from '../save';
import { publishHome, refreshHome } from '../view';
import { polling } from './connect';
import { ids } from './ids';
import { configureView } from './views/configure';
import { viewOf } from './views/shared';

export function registerSettings(): void {
  const bot = chat();

  bot.onAction(
    ids.configure,
    guarded(async (event) => {
      const { userId } = event.user;
      const settings = await getGitHubSettings(userId);
      try {
        await slack.webClient.views.open({
          trigger_id: event.triggerId ?? '',
          view: configureView({
            permission: settings.permission,
            threads: settings.threads,
          }),
        });
      } catch (error) {
        logger.warn('[github] could not open the configure modal', {
          error,
          userId,
        });
      }
    })
  );

  bot.onAction(
    ids.scope,
    guarded(async (event) => {
      const view = viewOf(event.raw);
      if (!view) {
        return;
      }
      const threads = event.value === 'threads';
      try {
        await slack.webClient.views.update({
          hash: view.hash,
          view_id: view.id,
          view: configureView({
            permission: githubPermissionSchema.parse(
              view.state?.values[
                `${ids.permission}_${threads ? 'dm' : 'threads'}`
              ]?.[ids.permission]?.selected_option?.value
            ),
            threads,
          }),
        });
      } catch (error) {
        logger.warn('[github] could not switch the configure modal', {
          error,
          userId: event.user.userId,
        });
      }
    })
  );

  bot.onModalSubmit(
    ids.configureModal,
    guardedSave({
      field: ids.scope,
      save: async (event) => {
        await setGitHubSettings({
          permission: githubPermissionSchema.parse(
            event.values[ids.permission]
          ),
          threads: event.values[ids.scope] === 'threads',
          userId: event.user.userId,
        });
        // Slack drops a modal submission not acked within 3 seconds.
        refreshHome(event.user.userId);
      },
    })
  );

  bot.onAction(
    ids.disconnect,
    guarded(async (event) => {
      const pending = polling.get(event.user.userId);
      polling.delete(event.user.userId);
      pending?.controller.abort();
      await removeGitHubCredential(event.user.userId);
      await clearGitHubSettings(event.user.userId);
      await publishHome(event.user.userId);
    })
  );
}
