import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { spendSlackCall } from '../../lib/slack-budget';
import { slackError } from '../../lib/slack-error';
import {
  type CanvasBlock,
  type CanvasTableBlock,
  canvasIdSchema,
  type TableMatch,
  tableMatchSchema,
} from '../../types/tools/canvas';
import { input, output } from '../../types/tools/index';
import { blocksToMarkdown, canvasHtmlToBlocks, tableBlocks } from './html';
import {
  canvasReadOnlyMessage,
  canvasWriteNeedsApproval,
  readCanvasHtml,
} from './utils';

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

// Cells are read back as markdown, so a plain # arrives as \#.
function plain(cell: string): string {
  return cell.replace(/\\(?=[^\p{L}\p{N}\s])/gu, '').trim();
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
    plain(
      match.by === 'section'
        ? headingAbove({ blocks, index: table.index })
        : (table.block.rows[0]?.[0] ?? '')
    );
  const wanted = plain(
    match.by === 'section' ? match.header : match.text
  ).toLowerCase();
  const matches = tables.filter((table) => key(table).toLowerCase() === wanted);
  const [target] = matches;
  if (!target) {
    const found = tables.map(key).filter(Boolean).join(', ');
    throw new Error(
      match.by === 'section'
        ? `No table sits under a heading called "${match.header}". Tables sit under: ${found || 'no headings at all'}.`
        : `No table starts with the first cell "${match.text}". Tables start with: ${found || 'no data rows at all'}.`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} tables match that ${match.by === 'section' ? 'heading' : 'first cell'}, so nothing was changed. Match by index instead, one of: ${matches.map((table) => tables.indexOf(table)).join(', ')}.`
    );
  }
  return target;
}

function patchTable({
  table,
  header = table.header,
  rows = table.rows,
}: {
  table: CanvasTableBlock;
  header?: string[];
  rows?: string[][];
}): CanvasTableBlock {
  for (const [index, row] of rows.entries()) {
    if (row.length !== header.length) {
      throw new Error(
        `Row ${index} has ${row.length} cells but the table has ${header.length} columns. Every row needs one cell per column.`
      );
    }
  }
  return { header, rows, type: 'table' };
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
      table.block.header.map(plain).join('\u0000') ===
        expected.header.map(plain).join('\u0000') &&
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
  inputSchema: input({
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
  }).refine(({ header, rows }) => header || rows, {
    message: 'Provide header, rows, or both.',
  }),
  outputSchema: output({
    canvasId: z.string(),
    tableIndex: z.number().int(),
    header: z.array(z.string()),
    rowCount: z.number().int(),
    markdown: z.string().optional(),
  }),
  requireApproval: ({ canvasId, dryRun }, ctx) =>
    !dryRun &&
    canvasWriteNeedsApproval({
      canvasId,
      requestContext: ctx?.requestContext,
    }),
  transform: {
    display: {
      input: () => ({ summary: 'updating a canvas table' }),
    },
  },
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
    const target = findTable({ blocks, match, tables });

    const next = patchTable({ table: target.block, header, rows });
    const markdown = blocksToMarkdown(
      blocks.map((block, index) => (index === target.index ? next : block))
    );
    const result = {
      canvasId,
      header: next.header,
      rowCount: next.rows.length,
      tableIndex: tables.indexOf(target),
    };

    if (dryRun) {
      return { ...result, markdown };
    }

    await slack.webClient.canvases
      .edit({
        canvas_id: canvasId,
        changes: [
          {
            operation: 'replace',
            document_content: { type: 'markdown', markdown },
          },
        ],
      })
      .catch((error: unknown) => {
        if (slackError(error) === 'restricted_action') {
          throw new Error(canvasReadOnlyMessage(canvasId), { cause: error });
        }
        throw error;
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
