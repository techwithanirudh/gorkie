export interface SlackId {
  channel: string | undefined;
  // The thread root, when a reply's permalink names it.
  threadTs?: string;
  ts: string | undefined;
}

// The Chat SDK Slack adapter spells a conversation as `slack:<channel>` and a
// thread as `slack:<channel>:<ts>` (@chat-adapter/slack encodeThreadId).
const PREFIX = 'slack:';

function timestamp(value: string | undefined): string | undefined {
  if (!value) {
    return;
  }
  const digits = value.replace('.', '');
  return /^\d{16}$/.test(digits)
    ? `${digits.slice(0, 10)}.${digits.slice(10)}`
    : undefined;
}

export function rawId(id: string): string {
  const bare = id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id;
  return bare.split(':')[0] || id;
}

export function chatChannelId(id: string): string {
  return `${PREFIX}${rawId(id)}`;
}

export function parseSlackId(
  input: string | undefined,
  fallback?: { channel?: string }
): SlackId {
  const channel = fallback?.channel ? rawId(fallback.channel) : undefined;
  if (!input) {
    return { channel, ts: undefined };
  }

  const permalink = /archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(input);
  if (permalink?.[1]) {
    // conversations.replies with a reply's ts returns only that reply.
    const threadTs = /[?&]thread_ts=(\d{10}\.\d{6})/.exec(input)?.[1];
    return {
      channel: permalink[1],
      ts: `${permalink[2]}.${permalink[3]}`,
      ...(threadTs ? { threadTs } : {}),
    };
  }

  if (input.startsWith(PREFIX)) {
    const [encoded, ts] = input.slice(PREFIX.length).split(':');
    return { channel: encoded || channel, ts: timestamp(ts) };
  }

  return { channel, ts: timestamp(input) };
}
