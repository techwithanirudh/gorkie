import type { ModalResponse, ModalSubmitEvent } from 'chat';
import { logger } from '../../lib/logger';
import { guarded } from '../moderation/gate';

// Chat SDK swallows a thrown submit handler and Slack closes the modal as if
// it saved, so a failure has to come back as a field error.
export const guardedSave =
  ({
    field,
    save,
  }: {
    field: string;
    save: (event: ModalSubmitEvent) => Promise<ModalResponse | undefined>;
  }) =>
  async (event: ModalSubmitEvent): Promise<ModalResponse | undefined> => {
    try {
      return await guarded(save)(event);
    } catch (error) {
      logger.error('[app-home] could not save a modal', {
        callbackId: event.callbackId,
        error,
        userId: event.user.userId,
      });
      return {
        action: 'errors',
        errors: {
          [field]: "Couldn't save this just now. Try again in a minute.",
        },
      };
    }
  };
