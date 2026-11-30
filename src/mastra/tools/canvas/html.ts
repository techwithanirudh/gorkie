import { stringifyMarkdown, toPlainText } from 'chat';
import type { Element, ElementContent, RootContent, Text } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { defaultHandlers, type Options, toMdast } from 'hast-util-to-mdast';
import type { Root } from 'mdast';
import type { CanvasBlock, CanvasTableBlock } from '../../types/tools/canvas';

const headingLevels: Record<string, 1 | 2 | 3> = { h1: 1, h2: 2, h3: 3 };
const writableTags = new Set(
  'a b blockquote br code col colgroup control del div em h1 h2 h3 hr i img li lnk ol p pre s section span strong table tbody td th thead tr ul'.split(
    ' '
  )
);
const mention = /(!\[\]\([@#][A-Z0-9]+\))/;

const conversion: Options = {
  handlers: {
    // A Slack emoji renders as <img alt="name"> followed by its :name: text,
    // which is what canvas markdown takes back.
    img: () => undefined,
    lnk: defaultHandlers.a,
  },
  nodeHandlers: {
    // readCanvasHtml has already turned mentions into ![](@U123) text, which
    // would otherwise be escaped on the way out.
    text: (_state, node: Text) =>
      node.value
        .split(mention)
        .filter((part) => part.length > 0)
        .map((part) =>
          mention.test(part)
            ? { alt: '', type: 'image', url: part.slice(4, -1) }
            : { type: 'text', value: part }
        ),
  },
};

function unsupported(tag: string): Error {
  return new Error(
    `This canvas contains a <${tag}> element that can't be written back as canvas markdown, so it was left untouched rather than rewritten with that part dropped. Change single cells with edit_canvas instead, or have someone edit it in Slack.`
  );
}

function assertWritable(node: RootContent): void {
  if (node.type !== 'element') {
    return;
  }
  if (!writableTags.has(node.tagName)) {
    throw unsupported(node.tagName);
  }
  if (
    node.tagName === 'img' &&
    !(
      node.properties.alt &&
      /^$|emoji\.slack-edge\.com|slack-imgs\.com/.test(
        String(node.properties.src ?? '')
      )
    )
  ) {
    throw unsupported('img');
  }
  // Canvas markdown has no checklist syntax that round-trips the ticked state,
  // so a checklist is refused rather than written back as a plain list.
  if (String(node.properties.className ?? '').includes('checklist')) {
    throw unsupported('checklist');
  }
  for (const child of node.children) {
    assertWritable(child);
  }
}

function toMarkdownRoot({
  cell = false,
  nodes,
}: {
  cell?: boolean;
  nodes: ElementContent[];
}): Root {
  const tree = toMdast(
    { children: nodes, type: 'root' },
    cell
      ? {
          ...conversion,
          handlers: {
            ...conversion.handlers,
            br: () => ({ type: 'html', value: '\n' }),
          },
        }
      : conversion
  );
  return tree.type === 'root' ? tree : { children: [], type: 'root' };
}

function markdown(tree: Root): string {
  return stringifyMarkdown(tree, { bullet: '-', emphasis: '_' }).trim();
}

// Canvas markdown writes a cell's paragraphs and list items as lines joined
// by <br>, so each comes back as one line here. A list item's trailing <br>
// carries nothing.
function cellText(cell: Element): string {
  return markdown(toMarkdownRoot({ cell: true, nodes: cell.children }))
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('<br>');
}

function tableBlock(node: Element): CanvasTableBlock {
  const rows = node.children
    .flatMap((child) =>
      child.type === 'element' && /^t(head|body)$/.test(child.tagName)
        ? child.children
        : [child]
    )
    .filter(
      (child): child is Element =>
        child.type === 'element' && child.tagName === 'tr'
    )
    .map((row) =>
      row.children.filter(
        (cell): cell is Element =>
          cell.type === 'element' && /^t[dh]$/.test(cell.tagName)
      )
    );
  const [firstRow, ...bodyRows] = rows;
  if (!firstRow || firstRow.length === 0) {
    throw new Error(
      'This canvas has a table with no cells, so nothing to update.'
    );
  }
  const header = firstRow.map(cellText);
  const body = bodyRows.map((row) => row.map(cellText));
  for (const row of body) {
    if (row.length !== header.length) {
      throw new Error(
        `This canvas has a table row with ${row.length} cells under ${header.length} columns, which canvas markdown can't express, so it was left untouched.`
      );
    }
  }
  return { header, rows: body, type: 'table' };
}

function blocksFrom(nodes: RootContent[]): CanvasBlock[] {
  return nodes.flatMap((node): CanvasBlock[] => {
    if (node.type === 'doctype' || node.type === 'comment') {
      return [];
    }
    if (node.type === 'element' && /^(div|section)$/.test(node.tagName)) {
      return blocksFrom(node.children);
    }
    if (node.type === 'element' && node.tagName === 'table') {
      return [tableBlock(node)];
    }
    const tree = toMarkdownRoot({ nodes: [node] });
    const level =
      node.type === 'element' ? headingLevels[node.tagName] : undefined;
    return level
      ? [
          {
            level,
            markdown: markdown(tree),
            text: toPlainText(tree),
            type: 'heading',
          },
        ]
      : // A paragraph that opens on a <br> would start with a lone hard break.
        [
          {
            markdown: markdown(tree).replace(/^(\\\n)+/, ''),
            type: 'markdown',
          },
        ];
  });
}

function escapeCell(value: string): string {
  return value.replaceAll('\n', ' ').trim().replaceAll('|', '\\|');
}

function tableToMarkdown(block: CanvasTableBlock): string {
  const header = block.header.map(escapeCell);
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (const row of block.rows) {
    lines.push(`| ${row.map(escapeCell).join(' | ')} |`);
  }
  return lines.join('\n');
}

export function canvasHtmlToBlocks(html: string): CanvasBlock[] {
  const tree = fromHtml(html, { fragment: true });
  for (const node of tree.children) {
    assertWritable(node);
  }
  return blocksFrom(tree.children);
}

// Hard breaks come out as backslash-newline, which canvas markdown renders
// as <br>; a literal <br> outside a table cell would be escaped.
export function blocksToMarkdown(blocks: CanvasBlock[]): string {
  return blocks
    .map((block) =>
      block.type === 'table' ? tableToMarkdown(block) : block.markdown
    )
    .filter((value) => value.length > 0)
    .join('\n\n');
}

export function tableBlocks(
  blocks: CanvasBlock[]
): { block: CanvasTableBlock; index: number }[] {
  const tables: { block: CanvasTableBlock; index: number }[] = [];
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'table') {
      tables.push({ block, index });
    }
  }
  return tables;
}
