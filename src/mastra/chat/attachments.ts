import type { Message } from 'chat';
import { parseMarkdown } from 'chat';
import { formatBytes } from '../lib/media';

export function attachments(message: Message): Message {
  if (message.attachments.length === 0) {
    return message;
  }

  const text = [
    message.text,
    'Slack attachments:',
    ...message.attachments.map((attachment, i) => {
      const details = [
        attachment.name ?? `file-${i + 1}`,
        attachment.mimeType,
        attachment.size ? formatBytes(attachment.size) : undefined,
        attachment.url,
      ].filter(Boolean);
      return `- ${details.join(', ')}`;
    }),
    'If a file is not already shown or saved in this message, or you need it in the sandbox, call get_slack_file with its Slack file id or URL.',
  ]
    .filter(Boolean)
    .join('\n\n');
  message.text = text;
  message.formatted = parseMarkdown(text);
  return message;
}
