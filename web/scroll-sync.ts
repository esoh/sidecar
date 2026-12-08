import type { EditorView } from '@codemirror/view';

/** The same block (or gap) as a pixel span in each pane's scroll-content coordinates. */
export type Segment = { source: [number, number]; preview: [number, number] };
export type Heights = { scrollHeight: number; clientHeight: number };
type Side = 'source' | 'preview';
/** How long a pane the sync just scrolled ignores scroll events (its echo and CodeMirror's height corrections). */
export const QUIET_MS = 100;
/** How long the alignment markers stay lit after the last scroll. */
export const MARKER_MS = 500;
/** How long after a wheel, touch or key a scroll still counts as the user's, while a re-enabled sync waits for one. */
const GESTURE_MS = 500;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/**
 * Where in the viewport (0 = top, 1 = bottom) the panes are aligned: `f`, except near the ends of the document, where it
 * eases to the top or bottom edge so both panes reach their ends together. Each zone is only as long as the anchor must
 * travel (`f` or `1 - f` of a screen), shrunk in a document under one screen of scrolling so the zones never overlap.
 */
export function anchorFraction(scrollTop: number, scrollHeight: number, clientHeight: number, f: number): number {
  const max = scrollHeight - clientHeight;
  if (max <= 0) return f;
  const s = Math.min(1, max / clientHeight), top = s * f * clientHeight, bottom = s * (1 - f) * clientHeight;
  if (scrollTop < top) return f * Math.max(scrollTop / top, 0);
  if (max - scrollTop < bottom) return 1 - (1 - f) * Math.max((max - scrollTop) / bottom, 0);
  return f;
}

/**
 * `f` for one pane, restated so mid-document both panes align the same number of pixels down: `f` of the shorter viewport
 * (the Vim status bar shortens the source). A hidden pane (height 0) does not count.
 */
export function paneFraction(clientHeight: number, otherHeight: number, f: number): number {
  return clientHeight && otherHeight ? f * Math.min(1, otherHeight / clientHeight) : f;
}

/** The viewport's anchor point, in scroll-content coordinates. */
export function anchorY(scrollTop: number, scrollHeight: number, clientHeight: number, f: number): number {
  return scrollTop + clientHeight * anchorFraction(scrollTop, scrollHeight, clientHeight, f);
}

/** Maps a pixel position to the same fraction of the paired segment on the other side. */
export function mapY(segments: Segment[], from: Side, y: number): number {
  const to: Side = from === 'source' ? 'preview' : 'source';
  if (!segments.length) return y;
  const hit = segments.find(segment => y < segment[from][1]) ?? segments[segments.length - 1];
  const [a, b] = hit[from], span = b - a;
  return hit[to][0] + (span > 0 ? Math.min(Math.max((y - a) / span, 0), 1) : 0) * (hit[to][1] - hit[to][0]);
}

/** The scrollTop that puts the target's anchor on the point matching the leader's anchor. */
export function targetScrollTop(segments: Segment[], from: Side, scrollTop: number, fromHeights: Heights, toHeights: Heights, f: number): number {
  const y = mapY(segments, from, anchorY(scrollTop, fromHeights.scrollHeight, fromHeights.clientHeight, paneFraction(fromHeights.clientHeight, toHeights.clientHeight, f)));
  const { scrollHeight, clientHeight } = toHeights, toF = paneFraction(clientHeight, fromHeights.clientHeight, f);
  // Inverse of anchorY, which increases with scrollTop: bisect.
  let lo = 0, hi = Math.max(0, scrollHeight - clientHeight);
  if (y <= 0) return 0;
  if (y >= anchorY(hi, scrollHeight, clientHeight, toF)) return hi;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (anchorY(mid, scrollHeight, clientHeight, toF) < y) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** A range over a collapsed <details> still reports its hidden content's boxes; cut the rect down to what is shown. */
function visibleRect(wrapper: HTMLElement, rect: DOMRect): { top: number; bottom: number; height: number } {
  if (!wrapper.querySelector('details:not([open])')) return rect;
  let bottom = rect.top;
  for (const node of wrapper.querySelectorAll('*')) if (node.checkVisibility?.() ?? node.getClientRects().length > 0) bottom = Math.max(bottom, node.getBoundingClientRect().bottom);
  return { top: rect.top, bottom, height: bottom - rect.top };
}

/** Inside a collapsed <details>, outside its summary: laid out stale or not at all, so it takes no space. */
function folded(node: Element): boolean {
  for (let d = node.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])') ?? null) {
    if (!d.querySelector(':scope > summary')?.contains(node)) return true;
  }
  return false;
}

function buildSegments(view: EditorView, preview: HTMLElement): Segment[] {
  const scroller = view.scrollDOM, doc = view.state.doc;
  const sourceBase = view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const previewBase = preview.scrollTop - preview.getBoundingClientRect().top;
  const wrappers = [...preview.querySelectorAll<HTMLElement>('[data-source-line]')];
  const segments: Segment[] = [];
  let s = 0, p = 0;
  const push = (sourceEnd: number, previewEnd: number, block: boolean) => {
    const source: [number, number] = [s, Math.max(s, sourceEnd)], previewSpan: [number, number] = [p, Math.max(p, previewEnd)];
    if (block || source[1] > source[0] || previewSpan[1] > previewSpan[0]) segments.push({ source, preview: previewSpan });
    s = source[1]; p = previewSpan[1];
  };
  wrappers.forEach((wrapper, i) => {
    const line = Number(wrapper.dataset.sourceLine);
    if (!(line >= 1 && line <= doc.lines) || folded(wrapper)) return;
    const range = document.createRange();
    range.selectNodeContents(wrapper);
    const rect = visibleRect(wrapper, range.getBoundingClientRect());
    if (!rect.height) return; // collapsed or hidden
    let last = Math.min(Number(wrappers[i + 1]?.dataset.sourceLine ?? doc.lines + 1) - 1, doc.lines);
    while (last > line && !doc.line(last).text.trim()) last--;
    last = Math.max(last, line);
    push(view.lineBlockAt(doc.line(line).from).top + sourceBase, rect.top + previewBase, false);
    push(view.lineBlockAt(doc.line(last).from).bottom + sourceBase, rect.bottom + previewBase, true);
  });
  push(scroller.scrollHeight, preview.scrollHeight, false);
  return segments;
}

/**
 * Keeps the source and preview scrolled to the same passage: whichever pane the user scrolls (or the source while
 * typing) leads. The panes' blocks are measured in pixels, so wrapped paragraphs and images line up. The optional markers
 * are small triangles whose tip is moved to each pane's current alignment line, lit while either pane scrolls. Returns `refresh`
 * (re-measure and re-align now, for a changed alignment line), `hold` (keep the leader while the divider is dragged, since
 * the rewrapping panes scroll on their own), `setSynced` and `dispose`. Turned off, the panes scroll independently; turned
 * back on, neither moves until the user scrolls one, which then leads.
 */
export function syncScroll(source: EditorView, preview: HTMLElement, fraction: () => number, markers?: Record<Side, HTMLElement | null>): { refresh: () => void; hold: (on: boolean) => void; setSynced: (on: boolean) => void; dispose: () => void } {
  const scroller = source.scrollDOM;
  const el = { source: scroller, preview } as Record<Side, HTMLElement>;
  let segments: Segment[] = [], leader: Side = 'source', frame = 0;
  // A pane the sync just scrolled ignores scroll events for a moment: its own echo, and CodeMirror's height corrections after it.
  const quiet: Record<Side, number> = { source: 0, preview: 0 };
  const heights = (side: Side): Heights => ({ scrollHeight: el[side].scrollHeight, clientHeight: el[side].clientHeight });

  // 'waiting': turned back on, but nothing realigns until the user scrolls.
  let mode: 'on' | 'waiting' | 'off' = 'on';
  // What can make the next scroll the user's own, as opposed to layout: a pointer held on a pane (scrollbar drag, selection
  // autoscroll), or a recent wheel, touch or key. A key that edited the source is typing, not scrolling.
  let pressed: Side | null = null, gesture: { side: Side; until: number; doc: unknown } | null = null;
  const userScroll = (side: Side) => pressed === side || (gesture?.side === side && performance.now() < gesture.until && (!gesture.doc || gesture.doc === source.state.doc));

  let idle = 0;
  const place = () => {
    for (const side of ['source', 'preview'] as const) {
      const marker = markers?.[side], { scrollHeight, clientHeight } = heights(side);
      const f = paneFraction(clientHeight, el[side === 'source' ? 'preview' : 'source'].clientHeight, fraction());
      // Kept fully inside the pane, so the ends do not clip it.
      marker?.style.setProperty('--sync-guide-width', `${Math.max(0, el[side].clientWidth - 4)}px`);
      if (marker && clientHeight) marker.style.transform = `translateY(${Math.min(Math.max(anchorFraction(el[side].scrollTop, scrollHeight, clientHeight, f) * clientHeight - marker.offsetHeight / 2, 0), Math.max(clientHeight - marker.offsetHeight, 0))}px)`;
    }
  };
  const light = () => {
    place();
    for (const marker of Object.values(markers ?? {})) marker?.setAttribute('data-active', '');
    clearTimeout(idle);
    idle = window.setTimeout(() => { for (const marker of Object.values(markers ?? {})) marker?.removeAttribute('data-active'); }, MARKER_MS);
  };
  const follow = (from: Side) => {
    const to: Side = from === 'source' ? 'preview' : 'source';
    if (!el[from].clientHeight || !el[to].clientHeight) return; // a hidden pane catches up when it is shown
    const target = targetScrollTop(segments, from, el[from].scrollTop, heights(from), heights(to), fraction());
    if (Math.abs(target - el[to].scrollTop) < 0.5) return;
    el[to].scrollTop = target;
    quiet[to] = performance.now() + QUIET_MS;
  };
  let disposed = false;
  const build = () => { if (disposed) return; segments = buildSegments(source, preview); if (mode === 'on') follow(leader); place(); };
  // CodeMirror re-measures its lines (after a font-size change, say) in its own cycle: build again once it has.
  const rebuild = () => { frame = 0; build(); source.requestMeasure({ read: () => null, write: build }); };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(rebuild); };
  let held = false;
  const hold = (on: boolean) => {
    held = on;
    if (on) return;
    // Late height corrections from the last rewrap must not take the lead either.
    quiet.source = quiet.preview = performance.now() + QUIET_MS;
    build();
  };
  const onScroll = (side: Side) => () => {
    if (mode === 'waiting' && !held && userScroll(side)) { mode = 'on'; quiet[side] = 0; }
    if (mode !== 'on') return place();
    light();
    if (held || performance.now() < quiet[side]) return;
    leader = side;
    follow(side);
  };
  const setSynced = (on: boolean) => {
    if (on === (mode !== 'off')) return;
    mode = on ? 'waiting' : 'off';
    gesture = null;
    clearTimeout(idle);
    for (const marker of Object.values(markers ?? {})) marker?.removeAttribute('data-active');
    if (on) { segments = buildSegments(source, preview); place(); }
  };
  const onSource = onScroll('source'), onPreview = onScroll('preview');
  // Enter, Backspace, undo and paste are handled on keydown/paste (which suppress beforeinput), so listen for all of them.
  const typing = () => { leader = 'source'; };
  // The pane the user is working in leads, and its quiet window ends so their first wheel ticks are not taken for an echo.
  // Folding a section in the preview resizes it: the click or key that does it makes the preview lead, so it stays put and the source follows.
  // (Not the <details> toggle event: it also fires when a patched preview inserts open sections, which would steal the lead from typing.)
  const intent = (side: Side) => (event: Event) => {
    leader = side; quiet[side] = 0;
    if (event.type === 'pointerdown') pressed = side;
    else if (event.type !== 'keydown' || side === 'source' || SCROLL_KEYS.has((event as KeyboardEvent).key)) gesture = { side, until: performance.now() + GESTURE_MS, doc: event.type === 'keydown' && side === 'source' ? source.state.doc : null };
  };
  const release = () => { pressed = null; };
  const intentEvents = ['pointerdown', 'wheel', 'touchstart', 'touchmove', 'keydown'];
  const releaseEvents = ['pointerup', 'pointercancel'];
  for (const type of releaseEvents) window.addEventListener(type, release, true);
  const onIntent = { source: intent('source'), preview: intent('preview') };
  const typingEvents = ['keydown', 'beforeinput', 'paste', 'cut', 'drop', 'compositionstart'];
  const resize = new ResizeObserver(schedule), mutations = new MutationObserver(schedule);
  scroller.addEventListener('scroll', onSource, { passive: true });
  preview.addEventListener('scroll', onPreview, { passive: true });
  for (const type of typingEvents) source.contentDOM.addEventListener(type, typing);
  preview.addEventListener('load', schedule, true);
  for (const type of intentEvents) for (const side of ['source', 'preview'] as const) el[side].addEventListener(type, onIntent[side], { passive: true, capture: true });
  for (const node of [scroller, source.contentDOM, preview, preview.firstElementChild].filter((node): node is Element => !!node)) resize.observe(node);
  mutations.observe(preview, { childList: true, subtree: true, characterData: true });
  segments = buildSegments(source, preview);
  place();
  const dispose = () => {
    disposed = true;
    cancelAnimationFrame(frame); clearTimeout(idle);
    for (const marker of Object.values(markers ?? {})) marker?.removeAttribute('data-active');
    for (const type of releaseEvents) window.removeEventListener(type, release, true);
    for (const type of intentEvents) for (const side of ['source', 'preview'] as const) el[side].removeEventListener(type, onIntent[side], true);
    scroller.removeEventListener('scroll', onSource);
    preview.removeEventListener('scroll', onPreview);
    for (const type of typingEvents) source.contentDOM.removeEventListener(type, typing);
    preview.removeEventListener('load', schedule, true);
    resize.disconnect(); mutations.disconnect();
  };
  return { refresh: build, hold, setSynced, dispose };
}
