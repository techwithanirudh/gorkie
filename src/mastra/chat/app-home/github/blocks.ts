import { env } from '@/env';
import type {
  GitHubCredential,
  GitHubPermission,
  HomeSection,
} from '../../../types';
import { button, heading, note } from '../blocks';
import { PRESETS } from '../presets';
import { ids } from './ids';

export function githubBlocks({
  credential,
  installations,
  permission,
  threads,
  unreadable,
}: {
  credential: GitHubCredential | undefined;
  installations: number | undefined;
  permission: GitHubPermission;
  threads: boolean;
  unreadable: boolean;
}): HomeSection {
  const scope = threads ? '  ·  `runs in shared threads`' : '';
  let status = 'Not connected';
  let detail = '';
  if (unreadable) {
    status = 'Unavailable';
    detail =
      'Gorkie could not read your stored connection, so GitHub tools will not run. Disconnect and sign in again to replace it.';
  } else if (credential && installations === undefined) {
    status = `Connected as *${credential.login}*`;
    detail = `${PRESETS[permission].status}${scope}  ·  Gorkie could not check which repositories it can reach just now`;
  } else if (credential && installations) {
    status = `Connected as *${credential.login}*`;
    detail = `${PRESETS[permission].status}${scope}  ·  Gorkie uses your GitHub account`;
  } else if (credential) {
    status = `Connected as *${credential.login}*`;
    detail = `Not installed on any repositories, so Gorkie cannot reach code${scope}  ·  <https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new|choose repositories>`;
  }

  const connected = Boolean(credential) || unreadable;

  return {
    fixed: [
      heading('GitHub'),
      note(`${status}. ${detail}`.trim()),
      {
        type: 'actions',
        elements: connected
          ? [
              button({ id: ids.connect, label: 'Reconnect' }),
              button({ id: ids.configure, label: 'Configure' }),
              button({
                id: ids.disconnect,
                label: 'Disconnect',
                confirm: {
                  title: 'Disconnect GitHub?',
                  text: "Gorkie forgets your sign-in and stops using GitHub. The app stays installed on your repositories until you remove it in GitHub's settings.",
                  yes: 'Disconnect',
                  no: 'Cancel',
                },
              }),
            ]
          : [button({ id: ids.connect, label: 'Connect' })],
      },
    ],
  };
}
