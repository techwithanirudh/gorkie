import { limitResetNote, usageLine } from '../../lib/limits';
import type { HomeSection } from '../../types';
import { heading, note, section } from './blocks';

export function usageBlocks(
  usage: Parameters<typeof usageLine>[0][]
): HomeSection {
  return {
    fixed: [
      heading('Usage Limits'),
      section(usage.map(usageLine).join('\n')),
      note(limitResetNote),
    ],
    trailing: [{ type: 'divider' }],
  };
}
