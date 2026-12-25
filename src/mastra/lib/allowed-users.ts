import { env } from '@/env';
import { slack } from '../chat/client';
import { chat } from '../chat/instance';
import { optIn } from '../config';
import { membersPageSchema } from '../types';
import { rawId } from './ids';
import { logger } from './logger';

let allowedUsers = new Set<string>();
// Filled by joins while a refresh reads the members, so it cannot drop them.
const joined = new Set<string>();

export function isUserAllowed(userId: string): boolean {
  return !env.OPT_IN_CHANNEL || allowedUsers.has(userId);
}

export function addAllowedUser(userId: string): void {
  if (!env.OPT_IN_CHANNEL) {
    return;
  }
  if (!allowedUsers.has(userId)) {
    logger.info('[allowlist] user opted in', {
      channel: env.OPT_IN_CHANNEL,
      userId,
    });
  }
  allowedUsers.add(userId);
  joined.add(userId);
}

async function refreshAllowlist(channel: string): Promise<void> {
  joined.clear();
  const members = new Set<string>();
  for await (const page of slack.webClient.paginate('conversations.members', {
    channel,
    limit: 200,
  })) {
    for (const member of membersPageSchema.safeParse(page).data?.members ??
      []) {
      members.add(member);
    }
  }
  allowedUsers = new Set([...members, ...joined]);
  logger.info('[allowlist] opt-in cache built', { count: allowedUsers.size });
}

export async function buildAllowlist(): Promise<void> {
  const channel = env.OPT_IN_CHANNEL;
  if (!channel) {
    return;
  }

  chat().onMemberJoinedChannel((event) => {
    if (rawId(event.channelId) === channel) {
      addAllowedUser(event.userId);
    }
  });

  try {
    await refreshAllowlist(channel);
  } catch (error) {
    throw new Error('Failed to build opt-in allowlist', { cause: error });
  }
  // Chat SDK has no leave event, so a rebuild is what drops people who left or
  // were removed from the channel.
  setInterval(() => {
    refreshAllowlist(channel).catch((error: unknown) => {
      logger.warn('[allowlist] failed to refresh the opt-in cache', {
        channel,
        error,
      });
    });
  }, optIn.refreshMs).unref();
}
