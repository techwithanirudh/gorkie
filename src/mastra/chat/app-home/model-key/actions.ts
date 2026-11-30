import { Modal, TextInput } from 'chat';
import {
  getModelKey,
  removeModelKey,
  setModelKey,
} from '../../../db/queries/model-keys';
import { logger } from '../../../lib/logger';
import { probeModelKey } from '../../../lib/model-key';
import { modelKeyInputSchema } from '../../../types';
import { chat } from '../../instance';
import { guarded } from '../../moderation/gate';
import { publishHome } from '../view';
import { ids } from './ids';

async function saveModelKey({
  userId,
  values,
}: {
  userId: string;
  values: Record<string, string | undefined>;
}): Promise<{ action: 'errors'; errors: Record<string, string> } | undefined> {
  const parsed = modelKeyInputSchema.safeParse({
    apiKey: values.apiKey,
    model: values.model?.trim(),
  });
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const [field] = issue.path;
      if (typeof field === 'string' && !errors[field]) {
        errors[field] = issue.message;
      }
    }
    return { action: 'errors', errors };
  }
  await setModelKey({ key: parsed.data, userId });
  await publishHome(userId);

  // Probe after storing: a model call can outlast Slack's modal-submit ack
  // window. A failed probe lands as the row's lastError on the next publish.
  probeModelKey({ key: parsed.data, userId })
    .then(() => publishHome(userId))
    .catch((error: unknown) => {
      logger.debug('[model-key] background probe failed', { error, userId });
    });
}

export function registerModelKey(): void {
  const bot = chat();

  bot.onAction(
    ids.edit,
    guarded(async (event) => {
      const key = await getModelKey(event.user.userId);
      await event.openModal(
        Modal({
          callbackId: ids.modal,
          title: 'Your Model',
          submitLabel: 'Save',
          children: [
            TextInput({
              id: 'model',
              label: 'Model, as provider/model from models.dev',
              placeholder: 'anthropic/claude-sonnet-4-6',
              initialValue: key && `${key.provider}/${key.model}`,
              maxLength: 200,
            }),
            TextInput({
              id: 'apiKey',
              label: 'API key for that provider',
              maxLength: 2000,
            }),
          ],
        })
      );
    })
  );

  bot.onAction(
    ids.remove,
    guarded(async (event) => {
      await removeModelKey(event.user.userId);
      await publishHome(event.user.userId);
    })
  );

  bot.onModalSubmit(
    ids.modal,
    guarded((event) =>
      saveModelKey({ userId: event.user.userId, values: event.values })
    )
  );
}
