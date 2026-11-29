import { logger } from '../lib/logger';
import { registerAppHome } from './app-home';
import { slack } from './client';
import { onAgentSessionStopped } from './commands/stop';
import { content } from './content';
import {
  feedbackIds,
  onFeedbackClick,
  recordFeedbackDetails,
} from './feedback';
import { chat } from './instance';
import { registerModeration } from './moderation';
import { ignoringBannedUsers } from './moderation/gate';
import { acceptOptIn } from './onboarding';

export function registerEvents(): void {
  const bot = chat();

  bot.onAssistantContextChanged((event) =>
    slack
      .setSuggestedPrompts(event.channelId, event.threadTs, content.starters)
      .catch((error: unknown) =>
        logger.error('[events] setSuggestedPrompts failed', { error })
      )
  );

  bot.onAgentSessionStopped(onAgentSessionStopped);

  registerAppHome();
  registerModeration();

  bot.onAction('opt_in_accept', ignoringBannedUsers(acceptOptIn));

  bot.onAction(feedbackIds.action, ignoringBannedUsers(onFeedbackClick));
  bot.onModalSubmit(
    feedbackIds.modal,
    ignoringBannedUsers((event) =>
      recordFeedbackDetails({ comment: event.values.details, event })
    )
  );
  bot.onModalClose(
    feedbackIds.modal,
    ignoringBannedUsers((event) => recordFeedbackDetails({ event }))
  );
}
