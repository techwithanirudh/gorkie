import { limitResetNote, usage, usageLine } from '../../lib/limits';
import type { SharedCommand } from '../../types';

export const limits: SharedCommand = async ({ userId }) =>
  [
    '*usage limits*',
    ...(await usage(userId)).map(usageLine),
    limitResetNote,
  ].join('\n');
