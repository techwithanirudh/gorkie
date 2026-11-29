import type { Author, Thread } from 'chat';
import { logger } from '../lib/logger';
import { slack } from './client';

export async function notify({
  messageId,
  text,
  thread,
  user,
}: {
  messageId: string;
  text: string;
  thread: Thread<unknown> | null;
  user: Author;
}): Promise<void> {
  if (!thread) {
    return;
  }
  // A message at the top of a channel roots its own thread, where nobody
  // looks, so the notice goes to the channel instead.
  const target =
    slack.decodeThreadId(thread.id).threadTs === messageId
      ? thread.channel
      : thread;
  await target
    .postEphemeral(user, text, { fallbackToDM: false })
    .catch((error: unknown) =>
      logger.warn('[chat] could not send a notice', {
        error,
        threadId: thread.id,
        userId: user.userId,
      })
    );
}
