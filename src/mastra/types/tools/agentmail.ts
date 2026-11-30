import { z } from 'zod';

const isoDatetime = z.iso
  .datetime({ offset: true })
  .optional()
  .describe('ISO datetime.');
export const dateRange = { before: isoDatetime, after: isoDatetime };
