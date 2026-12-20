import Highlighter from '@plannotator/web-highlighter';
import { excludedSelection } from './selection.ts';

const block = 'address, article, aside, blockquote, dd, details, div, dl, dt, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, tbody, td, th, thead, tr, ul';

export function annotationPainter(root: HTMLElement) {
  const painter = new Highlighter({
    $root: root,
    wrapTag: 'mark',
    exceptSelectors: [excludedSelection],
    style: { className: 'annotation-highlight' },
  });
  const { SelectedNodes } = painter.hooks.Render;
  SelectedNodes.tap((_, nodes) => (nodes as ReturnType<typeof SelectedNodes.call>).filter(({ $node }) => {
    // A styled inline mark turns collapsed whitespace next to a block into its own line.
    if (!/^[\t\n\r ]+$/.test($node.textContent ?? '') || $node.parentElement?.closest('pre')) return true;
    return ![$node.previousSibling, $node.nextSibling].some(sibling => sibling instanceof Element && sibling.matches(block));
  }));
  return painter;
}
