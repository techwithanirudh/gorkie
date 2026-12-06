import { request } from 'node:https';
import type { AttachmentTransport } from '@chat-adapter/slack';

// Slack serves attachments, and their redirects, from these domains.
const slackFileHosts = ['slack.com', 'slack-edge.com', 'slack-files.com'];

const isSlackFileHost = (hostname: string) =>
  slackFileHosts.some(
    (host) => hostname === host || hostname.endsWith(`.${host}`)
  );

// The adapter's default transport passes https.request a custom DNS lookup.
// Under Bun that connects by bare IP without the TLS server name, so every
// attachment download fails with ERR_TLS_CERT_ALTNAME_INVALID. This one keeps
// the hostname and guards by refusing any host outside Slack instead.
export const slackFileTransport: AttachmentTransport = (
  ...[url, signal, headers]: Parameters<AttachmentTransport>
) =>
  new Promise((resolve, reject) => {
    if (url.protocol !== 'https:' || !isSlackFileHost(url.hostname)) {
      reject(new Error(`Refusing to fetch a non-Slack file URL: ${url.host}`));
      return;
    }
    const outgoing = request(url, { agent: false, headers, signal }, resolve);
    outgoing.on('error', reject);
    outgoing.end();
  });
