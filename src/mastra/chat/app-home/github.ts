import type { ModalView, PlainTextOption } from '@slack/web-api';
import { CardText, Modal } from 'chat';
import { z } from 'zod';
import { env } from '@/env';
import {
  getGitHubCredential,
  removeGitHubCredential,
  setGitHubCredential,
} from '../../db/queries/github';
import {
  clearGitHubSettings,
  getGitHubSettings,
  setGitHubSettings,
} from '../../db/queries/settings';
import { githubAccessToken, levelsFor } from '../../lib/github';
import {
  awaitDeviceLogin,
  countInstallations,
  type DeviceLogin,
  startDeviceLogin,
} from '../../lib/github/api';
import { logger } from '../../lib/logger';
import {
  type GitHubPermission,
  githubPermissionSchema,
} from '../../types/github';
import { slack } from '../client';
import { chat } from '../instance';
import { guarded } from '../moderation/gate';
import {
  button,
  type HomeSection,
  heading,
  ids,
  loaded,
  note,
  PRESETS,
  publishHome,
  refreshHome,
  section,
} from './view';

const installUrl = `https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new`;

type GitHubHome =
  | { state: 'unreadable' }
  | { state: 'disconnected' }
  | {
      state: 'connected';
      installations: number | undefined;
      login: string;
      permission: GitHubPermission;
      threads: boolean;
    };

async function githubHome(userId: string): Promise<GitHubHome> {
  const [credential, settings] = await Promise.all([
    // null marks a failed read, kept apart from undefined, which is "none".
    getGitHubCredential(userId).catch((error: unknown) => {
      logger.error('[app-home] section failed to load', {
        error,
        label: 'github',
        userId,
      });
      return null;
    }),
    loaded({ label: 'settings', userId, work: getGitHubSettings(userId) }),
  ]);
  if (credential === null) {
    return { state: 'unreadable' };
  }
  if (!credential) {
    return { state: 'disconnected' };
  }
  // The stored token lasts 8 hours and only githubAccessToken refreshes it, so
  // checking with it directly fails for anyone idle that long.
  const token = await githubAccessToken(userId).catch((error: unknown) => {
    logger.warn('[app-home] could not refresh the GitHub token', {
      error,
      userId,
    });
  });
  return {
    state: 'connected',
    installations: token ? await countInstallations(token) : undefined,
    login: credential.login,
    permission: settings?.permission ?? 'write',
    threads: settings?.threads === true,
  };
}

function githubStatus(home: GitHubHome): string {
  switch (home.state) {
    case 'unreadable':
      return 'Unavailable. Gorkie could not read your stored connection, so GitHub tools will not run. Disconnect and sign in again to replace it.';
    case 'disconnected':
      return 'Not connected.';
    case 'connected': {
      const scope = home.threads ? '  ·  `runs in shared threads`' : '';
      const preset = `${PRESETS[home.permission].status}${scope}`;
      let detail = `${preset}  ·  Gorkie uses your GitHub account`;
      if (home.installations === undefined) {
        detail = `${preset}  ·  Gorkie could not check which repositories it can reach just now`;
      } else if (home.installations === 0) {
        detail = `Not installed on any repositories, so Gorkie cannot reach code${scope}  ·  <${installUrl}|choose repositories>`;
      }
      return `Connected as *${home.login}*. ${detail}`;
    }
    default:
      return home satisfies never;
  }
}

export async function githubSection(userId: string): Promise<HomeSection> {
  const home = await githubHome(userId);
  return {
    fixed: [
      heading('GitHub'),
      note(githubStatus(home)),
      {
        type: 'actions',
        elements:
          home.state === 'disconnected'
            ? [button({ text: 'Connect', action_id: ids.github.connect })]
            : [
                button({ text: 'Reconnect', action_id: ids.github.connect }),
                button({ text: 'Configure', action_id: ids.github.configure }),
                button({
                  text: 'Disconnect',
                  action_id: ids.github.disconnect,
                  danger: true,
                  confirm: {
                    title: 'Disconnect GitHub?',
                    body: "Gorkie forgets your sign-in and stops using GitHub. The app stays installed on your repositories until you remove it in GitHub's settings.",
                    yes: 'Disconnect',
                    no: 'Cancel',
                  },
                }),
              ],
      },
    ],
  };
}

const option = ({
  description,
  label,
  value,
}: {
  description: string;
  label: string;
  value: string;
}): PlainTextOption => ({
  text: { type: 'plain_text', text: label },
  description: { type: 'plain_text', text: description },
  value,
});

// The permission block id names the scope it was drawn for, so switching scope
// redraws it with its own choices instead of keeping a stale selection.
const configureView = ({
  permission,
  threads,
}: {
  permission: GitHubPermission;
  threads: boolean;
}): ModalView => {
  const permissions = levelsFor(threads ? 'thread' : 'dm').map((value) =>
    option({ ...PRESETS[value], value })
  );
  const scopes = [
    option({
      description:
        'In a shared thread Gorkie writes up the task and DMs it to you instead.',
      label: 'Only in a DM with you',
      value: 'dm',
    }),
    option({
      description:
        'Anyone in the thread can steer it, and checked-out code stays readable.',
      label: 'Anywhere, including shared threads (dangerous)',
      value: 'threads',
    }),
  ];
  return {
    type: 'modal',
    callback_id: ids.github.configureModal,
    title: { type: 'plain_text', text: 'Configure GitHub' },
    submit: { type: 'plain_text', text: 'Save' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: ids.github.scope,
        dispatch_action: true,
        label: { type: 'plain_text', text: 'Where can Gorkie use GitHub?' },
        element: {
          type: 'radio_buttons',
          action_id: ids.github.scope,
          options: scopes,
          initial_option: scopes[threads ? 1 : 0],
        },
      },
      {
        type: 'input',
        block_id: `${ids.github.permission}_${threads ? 'threads' : 'dm'}`,
        label: { type: 'plain_text', text: 'When should Gorkie stop and ask?' },
        element: {
          type: 'radio_buttons',
          action_id: ids.github.permission,
          options: permissions,
          initial_option:
            permissions.find((o) => o.value === permission) ??
            permissions.find((o) => o.value === 'write'),
        },
      },
      section(
        'Gorkie reaches only the repositories you chose. <https://github.com/settings/installations|Change which ones> on GitHub.'
      ),
    ],
  };
};

const resultModal = ({
  callbackId,
  lines,
  title,
}: {
  callbackId: string;
  lines: string[];
  title: string;
}) =>
  Modal({
    callbackId,
    title,
    submitLabel: 'Done',
    closeLabel: 'Close',
    children: lines.map((line) => CardText(line)),
  });

const failedModal = (reason: string) =>
  // Chat SDK always draws a submit button. No handler takes this callback, so
  // Done just closes, instead of rerunning the sign-in check that sent it here.
  resultModal({
    callbackId: ids.github.failedModal,
    title: 'Not signed in',
    lines: [
      `:warning: ${
        {
          expired_token: 'The code ran out before GitHub confirmed.',
          interrupted:
            'Gorkie restarted while waiting, losing track of this code.',
        }[reason] ?? `GitHub stopped the sign-in: ${reason}.`
      }`,
      'Press Reconnect for a new code.',
    ],
  });

const polling = new Map<
  string,
  { controller: AbortController; device: DeviceLogin; viewId?: string }
>();

const owns = ({
  controller,
  userId,
}: {
  controller: AbortController;
  userId: string;
}) => polling.get(userId)?.controller === controller;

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
  // Disconnect or a newer sign-in may have claimed the slot while GitHub answered.
  if (current?.controller !== controller) {
    return;
  }
  if (login.ok) {
    await setGitHubCredential({ credential: login.credential, userId });
  } else {
    logger.info('[github] device login did not complete', {
      reason: login.error,
      userId,
    });
  }
  if (owns({ controller, userId })) {
    polling.delete(userId);
  }
  await publishHome(userId);
  if (!current.viewId) {
    return;
  }
  const modal = login.ok
    ? resultModal({
        callbackId: ids.github.modal,
        title: 'Signed in',
        lines: [
          `:white_check_mark: Signed in as *${login.credential.login}*.`,
          'Gorkie now reaches the repositories you installed it on. The GitHub section shows that, and when it stops to ask.',
        ],
      })
    : failedModal(login.error);
  await slack.updateModal(current.viewId, modal).catch((error: unknown) => {
    logger.debug('[github] could not update the sign-in modal', {
      error,
      userId,
    });
  });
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
    device = await startDeviceLogin();
  } catch (error) {
    logger.error('[github] could not start device login', { error, userId });
    return;
  }

  polling.get(userId)?.controller.abort();
  const controller = new AbortController();
  polling.set(userId, { controller, device });
  let viewId: string | undefined;
  try {
    const opened = await slack.webClient.views.open({
      trigger_id: triggerId,
      view: {
        type: 'modal',
        callback_id: ids.github.modal,
        title: { type: 'plain_text', text: 'Connect GitHub' },
        submit: { type: 'plain_text', text: 'Done' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          section(
            `*1.* <${installUrl}|Choose which repositories Gorkie may use>. Pick "Only select repositories" to keep it narrow.`
          ),
          section(
            `*2.* Open <${device.verificationUri}|${device.verificationUri}> and enter this code:`
          ),
          section(`\`${device.userCode}\``),
          section(
            'GitHub keeps these separate, so do both. This closes itself once GitHub confirms, and the code lasts 15 minutes.'
          ),
        ],
      },
    });
    viewId = opened.view?.id;
  } catch (error) {
    logger.error('[github] could not open the connect modal', {
      error,
      userId,
    });
    if (owns({ controller, userId })) {
      polling.delete(userId);
    }
    return;
  }
  if (owns({ controller, userId })) {
    polling.set(userId, { controller, device, viewId });
  }

  awaitDeviceLogin({ ...device, signal: controller.signal })
    .then((login) => settleLogin({ controller, login, userId }))
    .catch((error: unknown) =>
      logger.error('[github] device login failed', { error, userId })
    );
}

const viewAction = z.object({
  view: z.object({
    hash: z.string().optional(),
    id: z.string(),
    state: z
      .object({
        values: z.record(
          z.string(),
          z.record(
            z.string(),
            z.looseObject({
              selected_option: z.object({ value: z.string() }).nullish(),
            })
          )
        ),
      })
      .optional(),
  }),
});

function registerConnect(): void {
  const bot = chat();

  bot.onAction(
    ids.github.connect,
    guarded((event) =>
      openConnect({
        triggerId: event.triggerId ?? '',
        userId: event.user.userId,
      })
    )
  );

  bot.onModalSubmit(
    ids.github.modal,
    guarded(async (event) => {
      const pending = polling.get(event.user.userId);
      if (pending) {
        return {
          action: 'update' as const,
          modal: resultModal({
            callbackId: ids.github.modal,
            title: 'Not confirmed yet',
            lines: [
              `GitHub has not confirmed yet. Open ${pending.device.verificationUri} and enter this code. This updates once it does.`,
              `\`${pending.device.userCode}\``,
            ],
          }),
        };
      }
      if (await getGitHubCredential(event.user.userId)) {
        return { action: 'clear' as const };
      }
      return { action: 'update' as const, modal: failedModal('interrupted') };
    })
  );
}

function registerSettings(): void {
  const bot = chat();

  bot.onAction(
    ids.github.configure,
    guarded(async (event) => {
      const { userId } = event.user;
      const settings = await getGitHubSettings(userId);
      try {
        await slack.webClient.views.open({
          trigger_id: event.triggerId ?? '',
          view: configureView(settings),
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
    ids.github.scope,
    guarded(async (event) => {
      const view = viewAction.safeParse(event.raw).data?.view;
      if (!view) {
        return;
      }
      const threads = event.value === 'threads';
      // The view still shows the scope from before this switch.
      const drawn = `${ids.github.permission}_${threads ? 'dm' : 'threads'}`;
      try {
        await slack.webClient.views.update({
          hash: view.hash,
          view_id: view.id,
          view: configureView({
            permission: githubPermissionSchema.parse(
              view.state?.values[drawn]?.[ids.github.permission]
                ?.selected_option?.value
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
    ids.github.configureModal,
    guarded(async (event) => {
      await setGitHubSettings({
        permission: githubPermissionSchema.parse(
          event.values[ids.github.permission]
        ),
        threads: event.values[ids.github.scope] === 'threads',
        userId: event.user.userId,
      });
      // Slack drops a modal submission not acked within 3 seconds.
      refreshHome(event.user.userId);
    })
  );

  bot.onAction(
    ids.github.disconnect,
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

export function registerGitHub(): void {
  registerConnect();
  registerSettings();
}
