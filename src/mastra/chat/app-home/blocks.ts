import type { HomeSection } from '../../types';

export const section = (text: string) => ({
  type: 'section' as const,
  text: { type: 'mrkdwn' as const, text },
});

export const heading = (title: string) => section(`*${title}*`);

export const note = (text: string) => ({
  type: 'context',
  elements: [{ type: 'mrkdwn', text }],
});

export const unavailable = (title: string): HomeSection => ({
  fixed: [
    heading(title),
    note('Could not load this just now. Open the Home tab again in a minute.'),
  ],
});

export const button = ({
  confirm,
  id,
  label,
  value,
}: {
  confirm?: { no: string; text: string; title: string; yes: string };
  id: string;
  label: string;
  value?: string;
}) => ({
  type: 'button',
  text: { type: 'plain_text', text: label },
  action_id: id,
  value,
  ...(confirm && {
    style: 'danger',
    confirm: {
      title: { type: 'plain_text', text: confirm.title },
      text: { type: 'mrkdwn', text: confirm.text },
      confirm: { type: 'plain_text', text: confirm.yes },
      deny: { type: 'plain_text', text: confirm.no },
    },
  }),
});
