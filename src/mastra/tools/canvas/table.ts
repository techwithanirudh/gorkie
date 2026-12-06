import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { channelContext } from '../../lib/context';
import { spendSlackCall } from '../../lib/slack-budget';
import { display } from '../../lib/tool';
import {
  blocksToMarkdown,
  type CanvasBlock,
  type CanvasTableBlock,
  canvasHtmlToBlocks,
  tableBlocks,
} from './html';
import {
  canvasIdSchema,
  canvasWriteNeedsApproval,
  editCanvas,
  readCanvasHtml,
} from './utils';

const tableMatchSchema = z.discriminatedUnion('by', [
  z.object({
    by: z.literal('index'),
    index: z.number().int().min(0).describe('Zero-based table position.'),
  }),
  z.object({
    by: z.literal('section'),
    header: z
      .string()
      .min(1)
      .describe('Text of the heading the table sits under.'),
  }),
  z.object({
    by: z.literal('firstCell'),
    text: z.string().min(1).describe('Text of the first data cell.'),
  }),
]);

type TableMatch = z.infer<typeof tableMatchSchema>;

function headingAbove({
  blocks,
  index,
}: {
  blocks: CanvasBlock[];
  index: number;
}): string {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const block = blocks[cursor];
    if (block?.type === 'heading') {
      return block.text;
    }
  }
  return '';
}

function findTable({
  blocks,
  match,
  tables,
}: {
  blocks: CanvasBlock[];
  match: TableMatch;
  tables: { block: CanvasTableBlock; index: number }[];
}): { block: CanvasTableBlock; index: number } {
  if (tables.length === 0) {
    throw new Error('This canvas has no tables to update.');
  }

  if (match.by === 'index') {
    const target = tables[match.index];
    if (!target) {
      throw new Error(
        `This canvas has ${tables.length} table(s), so index ${match.index} doesn't exist.`
      );
    }
    return target;
  }

  const key = (table: { block: CanvasTableBlock; index: number }) =>
    match.by === 'section'
      ? headingAbove({ blocks, index: table.index })
      : table.block.rows[0]?.[0];
  const wanted = (match.by === 'section' ? match.header : match.text)
    .trim()
    .toLowerCase();
  const target = tables.find(
    (table) => key(table)?.trim().toLowerCase() === wanted
  );
  if (!target) {
    const found = tables.map(key).filter(Boolean).join(', ');
    throw new Error(
      match.by === 'section'
        ? `No table sits under a heading called "${match.header}". Tables sit under: ${found || 'no headings at all'}.`
        : `No table starts with the first cell "${match.text}". Tables start with: ${found || 'no data rows at all'}.`
    );
  }
  return target;
}

async function assertTableWritten({
  canvasId,
  expected,
  currentThreadId,
  tablesBefore,
}: {
  canvasId: string;
  currentThreadId?: string;
  expected: CanvasTableBlock;
  tablesBefore: number;
}): Promise<void> {
  const { html } = await readCanvasHtml({ canvasId, currentThreadId });
  const tables = tableBlocks(canvasHtmlToBlocks(html));
  if (tables.length !== tablesBefore) {
    throw new Error(
      `Wrote canvas ${canvasId} but it now holds ${tables.length} tables instead of ${tablesBefore}, so the rewrite added or lost content. Open the canvas and check it.`
    );
  }
  const written = tables.find(
    (table) =>
      table.block.header.join('\u0000') === expected.header.join('\u0000') &&
      table.block.rows.length === expected.rows.length
  );
  if (!written) {
    throw new Error(
      `Wrote canvas ${canvasId} but can't find the updated table in it afterwards. Open the canvas and check it.`
    );
  }
}

export const updateCanvasTableTool = createTool({
  id: 'update_canvas_table',
  description:
    'Rewrite one existing table in a Slack canvas: add, remove or reorder rows, or change the header. Slack\'s section ids inside a table address single cells, so edit_canvas can change one cell but cannot add or drop a row. This reads the canvas, swaps the table, writes the whole canvas back in one replace, then reads it again to check. The replace gives every block a new id, so comments anchored in the canvas do not survive; for a single cell, edit_canvas on that cell\'s id is lighter. Match by section heading, then firstCell, then index. Mentions stay in ![](@U123) form and emoji as :name:. Separate lines or bullets inside one cell read and write as one string joined by <br>, such as "- a<br>- b". Canvas markdown always writes the first row as a header, so a table that had no header row gets its first row styled as one; tell the person. It refuses, naming the element, when the canvas holds something it cannot write back (images other than emoji, checklists, other embeds).',
  inputSchema: z
    .strictObject({
      canvasId: canvasIdSchema,
      match: tableMatchSchema,
      header: z
        .array(z.string())
        .min(1)
        .optional()
        .describe('New header cells. Omit to keep the existing header.'),
      rows: z
        .array(z.array(z.string()))
        .optional()
        .describe('New data rows. Omit to keep the existing rows.'),
      dryRun: z
        .boolean()
        .default(false)
        .describe('Return the markdown it would write without writing it.'),
    })
    .refine(({ header, rows }) => header || rows, {
      message: 'Provide header, rows, or both.',
    }),
  requireApproval: canvasWriteNeedsApproval,
  transform: display('updating a canvas table'),
  execute: async ({ canvasId, match, header, rows, dryRun }, context) => {
    spendSlackCall(context.requestContext);

    const ctx = channelContext(context.requestContext);
    const { html, title } = await readCanvasHtml({
      canvasId,
      currentThreadId: ctx.threadId,
    });
    const parsed = canvasHtmlToBlocks(html);
    // The HTML starts with the title as an h1, and a replace adds the title
    // again, so writing it back would stack one more heading per update.
    const [first] = parsed;
    const blocks =
      first?.type === 'heading' && first.level === 1 && first.text === title
        ? parsed.slice(1)
        : parsed;
    const tables = tableBlocks(blocks);
    const { block: current, index: tableIndex } = findTable({
      blocks,
      match,
      tables,
    });

    const next: CanvasTableBlock = {
      header: header ?? current.header,
      rows: rows ?? current.rows,
      type: 'table',
    };
    for (const [index, row] of next.rows.entries()) {
      if (row.length !== next.header.length) {
        throw new Error(
          `Row ${index} has ${row.length} cells but the table has ${next.header.length} columns. Every row needs one cell per column.`
        );
      }
    }
    const markdown = blocksToMarkdown(
      blocks.map((block, index) => (index === tableIndex ? next : block))
    );
    const result = {
      canvasId,
      header: next.header,
      rowCount: next.rows.length,
      tableIndex,
    };

    if (dryRun) {
      return { ...result, markdown };
    }

    await editCanvas({
      canvasId,
      change: {
        operation: 'replace',
        document_content: { type: 'markdown', markdown },
      },
    });
    await assertTableWritten({
      canvasId,
      currentThreadId: ctx.threadId,
      expected: next,
      tablesBefore: tables.length,
    });
    return result;
  },
});
