import type { ModelKey } from '../../../types';
import { heading, note, section } from '../blocks';
import type { HomeSection } from '../limit';
import { ids } from './ids';

export function modelKeyBlocks(
  key: (Omit<ModelKey, 'apiKey'> & { lastError?: string }) | undefined
): HomeSection {
  return {
    fixed: [
      heading('Your Model'),
      ...(key
        ? [
            section(`\`${key.provider}/${key.model}\``),
            note(
              'Gorkie answers you with this model on your key first, and only falls back to its own models if that fails. Turns on your key do not count toward your usage limits.'
            ),
            ...(key.lastError ? [note(`:warning: ${key.lastError}`)] : []),
          ]
        : [
            note(
              'None yet. Gorkie uses its own models. Add a provider key from models.dev to use your own model, without the token limit.'
            ),
          ]),
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: key ? 'Change' : 'Add' },
            action_id: ids.edit,
          },
          ...(key
            ? [
                {
                  type: 'button',
                  text: { type: 'plain_text', text: 'Remove' },
                  action_id: ids.remove,
                  style: 'danger',
                  confirm: {
                    title: { type: 'plain_text', text: 'Remove your key?' },
                    text: {
                      type: 'plain_text',
                      text: 'This deletes your stored key. Gorkie goes back to its own models for you.',
                    },
                    confirm: { type: 'plain_text', text: 'Remove' },
                    deny: { type: 'plain_text', text: 'Keep' },
                  },
                },
              ]
            : []),
        ],
      },
    ],
    trailing: [{ type: 'divider' }],
  };
}
