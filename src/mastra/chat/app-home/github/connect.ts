import { setTimeout as delay } from 'node:timers/promises';
import {
  getGitHubCredential,
  setGitHubCredential,
} from '../../../db/queries/github';
import {
  awaitDeviceLogin,
  githubUser,
  startDeviceLogin,
} from '../../../lib/github';
import { logger } from '../../../lib/logger';
import type { DeviceLogin } from '../../../types';
import { slack } from '../../client';
import { chat } from '../../instance';
import { guarded } from '../../moderation/gate';
import { refreshHome } from '../view';
import { ids } from './ids';
import { connectView } from './views/connect';
import { connectedModal, failedModal, pendingModal } from './views/result';

export const polling = new Map<
  string,
  {
    controller: AbortController;
    device: DeviceLogin;
    viewId: string | undefined;
  }
>();

async function completeLogin({
  controller,
  login,
  userId,
}: {
  controller: AbortController;
  login: Awaited<ReturnType<typeof awaitDeviceLogin>>;
  userId: string;
}): Promise<string | undefined> {
  if ('error' in login) {
    logger.info('[github] device login did not complete', {
      reason: login.error,
      userId,
    });
    return;
  }
  const resolved = await githubUser(login.token);
  if ('error' in resolved) {
    logger.warn('[github] authorized but could not read the account', {
      error: resolved.error,
      userId,
    });
    return;
  }
  // Disconnect or a newer sign-in may have claimed the slot while GitHub answered.
  if (polling.get(userId)?.controller !== controller) {
    return;
  }
  await setGitHubCredential({
    credential: { ...login, login: resolved.login },
    userId,
  });
  return resolved.login;
}

async function settleLogin({
  controller,
  login,
  userId,
}: {
  controller: AbortController;
  login: Awaited<ReturnType<typeof awaitDeviceLogin>>;
  userId: string;
}): Promise<void> {
  const current = polling.get(userId);
  if (current?.controller !== controller) {
    return;
  }
  const resolved = await completeLogin({ controller, login, userId }).catch(
    (error: unknown) => {
      logger.error('[github] could not finish the sign-in', { error, userId });
    }
  );
  if (polling.get(userId)?.controller === controller) {
    polling.delete(userId);
  }
  refreshHome(userId);
  if (!current.viewId) {
    return;
  }
  try {
    await slack.updateModal(
      current.viewId,
      resolved
        ? connectedModal(resolved)
        : failedModal('error' in login ? login.error : 'unknown')
    );
  } catch (error) {
    logger.debug('[github] could not update the sign-in modal', {
      error,
      userId,
    });
  }
}

async function openConnect({
  triggerId,
  userId,
}: {
  triggerId: string;
  userId: string;
}): Promise<void> {
  let device: DeviceLogin;
  try {
    // Slack's trigger expires after 3 seconds, and no modal can open after it.
    device = await Promise.race([
      startDeviceLogin(),
      delay(2000).then(() => {
        throw new Error('GitHub did not answer within 2 seconds.');
      }),
    ]);
  } catch (error) {
    logger.error('[github] could not start device login', { error, userId });
    await slack.openModal(triggerId, failedModal('unreachable'));
    return;
  }

  polling.get(userId)?.controller.abort();
  const controller = new AbortController();
  polling.set(userId, { controller, device, viewId: undefined });
  let opened: Awaited<ReturnType<typeof slack.webClient.views.open>>;
  try {
    opened = await slack.webClient.views.open({
      trigger_id: triggerId,
      view: connectView({ device }),
    });
  } catch (error) {
    logger.error('[github] could not open the connect modal', {
      error,
      userId,
    });
    if (polling.get(userId)?.controller === controller) {
      polling.delete(userId);
    }
    return;
  }
  const current = polling.get(userId);
  if (current?.controller === controller) {
    polling.set(userId, { ...current, viewId: opened.view?.id });
  }

  awaitDeviceLogin({ ...device, signal: controller.signal })
    .then((login) => settleLogin({ controller, login, userId }))
    .catch((error: unknown) =>
      logger.error('[github] device login failed', { error, userId })
    );
}

async function finishDeviceLogin(userId: string) {
  const pending = polling.get(userId);
  if (pending) {
    return { action: 'update' as const, modal: pendingModal(pending.device) };
  }
  if (await getGitHubCredential(userId)) {
    return { action: 'clear' as const };
  }
  return { action: 'update' as const, modal: failedModal('interrupted') };
}

export function registerConnect(): void {
  const bot = chat();

  bot.onAction(
    ids.connect,
    guarded((event) =>
      openConnect({
        triggerId: event.triggerId ?? '',
        userId: event.user.userId,
      })
    )
  );

  bot.onModalSubmit(
    ids.modal,
    guarded((event) => finishDeviceLogin(event.user.userId))
  );
}
