import { env } from '@/env';
import type {
  GitHubCredential,
  GitHubSettings,
  HomeSection,
} from '../../../types';
import { button, heading, note } from '../blocks';
import { PRESETS } from '../presets';
import { ids } from './ids';

export function githubBlocks({
  github,
  installations,
}: {
  github:
    | (GitHubSettings & { credential: GitHubCredential | undefined })
    | undefined;
  installations: number | undefined;
}): HomeSection {
  let status = 'Not connected';
  let detail = '';
  if (!github) {
    status = 'Unavailable';
    detail =
      'Gorkie could not read your stored connection, so GitHub tools will not run. Disconnect and sign in again to replace it.';
  } else if (github.credential) {
    const scope = github.threads ? '  ·  `runs in shared threads`' : '';
    status = `Connected as *${github.credential.login}*`;
    detail =
      installations === 0
        ? `Not installed on any repositories, so Gorkie cannot reach code${scope}  ·  <https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new|choose repositories>`
        : `${PRESETS[github.permission].status}${scope}  ·  ${installations === undefined ? 'Gorkie could not check which repositories it can reach just now' : 'Gorkie uses your GitHub account'}`;
  }

  return {
    fixed: [
      heading('GitHub'),
      note(`${status}. ${detail}`.trim()),
      {
        type: 'actions',
        elements:
          !github || github.credential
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
