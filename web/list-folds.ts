import type { Block } from '@plannotator/ui/types';
import { computeListIndices } from '@plannotator/ui/utils/parser';

export type ListItemGroup = { block: Block; orderedIndex: number | null; key: string; children: ListItemGroup[] };

/** Preserve flat-run numbering while grouping descendants; identities do not depend on source positions. */
export function groupListItems(blocks: Block[], context: string, occurrences = new Map<string, number>()): ListItemGroup[] {
  const roots: ListItemGroup[] = [], parents: Array<{ item: ListItemGroup; path: Array<[string, number]> }> = [];
  const indices = computeListIndices(blocks);
  blocks.forEach((block, i) => {
    while (parents.length && (parents.at(-1)!.item.block.level ?? 0) >= (block.level ?? 0)) parents.pop();
    const parent = parents.at(-1), path = parent?.path ?? [];
    const label = JSON.stringify([context, ...path, block.content]);
    const occurrence = occurrences.get(label) ?? 0;
    occurrences.set(label, occurrence + 1);
    const nextPath: Array<[string, number]> = [...path, [block.content, occurrence]];
    const item: ListItemGroup = { block, orderedIndex: indices[i], key: `list:${JSON.stringify([context, ...nextPath])}`, children: [] };
    (parent?.item.children ?? roots).push(item);
    parents.push({ item, path: nextPath });
  });
  return roots;
}

/** The upstream parser can merge dedented parent prose into its last child item. */
export function canFoldList(block: Block, lines: readonly string[]): boolean {
  const first = lines[block.startLine - 1]?.match(/^(\s*)(?:[-*]|\d+\.)\s+/);
  if (!first) return false;
  const width = (text: string) => text.replaceAll('\t', '  ').length;
  const indent = width(first[1]), contentColumn = width(first[0]);
  let hasChild = false;
  for (let i = block.startLine; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const leading = width(line.match(/^\s*/)?.[0] ?? '');
    if (leading <= indent) break;
    if (/^\s*(?:[-*]|\d+\.)\s/.test(line)) hasChild = true;
    // shortcut: keep ambiguous parents open until the parser exposes continuation ownership.
    else if (hasChild && leading <= contentColumn) return false;
  }
  return true;
}
