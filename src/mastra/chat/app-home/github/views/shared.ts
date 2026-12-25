import type { PlainTextOption } from '@slack/web-api';
import { z } from 'zod';

export const option = ({
  description,
  label,
  value,
}: {
  description: string;
  label: string;
  value: string;
}): PlainTextOption => ({
  text: { type: 'plain_text', text: label },
  description: { type: 'plain_text', text: description },
  value,
});

const viewAction = z.object({
  view: z.object({
    hash: z.string().optional(),
    id: z.string(),
    state: z
      .object({
        values: z.record(
          z.string(),
          z.record(
            z.string(),
            z.looseObject({
              selected_option: z.object({ value: z.string() }).nullish(),
            })
          )
        ),
      })
      .optional(),
  }),
});

export const viewOf = (raw: unknown) => viewAction.safeParse(raw).data?.view;
