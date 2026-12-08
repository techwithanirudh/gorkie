import { logger } from '../lib/logger';
import { registerAppHome } from './app-home';
import { content, slack } from './client';
import { onAgentSessionStopped } from './commands/stop';
import {
  feedbackIds,
  onFeedbackClick,
  recordFeedbackDetails,
} from './feedback';
import { chat } from './instance';
import { registerModeration } from './moderation';
import { guarded } from './moderation/gate';
import { acceptOptIn, optInIds } from './onboarding';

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

  bot.onAction(optInIds.accept, guarded(acceptOptIn));

  bot.onAction(feedbackIds.action, guarded(onFeedbackClick));
  bot.onModalSubmit(
    feedbackIds.modal,
    guarded((event) =>
      recordFeedbackDetails({ comment: event.values['details'], event })
    )
  );
  bot.onModalClose(
    feedbackIds.modal,
    guarded((event) => recordFeedbackDetails({ event }))
  );
}
