import { useEffect, useRef, type RefObject } from 'react';

type Seen = { name: string; authored: boolean; open: boolean };
const rawDetails = (root: HTMLElement | null) => [...root?.querySelectorAll<HTMLDetailsElement>('.html-block details') ?? []];
const summary = (node: HTMLDetailsElement) => node.querySelector(':scope > summary')?.textContent ?? '';

/**
 * Keeps raw HTML `<details>` as the reader left them. The upstream HTML block rewrites its markup when the document
 * re-renders (an open section no longer matches its source), and blocks added above it remount it. Sections are matched
 * by summary text, or by position while the summary itself is edited. A changed `open` attribute in the source wins.
 */
export function useKeptDetails(ref: RefObject<HTMLElement | null>): void {
  // Read during render, while the DOM still shows the previous one.
  const before = useRef<Seen[]>([]);
  before.current = rawDetails(ref.current).map(node => ({ name: summary(node), authored: node.dataset.authored === 'true', open: node.open }));
  // Runs after the blocks' own effects have rewritten their markup.
  useEffect(() => {
    const now = rawDetails(ref.current), old = before.current, taken = new Set<Seen>();
    const found = now.map(node => { const match = old.find(item => !taken.has(item) && item.name === summary(node)); if (match) taken.add(match); return match; });
    now.forEach((node, i) => {
      if (node.dataset.authored !== undefined) return; // untouched by this render
      const authored = node.open, match = found[i] ?? (now.length === old.length && !taken.has(old[i]) ? old[i] : undefined);
      node.dataset.authored = String(authored);
      if (match && match.authored === authored) node.open = match.open;
    });
  });
}
