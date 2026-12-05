export type Block = Record<string, unknown>;

export interface HomeSection {
  fixed: Block[];
  overflow?: (dropped: number) => Block;
  rows?: Block[][];
  trailing?: Block[];
}
