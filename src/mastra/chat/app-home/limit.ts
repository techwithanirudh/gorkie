import type { Block, HomeSection } from '../../types';

export function fitHome(sections: HomeSection[]): Block[] {
  const reserved = sections.filter((section) => section.rows?.length).length;
  // Slack caps an App Home view at 100 blocks.
  let budget =
    100 -
    sections.reduce(
      (total, section) =>
        total + section.fixed.length + (section.trailing?.length ?? 0),
      0
    ) -
    reserved;

  return sections.flatMap((section) => {
    const rows = section.rows ?? [];
    let taken = 0;
    for (const row of rows) {
      if (row.length > budget) {
        break;
      }
      budget -= row.length;
      taken++;
    }
    const dropped = rows.length - taken;
    return [
      ...section.fixed,
      ...rows.slice(0, taken).flat(),
      ...(dropped > 0 && section.overflow ? [section.overflow(dropped)] : []),
      ...(section.trailing ?? []),
    ];
  });
}
