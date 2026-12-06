import { stringifyMarkdown, toPlainText } from 'chat';
import type { Element, ElementContent, RootContent, Text } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { defaultHandlers, type Options, toMdast } from 'hast-util-to-mdast';
import type { Root } from 'mdast';

export interface CanvasTableBlock {
  header: string[];
  rows: string[][];
  type: 'table';
}

export type CanvasBlock =
  | { level: 1 | 2 | 3; markdown: string; text: string; type: 'heading' }
  | { markdown: string; type: 'markdown' }
  | CanvasTableBlock;

const headingLevels: Record<string, 1 | 2 | 3> = { h1: 1, h2: 2, h3: 3 };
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

// In a cell, a <br> separates lines that come back joined by <br>.
const cellConversion: Options = {
  ...conversion,
  handlers: {
    ...conversion.handlers,
    br: () => ({ type: 'html', value: '\n' }),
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
  if (
    !/^(a|b|blockquote|br|code|col|colgroup|control|del|div|em|h[1-3]|hr|i|img|li|lnk|ol|p|pre|s|section|span|strong|table|tbody|td|th|thead|tr|ul)$/.test(
      node.tagName
    )
  ) {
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
  nodes,
  options,
}: {
  nodes: ElementContent[];
  options: Options;
}): Root {
  const tree = toMdast({ children: nodes, type: 'root' }, options);
  return tree.type === 'root' ? tree : { children: [], type: 'root' };
}

function markdown(tree: Root): string {
  return stringifyMarkdown(tree, { bullet: '-', emphasis: '_' }).trim();
}

// Canvas markdown writes a cell's paragraphs and list items as lines joined
// by <br>, so each comes back as one line here. A list item's trailing <br>
// carries nothing.
function cellText(cell: Element): string {
  return markdown(
    toMarkdownRoot({ nodes: cell.children, options: cellConversion })
  )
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
    const tree = toMarkdownRoot({ nodes: [node], options: conversion });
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
    .map((block) => {
      if (block.type !== 'table') {
        return block.markdown;
      }
      const header = block.header.map(escapeCell);
      return [
        `| ${header.join(' | ')} |`,
        `| ${header.map(() => '---').join(' | ')} |`,
        ...block.rows.map((row) => `| ${row.map(escapeCell).join(' | ')} |`),
      ].join('\n');
    })
    .filter((value) => value.length > 0)
    .join('\n\n');
}

export function tableBlocks(
  blocks: CanvasBlock[]
): { block: CanvasTableBlock; index: number }[] {
  return blocks.flatMap((block, index) =>
    block.type === 'table' ? [{ block, index }] : []
  );
}
