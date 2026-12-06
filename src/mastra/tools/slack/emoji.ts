import { readResponseWithSizeLimit } from '@ai-sdk/provider-utils';
import type { RequestContext } from '@mastra/core/request-context';
import type { E2BSandbox } from '@mastra/e2b';
import { slack } from '../../chat/client';
import { image } from '../../config';
import { viewableImageType } from '../../lib/media';
import { spendSlackCall } from '../../lib/slack-budget';
import { sandboxPath } from '../../workspace';
import { safeFilename } from './utils';

let cachedList:
  | { entries: Record<string, string>; expiresAt: number }
  | undefined;

async function emojiList(
  requestContext: RequestContext
): Promise<Record<string, string>> {
  if (!cachedList || cachedList.expiresAt <= Date.now()) {
    spendSlackCall(requestContext);
    const response = await slack.webClient.emoji.list();
    cachedList = {
      entries: response.emoji ?? {},
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
  }
  return cachedList.entries;
}

function isEmojiCdn(url: URL): boolean {
  const host =
    url.hostname === 'emoji.slack-edge.com' ||
    (url.hostname === 'my.slack.com' &&
      /^\/emoji\/[^/]+\/[^/]+$/.test(url.pathname));
  return (
    url.protocol === 'https:' &&
    host &&
    !(url.username || url.password || url.port)
  );
}

export async function downloadEmoji({
  shortcode,
  filename,
  sandbox,
  requestContext,
  signal,
}: {
  shortcode: string;
  filename?: string;
  sandbox: E2BSandbox;
  requestContext: RequestContext;
  signal?: AbortSignal;
}) {
  const name = shortcode.trim().replace(/^:|:$/g, '');
  const entries = await emojiList(requestContext);
  const visited = new Set<string>();
  let current = name;
  let entry = entries[current];
  while (entry?.startsWith('alias:')) {
    if (visited.has(current)) {
      throw new Error(`:${name}: has a circular emoji alias.`);
    }
    visited.add(current);
    current = entry.slice('alias:'.length);
    entry = entries[current];
  }
  if (!entry) {
    throw new Error(
      `:${name}: is not a custom emoji in this workspace. Standard Unicode emoji do not have downloadable Slack files.`
    );
  }
  const url = new URL(entry);
  if (!isEmojiCdn(url)) {
    throw new Error(`Refusing to fetch :${name}: outside Slack's emoji CDN.`);
  }
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok) {
    throw new Error(`Failed to download :${name}: (${response.status}).`);
  }
  const bytes = await readResponseWithSizeLimit({
    response,
    url: url.href,
    maxBytes: image.maxViewBytes,
  });
  const mimeType = viewableImageType(bytes);
  if (!mimeType) {
    throw new Error(
      `:${name}: is not a supported image (png, jpeg, gif, webp).`
    );
  }
  const savedName = safeFilename({
    name: filename ?? `${name}.${mimeType.split('/')[1]}`,
    fallback: 'slack-emoji',
  });
  const path = sandboxPath('downloads', savedName);
  await sandbox.retryOnDead(async () => {
    await sandbox.e2b.files.makeDir(sandboxPath('downloads'));
    await sandbox.e2b.files.write(path, new Uint8Array(bytes).buffer, {
      signal,
    });
  });
  return { path, filename: savedName, mimeType, size: bytes.byteLength };
}
