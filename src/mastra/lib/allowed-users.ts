import { env } from '@/env';
import { slack } from '../chat/client';
import { chat } from '../chat/instance';
import { optIn } from '../config';
import { membersPageSchema } from '../types/channel';
import { rawId } from './ids';
import { logger } from './logger';

function allowlistKey(channel: string): string {
  return `slack:allowed-users:${channel}`;
}

export async function isUserAllowed(userId: string): Promise<boolean> {
  if (!env.OPT_IN_CHANNEL) {
    return true;
  }
  try {
    const allowedUsers = await chat()
      .getState()
      .get<string[]>(allowlistKey(env.OPT_IN_CHANNEL));
    return allowedUsers?.includes(userId) ?? false;
  } catch (error) {
    logger.warn('[allowlist] failed to read opt-in cache', { error, userId });
    return false;
  }
}

export async function addAllowedUser(userId: string): Promise<void> {
  const channel = env.OPT_IN_CHANNEL;
  if (!channel) {
    return;
  }
  const state = chat().getState();
  const allowedUsers = new Set(
    (await state.get<string[]>(allowlistKey(channel))) ?? []
  );
  const wasAllowed = allowedUsers.has(userId);
  allowedUsers.add(userId);
  await state.set(allowlistKey(channel), [...allowedUsers]);
  if (!wasAllowed) {
    logger.info('[allowlist] user opted in', { channel, userId });
  }
}

async function refreshAllowlist(channel: string): Promise<void> {
  const allowedUsers = new Set<string>();
  for await (const page of slack.webClient.paginate('conversations.members', {
    channel,
    limit: 200,
  })) {
    for (const member of membersPageSchema.safeParse(page).data?.members ??
      []) {
      allowedUsers.add(member);
    }
  }
  await chat()
    .getState()
    .set(allowlistKey(channel), [...allowedUsers]);
  logger.info('[allowlist] opt-in cache built', { count: allowedUsers.size });
}

export async function buildAllowlist(): Promise<void> {
  const channel = env.OPT_IN_CHANNEL;
  if (!channel) {
    return;
  }

  chat().onMemberJoinedChannel(async (event) => {
    if (rawId(event.channelId) === channel) {
      await addAllowedUser(event.userId).catch((error: unknown) => {
        logger.warn('[allowlist] failed to add a member who joined', {
          channel,
          error,
          userId: event.userId,
        });
      });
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
