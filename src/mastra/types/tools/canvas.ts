export interface CanvasTableBlock {
  header: string[];
  rows: string[][];
  type: 'table';
}

export type CanvasBlock =
  | { level: 1 | 2 | 3; text: string; type: 'heading' }
  | { text: string; type: 'paragraph' }
  | { items: string[]; ordered: boolean; type: 'list' }
  | CanvasTableBlock
  | { text: string; type: 'code' }
  | { text: string; type: 'quote' }
  | { type: 'rule' };
