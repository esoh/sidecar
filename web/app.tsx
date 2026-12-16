import { viewerPath, isGateway, libraryPath } from './viewer-path.ts';
import { HtmlControls, HtmlFileViewer, htmlFullPageUrl, isHtmlPath, revealParameter, isHtmlViewValid, readHtmlView, useHtmlBridge, fileQuery, parseAnchor, parseChain, type AnchorEntry, type BridgeMessage, type HtmlFile } from './HtmlFile.tsx';
import { ViewerEvents } from './viewer-events.ts';
import { viewKey, readView, writeView, isFinite_, clamp, debouncedSave, restoreOpenFile } from './view-state.ts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import Highlighter from '@plannotator/web-highlighter';
import type { Quote, RequestRecord, Thread } from '../src/store.ts';
import { api, errorText, mergeRuntime, type ViewerState, type ViewerRuntime, type ClosedDocument } from './api.ts';
import { randomId } from './id.ts';
import { confirmCloseDocument } from './close-document.ts';
import {
  AgentStatus,
  ConversationSidebar,
  Icon,
  QuestionForm,
  TitleForm,
} from './conversations.tsx';
import { useQuestionDrafts, forgetDocument, type QuestionDraft, type QuestionDrafts } from './useQuestionDrafts.ts';
import { useWatchedFiles } from './useWatchedFiles.ts';
import { freshQuote, locateQuote, quoteIssue, selectionText, sourceQuote, excludedSelection } from './selection.ts';
import { quoteSourceRange, rangeToSource, sourceToRanges } from './source-dom.ts';
import { revealRange } from './reveal-target.ts';
import { MarkdownDocument, WorkspaceLinks, type OpenWorkspaceLink } from './MarkdownDocument.tsx';
import { resolveWorkspaceLink, splitLineSuffix, fileLineRange, pageLinkTarget, type FileLineRange } from './links.ts';
import { setDocPreviewFetcher } from '@plannotator/ui/components/InlineMarkdown';
import { DocumentLibrary } from './DocumentLibrary.tsx';
import { PublishedPage, publishedSlug } from './PublishedPage.tsx';
import { SettingsProvider, useMessageSettings } from './TextSettings.tsx';
import { AppMenu } from './AppMenu.tsx';
import { PinnedWindows, ZoomControls, changesWindowId } from './PinnedWindows.tsx';
import { commentShortcut, conversationShortcut, isConversationShortcut, frameShortcut, syncScrollShortcut } from './shortcuts.ts';
import { DocumentHeader } from './DocumentHeader.tsx';
import { OriginalDocument } from './OriginalDocument.tsx';
import { FilesPanel } from './FilesPanel.tsx';
import { useComparison, type WorkspaceFileChange } from './useComparison.ts';
import { isAnnotatableDocPath } from '@plannotator/core/annotatable';
import type { OpenFile } from './FilePreview.tsx';
import { pageTextSelector, type FileQuote } from '../src/quote.ts';
import { useResizablePanel } from '@plannotator/ui/hooks/useResizablePanel';
import { ResizeHandle } from '@plannotator/ui/components/ResizeHandle';
import { onCodeHighlightSwap } from '@plannotator/ui/utils/codeHighlight';
import { usePosition } from './usePosition.ts';
import { messagePreview } from './message-copy.ts';
import { locateFileQuote } from './edit-quotes.ts';
import { MarkdownEditMode, type EditModeHandle } from './MarkdownEditMode.tsx';
import { ProposalReviewContext, useProposalReview } from './ProposalReview.tsx';

type Content = { html: string; markdown: string; version: string };
const insideRoot = (path: string, root: string) => path.startsWith(`${root.replace(/\/$/, '')}/`);

function keepsAttachment(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('.markdown-edit-leave, .sidebar .composer, .sidebar-header, .thread-row, .sidebar-toggle, .files-edge-toggle, .files-panel, .file-preview, .html-topbar, .html-canvas');
}

function App() {
  const { canCollapseLists } = useMessageSettings();
  const [state, setState] = useState<ViewerState | null>(null),
    [content, setContent] = useState<Content>({ html: '', markdown: '', version: '' });
  const [closedDocument, setClosedDocument] = useState<ClosedDocument | null>(null),
    [isClosing, setClosing] = useState(false);
  const [connected, setConnected] = useState(false),
    [error, setError] = useState(''),
    [documentError, setDocumentError] = useState('');
  const [selection, setSelection] = useState<Quote>(),
    [composing, setComposing] = useState(false);
  const [choices, setChoices] = useState<{ ids: string[]; rect: DOMRect } | null>(null);
  // A finished text selection in the HTML page: the same quick menu and floating comment as a Markdown passage.
  const [htmlPending, setHtmlPending] = useState<{ quote: FileQuote; rect: DOMRect } | null>(null);
  const article = useRef<HTMLElement>(null),
    workspace = useRef<HTMLDivElement>(null),
    viewer = useRef<HTMLDivElement>(null),
    composer = useRef<HTMLElement>(null),
    toolbar = useRef<HTMLDivElement>(null);
  const painted = useRef(new Map<string, string>());
  const highlighter = useRef<Highlighter | null>(null),
    lastRect = useRef<DOMRect>(new DOMRect());
  const ignoreClick = useRef(false),
    pendingFocus = useRef<string | null>(null),
    sendingComment = useRef(false);
  const passageDrafts = useRef(new Map<string, QuestionDraft>());
  const draftKey = JSON.stringify(selection ?? htmlPending?.quote);
  const requestedDocument = new URL(location.href).searchParams.get('document');
  const documentId = requestedDocument ?? Object.keys(state?.documents ?? {})[0] ?? '';
  const current = state?.documents[documentId];
  const [unreadCount, setUnreadCount] = useState(0);
  const [urlHtmlView] = useState(readHtmlView), [initialHash] = useState(() => location.hash);
  // A registered HTML file is itself the document: it always opens in the full-page HTML view.
  const isHtmlDocument = !!current && isHtmlPath(current.path);
  const htmlView: HtmlFile | null = urlHtmlView ?? (current && isHtmlDocument ? { documentId, path: current.path.slice(current.path.lastIndexOf('/') + 1), root: current.path.slice(0, current.path.lastIndexOf('/')) || '/', fragment: initialHash } : null);
  const htmlRoot = htmlView && (htmlView.root ?? current?.workspace);
  const htmlAbsolute = htmlView && htmlRoot ? `${htmlRoot.replace(/\/$/, '')}/${htmlView.path}` : undefined;
  // Only an HTML file opened from another document binds its threads; a standalone HTML document is the file itself.
  const threadFile = urlHtmlView ? htmlAbsolute : undefined;
  // Session-scoped consent for the full page: a refresh keeps it, a new tab (noopener links) starts off; a browser "Duplicate tab" may copy sessionStorage.
  const scriptsKey = htmlAbsolute ? `sidecar-run-scripts:${viewerPath('/')}:${documentId}:${htmlAbsolute}` : undefined;
  const [scriptChoice, setScriptChoice] = useState<{ key: string; enabled: boolean } | null>(null);
  const storedScripts = useMemo(() => { try { return !!scriptsKey && sessionStorage.getItem(scriptsKey) === '1'; } catch { return false; } }, [scriptsKey]);
  const areScriptsEnabled = !!scriptsKey && (scriptChoice?.key === scriptsKey ? scriptChoice.enabled : storedScripts);
  const [isBridgeReady, setBridgeReady] = useState(false), [isPicking, setPicking] = useState(false);
  const [htmlNotice, setHtmlNotice] = useState(''), [htmlZoom, setHtmlZoom] = useState(100);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The page's own hash (which step it shows) lives in the top URL via replaceState; the frame only takes it at its next reload, never on each change.
  const frameHash = useRef<string | null>(null), frameChain = useRef<{ hash: string; chain: AnchorEntry[] } | null>(null), hashFresh = useRef(true), syncedHash = useRef<string | null>(null), bridgeLive = useRef(false), [htmlFragment, setHtmlFragment] = useState<string | undefined>();
  // Per-tab page position and zoom; saved on change, so the restore (below) must read before anything writes.
  // File windows belong to the view they were opened in: the document and each full-page HTML view keep separate sets.
  const viewScope = urlHtmlView ? `|html:${urlHtmlView.root ?? ''}/${urlHtmlView.path}` : '';
  const htmlViewKey = htmlAbsolute ? viewKey(documentId, `html:${htmlAbsolute}`) : '';
  const htmlZoomNow = useRef(100), htmlSaver = useMemo(() => debouncedSave(() => {
    if (htmlViewKey) writeView(htmlViewKey, { zoom: htmlZoomNow.current, scroll: pageScroll.current ?? readView(htmlViewKey)?.scroll, hashChain: frameChain.current, syncedHash: syncedHash.current });
  }), [htmlViewKey]);
  useEffect(() => {
    const stored = htmlViewKey ? readView(htmlViewKey) : null;
    if (!stored) return;
    if (isFinite_(stored.zoom)) { htmlZoomNow.current = clamp(stored.zoom, 25, 200, 100); setHtmlZoom(htmlZoomNow.current); }
    const scroll = stored.scroll as Record<string, unknown> | undefined;
    if (scroll && isFinite_(scroll.x) && isFinite_(scroll.y)) restoreScroll.current = pageScroll.current = { type: 'scroll', x: scroll.x, y: scroll.y, anchor: parseAnchor(scroll.anchor) };
    if (typeof stored.syncedHash === 'string' && stored.syncedHash === location.hash) syncedHash.current = stored.syncedHash;
    const saved = stored.hashChain as Record<string, unknown> | null | undefined, chain = parseChain(saved?.chain);
    if (typeof saved?.hash === 'string' && saved.hash === location.hash && chain) frameChain.current = { hash: saved.hash, chain };
  }, [htmlViewKey]);
  useEffect(() => { window.addEventListener('pagehide', htmlSaver.flush); return () => { window.removeEventListener('pagehide', htmlSaver.flush); htmlSaver.flush(); }; }, [htmlSaver]);
  const changeHtmlZoom = (zoom: number) => { htmlZoomNow.current = zoom; setHtmlZoom(zoom); htmlSaver.run(); };
  useEffect(() => {
    const prefix = unreadCount ? `(${unreadCount}) ` : '';
    if (urlHtmlView) document.title = `${prefix}${urlHtmlView.path.split('/').pop() || 'HTML file'} — Sidecar`;
    else if (current && !closedDocument) document.title = `${prefix}${current.title}`;
  }, [current?.title, unreadCount, closedDocument]);
  const drafts = useQuestionDrafts(documentId);
  const [composerRevision, setComposerRevision] = useState(0);
  const floatingDrafts = useMemo<QuestionDrafts>(() => ({
    get: id => passageDrafts.current.get(id),
    set: (id, draft) => { passageDrafts.current.set(id, draft); },
    remove: (id, expected) => { if (!expected || passageDrafts.current.get(id) === expected) passageDrafts.current.delete(id); },
    flush: () => {}, error: '',
  }), []);
  useEffect(() => {
    if (current) void api(`/api/documents/${documentId}/opened`, {}).catch(reason => setError(errorText(reason)));
  }, [documentId, !!current]);
  const threads = useMemo(() => {
    const listed = Object.values(state?.threads ?? {}).filter((thread) => thread.documentId === documentId && (!urlHtmlView || (!!threadFile && thread.file === threadFile)));
    if (!current || !isHtmlPath(current.path)) return listed;
    // Replies saved before HTML documents stored selector-less targets as page targets show them as page text, not stale Markdown passages.
    const proposed = new Set(Object.values(state?.proposals ?? {}).map(proposal => proposal.selectionId));
    return listed.map(thread => ({ ...thread, messages: thread.messages.map(message => {
      const legacy = message.role === 'agent' ? message.selections?.filter(selection => !proposed.has(selection.id)) ?? [] : [];
      if (!legacy.length) return message;
      const selections = message.selections!.filter(selection => !legacy.includes(selection));
      return { ...message, selections: selections.length ? selections : undefined, fileSelections: [...message.fileSelections ?? [], ...legacy.map(({ id, slug, label, quote }) => ({ id, slug, ...(label ? { label } : {}), fileQuote: { path: thread.file ?? current.path, kind: 'html' as const, exact: quote.exact, selector: pageTextSelector } }))] };
    }) }));
  }, [state?.threads, state?.proposals, documentId, urlHtmlView, threadFile, current?.path]);
  const [activeThreadId, setActiveThreadId] = useState<string | null | undefined>(undefined);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [sentRequestId, setSentRequestId] = useState<string | null>(null);
  const [messageVisit, setMessageVisit] = useState(0);
  const [openPins, setOpenPins] = useState<string[]>([]);
  const [messageJump, setMessageJump] = useState<{ id: string; sequence: number } | null>(null);
  const [originalMessageId, setOriginalMessageId] = useState<string | null>(null);
  const selectedMessages = threads.flatMap(thread => thread.messages.flatMap(message => (message.selections ?? []).map(selection => ({ thread, message, selection }))));
  const originalMessage = selectedMessages.find(({ thread, selection }) => thread.id === activeThreadId && selection.id === originalMessageId)?.selection;
  const [isSidebarShown, setSidebarShown] = useState(() => innerWidth > 850);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    let frame = 0;
    const update = () => {
      frame = 0;
      // Mobile keyboards resize the visual viewport without resizing the page.
      if (!viewer.current || (viewport && viewport.scale !== 1)) return;
      viewer.current.style.setProperty('--mobile-height', `${viewport?.height ?? innerHeight}px`);
      viewer.current.style.setProperty('--mobile-top', `${viewport?.offsetTop ?? 0}px`);
    };
    // WebKit can dispatch viewport events before updating the reported geometry.
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener('resize', schedule);
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
    };
  }, []);
  const panelResize = useResizablePanel({
    storageKey: 'sidecar-panel-width',
    defaultWidth: innerWidth >= 1500 ? 410 : 365,
    onSnapClose: () => setSidebarShown(false),
    onClick: () => setSidebarShown(false),
    apply: (width) => document.documentElement.style.setProperty('--sidecar-panel-width', `${width}px`),
  });
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--sidecar-panel-width', `${panelResize.width}px`);
  }, [panelResize.width]);
  const [isFilesShown, setFilesShown] = useState(() => {
    try { return localStorage.getItem('sidecar-files-open') === 'true'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('sidecar-files-open', String(isFilesShown)); } catch { /* per-browser convenience only */ }
  }, [isFilesShown]);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [visibleRoot, setVisibleRoot] = useState<string | null>(null);
  const [fileReveal, setFileReveal] = useState<{ path: string; id: number } | null>(null);
  const rootVisit = useRef(0);
  const [changesScope, setChangesScope] = useState<string | null>(null);
  useEffect(() => { rootVisit.current++; setVisibleRoot(null); setFileReveal(null); setChangesScope(null); }, [documentId, current?.workspace]);
  const browserRoot = visibleRoot ?? current?.workspace;
  const [files, setFiles] = useState<OpenFile[]>([]);
  // Open files and the full page are polled by this tab alone (conditional requests), so edits show without a reload.
  const watchedSources = useMemo(() => [
    ...files.filter(file => !file.refusal).map(file => ({ key: file.id, url: `/api/files/${file.kind === 'code' ? 'code' : 'content'}?${fileQuery({ documentId, path: file.path, root: file.root ?? current?.workspace })}` })),
    ...(htmlView && htmlRoot ? [{ key: 'page', url: `/api/files/html?${fileQuery({ ...htmlView, root: htmlRoot })}`, method: 'HEAD' as const }] : []),
  ], [files, documentId, current?.workspace, htmlView?.path, htmlView?.root, htmlRoot]);
  const watched = useWatchedFiles(watchedSources);
  const comparison = useComparison(documentId, current?.workspace, current?.baseBranch, !!current?.workspace && (isFilesShown || !!changesScope || files.length > 0));
  const fileThread = useRef<Promise<Thread> | null>(null);
  const fileSelectionVisit = useRef(0);
  useEffect(() => { fileThread.current = null; }, [activeThreadId]);
  const filesResize = useResizablePanel({
    storageKey: 'sidecar-files-width',
    defaultWidth: 280,
    side: 'left',
    onSnapClose: () => setFilesShown(false),
    onClick: () => setFilesShown(false),
    apply: (width) => document.documentElement.style.setProperty('--sidecar-files-width', `${width}px`),
  });
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--sidecar-files-width', `${filesResize.width}px`);
  }, [filesResize.width]);
  // An iframe (an HTML page or file window) would take a fast drag's moves and release, ending the resize early.
  const isResizing = panelResize.isDragging || filesResize.isDragging;
  useLayoutEffect(() => { document.documentElement.toggleAttribute('data-resizing', isResizing); }, [isResizing]);
  const openThread = useCallback(
    (id: string | null) => {
      fileSelectionVisit.current++;
      const focusBeforeOpen = document.activeElement;
      setOriginalMessageId(null);
      drafts.flush();
      setSelection(id ? drafts.get(id)?.quote : undefined);
      setHtmlPending(null);
      setComposing(false);
      setChoices(null);
      setActiveThreadId(id);
      setActiveMessageId(null);
      if (id) setSidebarShown(true);
      if (id) requestAnimationFrame(() => {
        if (document.activeElement === focusBeforeOpen) document.getElementById('conversation-back')?.focus({ preventScroll: true });
      });
      try {
        sessionStorage.setItem(`sidecar-thread:${documentId}`, id ?? 'list');
      } catch {
        /* Private browsing may disable storage. */
      }
    },
    [documentId, drafts],
  );
  function goToMessage(id: string) {
    const thread = threads.find(thread => thread.messages.some(message => message.id === id));
    if (!thread) return;
    openThread(thread.id);
    setMessageJump(previous => ({ id, sequence: (previous?.sequence ?? 0) + 1 }));
  }
  useEffect(() => {
    if (!current || activeThreadId !== undefined) return;
    let saved: string | null = null;
    try {
      saved = sessionStorage.getItem(`sidecar-thread:${documentId}`);
    } catch {
      /* Selection is still kept in memory. */
    }
    setActiveThreadId(
      saved === 'list'
        ? null
        : (threads.find((thread) => thread.id === saved)?.id ??
            threads.find((thread) => !thread.isResolved)?.id ??
            null),
    );
  }, [current, activeThreadId, documentId, threads]);
  useEffect(() => {
    if (closedDocument || activeThreadId === undefined || !documentId) return;
    try {
      sessionStorage.setItem(`sidecar-thread:${documentId}`, activeThreadId ?? 'list');
    } catch {
      /* In-memory selection still works. */
    }
  }, [activeThreadId, documentId, closedDocument]);
  const pendingQuote = activeThreadId ? drafts.get(activeThreadId)?.quote : undefined;
  useEffect(() => {
    if (!composing && isSidebarShown && activeThreadId) setSelection(pendingQuote);
  }, [activeThreadId, pendingQuote, composing, isSidebarShown]);
  useEffect(() => {
    if (activeMessageId && selectedMessages.some(({ thread, selection }) => thread.id === activeThreadId && selection.id === activeMessageId)) return;
    setActiveMessageId(selectedMessages.filter(({ thread }) => thread.id === activeThreadId).at(-1)?.selection.id ?? null);
  }, [activeThreadId, activeMessageId, selectedMessages.map(({ selection }) => selection.id).join(',')]);
  useEffect(() => {
    if (!sentRequestId) return;
    const thread = threads.find(thread => thread.messages.some(message => message.role === 'user' && message.requestId === sentRequestId));
    const message = thread?.messages.find(message => message.role === 'user' && message.requestId === sentRequestId);
    if (message) {
      if (thread?.id === activeThreadId && message.selections?.[0]) setActiveMessageId(message.selections[0].id);
      setSentRequestId(null);
    }
  }, [sentRequestId, state, activeThreadId]);
  const removeAttachment = useCallback(() => {
    if (!activeThreadId) return;
    const draft = drafts.get(activeThreadId);
    if (draft?.quote || draft?.messageQuote || draft?.fileQuote) { const { quote, messageQuote, fileQuote, ...rest } = draft; drafts.set(activeThreadId, rest); }
  }, [activeThreadId, drafts]);
  const clearPendingSelection = useCallback(() => {
    // Plannotator's handleToolbarClose removes only the pending source, before
    // the browser starts its next gesture. Keep saved highlight nodes in place.
    highlighter.current?.remove('selection');
    painted.current.delete('selection');
    setSelection(undefined);
    editorQuote.current = null;
    setHtmlPending(null);
    // The HTML page's own selection goes too, as a captured Markdown passage leaves no native selection.
    frameRef.current?.contentWindow?.postMessage({ sidecar: 'html-bridge', type: 'unselect' }, '*');
    setComposing(false);
    setChoices(null);
  }, []);
  const openPreview = useCallback((path: string, refusal?: string, kind: OpenFile['kind'] = 'doc', root = current?.workspace, fragment?: string, lineRange?: FileLineRange) => {
    // Keep passage drafts; file windows cannot attach selections to the main document.
    clearPendingSelection();
    window.getSelection()?.removeAllRanges();
    const absolutePath = root && !refusal ? `${root.replace(/\/$/, '')}/${path}` : path;
    setPreviewPath(absolutePath);
    const id = `file:${absolutePath}`;
    setFiles(previous => {
      const existing = previous.find(file => file.id === id);
      const file = { id, path, root, kind, refusal, fragment, lineRange, isLineRangeVisible: true, areScriptsEnabled: existing?.areScriptsEnabled, revision: (existing?.revision ?? 0) + 1 };
      return existing ? previous.map(value => value.id === id ? file : value) : [...previous, file];
    });
    setOpenPins(previous => [...previous, id]);
    if (innerWidth <= 850) { setFilesShown(false); setSidebarShown(false); }
  }, [clearPendingSelection, current?.workspace]);
  const allowRoot = useCallback(async (directory: string) => {
    if (directory === current?.workspace) return directory;
    return (await api<{ root: string }>('/api/files/root', { documentId, directory })).root;
  }, [documentId, current?.workspace]);
  // A refresh restores open file windows. Stored paths are only requests: each root goes back through allowRoot (the server decides), and a refused one drops its files.
  const [restoredView, setRestoredView] = useState(''), hasState = !!state;
  useEffect(() => {
    if (!hasState || !documentId) return;
    const stored = readView(viewKey(documentId + viewScope, 'files')), scope = typeof stored?.changesScope === 'string' ? stored.changesScope : null;
    const wanted = (Array.isArray(stored?.files) ? stored.files.slice(0, 20) : []).map(restoreOpenFile).filter(file => !!file);
    let isCurrent = true;
    void Promise.all(wanted.map(file => allowRoot(file.root!).then(() => file, () => null))).then(results => {
      if (!isCurrent) return;
      const kept = results.filter(file => !!file);
      setFiles(previous => [...previous, ...kept.filter(file => !previous.some(other => other.id === file.id))]);
      if (scope) setChangesScope(previous => previous ?? scope);
      setRestoredView(documentId);
    });
    return () => { isCurrent = false; };
  }, [hasState, documentId, viewScope]);
  // Saved only after the restore: the empty initial state must never overwrite what is stored.
  useEffect(() => {
    if (documentId && restoredView === documentId) writeView(viewKey(documentId + viewScope, 'files'), { files: files.filter(file => !file.refusal), changesScope });
  }, [files, changesScope, restoredView, documentId, viewScope]);
  // The main document's reading position, applied once its content has laid out (a few frames at most), then saved on scroll.
  const canvas = useRef<HTMLElement>(null), scrollRestored = useRef('');
  const [editAnchor, setEditAnchor] = useState<number | null>(null), editMode = useRef<EditModeHandle | null>(null), returnLine = useRef<number | null>(null);
  const isEditing = editAnchor !== null, editorQuote = useRef<Quote | null>(null);
  const [unsavedText, setUnsavedText] = useState('');
  const [editStatus, setEditStatus] = useState({ dirty: false, saving: false, formatting: false, synced: true });
  const hasCarriageReturn = content.markdown.includes('\r');
  const startEditing = () => {
    const top = canvas.current?.getBoundingClientRect().top ?? 0;
    const first = [...document.querySelectorAll<HTMLElement>('#document [data-source-line]')].find(node => {
      const rect = node.firstElementChild?.getBoundingClientRect();
      return rect && rect.height > 0 && rect.top >= top;
    });
    const line = Number(first?.dataset.sourceLine) || 1;
    setEditAnchor(content.markdown.split('\n').slice(0, line - 1).reduce((offset, text) => offset + text.length + 1, 0));
  };
  // The Edit chord clicks the button itself, so a missing or disabled Edit stays a no-op.
  const editButton = useRef<HTMLButtonElement>(null), focusOnEdit = useRef(false);
  useEffect(() => {
    if (!isEditing || !focusOnEdit.current) return;
    focusOnEdit.current = false;
    // After the editor's own frame that opens it at the reading position.
    requestAnimationFrame(() => editMode.current?.focusSource());
  }, [isEditing]);
  // Both editor panes offer the same quick menu as the reading view, with a Markdown source quote.
  const sameQuote = (a: Quote, b: Quote) => a.start === b.start && a.end === b.end && a.version === b.version && a.exact === b.exact;
  const selectInEditor = (picked: { quote: Quote; rect: DOMRect } | null) => {
    const hasText = composing && (sendingComment.current || !!passageDrafts.current.get(draftKey)?.text.trim());
    if (hasText) return false;
    if (!picked) { if (editorQuote.current) { if (composing) passageDrafts.current.delete(draftKey); clearSelection(); } return; }
    if (composing) passageDrafts.current.delete(draftKey);
    fileSelectionVisit.current++;
    // Made against unsaved text: it carries no version (''), so it is found again in the saved text at send, even after a reload.
    const quote = editMode.current?.isDirty() ? { ...picked.quote, version: '' } : picked.quote;
    editorQuote.current = quote; lastRect.current = picked.rect;
    setSelection(quote);
    if (activeThreadId && isSidebarShown) {
      const { messageQuote, fileQuote, ...rest } = drafts.get(activeThreadId) ?? { text: '', retry: null };
      drafts.set(activeThreadId, { ...rest, quote });
    }
    setComposing(false);
    setChoices(null);
  };
  // Painted in both panes; a click opens the thread they belong to.
  const editQuotes = selectedMessages.filter(({ selection }) => selection.isVisible).map(({ selection }) => ({ id: selection.id, quote: selection.quote }));
  // While editing, dirty text is saved first and the editor's own quote is rebuilt from its tracked range. Any other quote
  // made against unsaved text (an older draft) is found again by its text in the saved source, or the send is blocked.
  // A quote made against a saved version stays valid against that version, so it is sent as it is.
  const saveFirst = { beforeSend: async (quote?: Quote) => {
    const handle = isEditing ? editMode.current : null;
    let checked = quote;
    if (handle) {
      if (!await handle.save()) return false;
      if (quote && editorQuote.current && sameQuote(quote, editorQuote.current)) {
        checked = handle.pendingQuote() ?? undefined;
        if (!checked) throw new Error('Passage changed');
      }
    }
    // The saved text, not what was typed while the save ran: the quote is restamped against what the server holds.
    const source = handle ? handle.source() : { text: content.markdown, version: content.version };
    // A quote of its own saved version stays valid for it; an unversioned one, or an older draft whose offsets no longer
    // fit the current source (a v5-era draft), is found again by its text.
    if (!checked) return true;
    if (checked === quote && checked.version !== '' && (checked.version !== source.version || source.text.slice(checked.start, checked.end) === checked.exact)) return true;
    if (!source.version) throw new Error('Passage changed');
    const fresh = freshQuote(checked, source.text, source.version);
    if (typeof fresh === 'string') throw new Error(fresh);
    return fresh === quote ? true : { quote: fresh };
  }, sendLabel: isEditing && editStatus.dirty ? 'Save & send' : undefined };
  // Only while editing: asks to save or discard, and says whether the editor was left. View mode never waits.
  const leaveEditingFirst = () => editAnchor === null || !editMode.current ? Promise.resolve(true) : editMode.current.requestExit();
  // Leaving edit mode: a pending editor quote (in the toolbar, the floating composer or any thread's draft) was made against the
  // editor's text. After Save it is restamped with the saved version; after Discard, or if its text is gone, it is dropped.
  const afterLeaving = useRef<(line: number, stamped: Quote | null) => void>(() => {});
  afterLeaving.current = (line, stamped) => {
    returnLine.current = line; setEditAnchor(null);
    const old = editorQuote.current;
    editorQuote.current = null;
    if (!old) return;
    const same = (quote?: Quote) => !!quote && sameQuote(quote, old);
    for (const id of new Set([...threads.map(thread => thread.id), ...(activeThreadId ? [activeThreadId] : [])])) {
      const draft = drafts.get(id);
      if (!draft || !same(draft.quote)) continue;
      const { quote: _, ...rest } = draft;
      drafts.set(id, stamped ? { ...rest, quote: stamped } : rest);
    }
    if (!same(selection)) return;
    if (!stamped) {
      // The quote is gone but the words typed for it are not: they move to the conversation's draft.
      const typed = composing ? passageDrafts.current.get(draftKey)?.text : '';
      clearSelection();
      if (typed?.trim()) void keepTyped(typed);
      return;
    }
    const floating = passageDrafts.current.get(draftKey);
    passageDrafts.current.delete(draftKey);
    if (floating) passageDrafts.current.set(JSON.stringify(stamped), { ...floating, quote: stamped });
    setSelection(stamped);
  };
  async function keepTyped(typed: string) {
    try {
      let target = activeThreadId;
      if (!target) {
        fileThread.current ??= api<Thread>('/api/threads', { id: randomId(), documentId, ...(threadFile ? { file: threadFile } : {}) });
        const thread = await fileThread.current;
        setState(previous => previous ? { ...previous, threads: { ...previous.threads, [thread.id]: thread } } : previous);
        target = thread.id;
      }
      const draft = drafts.get(target) ?? { text: '', retry: null };
      drafts.set(target, { ...draft, text: draft.text ? `${draft.text}\n${typed}` : typed });
      setComposerRevision(revision => revision + 1);
      openThread(target);
    } catch (reason) { setError(errorText(reason)); }
  }
  const leaveEditing = useCallback((line: number, stamped: Quote | null) => afterLeaving.current(line, stamped), []);
  useEffect(() => {
    if (editAnchor !== null || returnLine.current === null) return;
    const line = returnLine.current; returnLine.current = null;
    const wrappers = [...document.querySelectorAll<HTMLElement>('#document [data-source-line]')]
      .filter(node => Number(node.dataset.sourceLine) <= line && (node.firstElementChild?.getClientRects().length ?? 0) > 0);
    wrappers.at(-1)?.firstElementChild?.scrollIntoView({ block: 'start' });
  }, [editAnchor]);
  const scrollKey = documentId ? viewKey(documentId, 'scroll') : '';
  const isReading = hasState && !htmlView && !closedDocument;
  useEffect(() => {
    const node = canvas.current;
    if (!isReading || !scrollKey || !content.version || !node || scrollRestored.current === scrollKey) return;
    const top = readView(scrollKey)?.top;
    let frames = 0, frame = 0;
    const apply = () => {
      if (isFinite_(top) && node.scrollHeight - node.clientHeight < top && ++frames < 30) { frame = requestAnimationFrame(apply); return; }
      if (isFinite_(top)) node.scrollTo({ top, behavior: 'instant' });
      scrollRestored.current = scrollKey;
    };
    frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [isReading, scrollKey, content.version]);
  useEffect(() => {
    const node = canvas.current;
    if (!isReading || !node || !scrollKey) return;
    const saver = debouncedSave(() => writeView(scrollKey, { top: node.scrollTop }));
    const onScroll = () => { if (scrollRestored.current === scrollKey) saver.run(); };
    node.addEventListener('scroll', onScroll, { passive: true }); window.addEventListener('pagehide', saver.flush);
    return () => { node.removeEventListener('scroll', onScroll); window.removeEventListener('pagehide', saver.flush); saver.flush(); };
  }, [isReading, scrollKey]);
  const changeVisibleRoot = useCallback(async (directory: string, revealPath?: string) => {
    const visit = ++rootVisit.current;
    try {
      const root = await allowRoot(directory);
      if (visit !== rootVisit.current) return;
      setVisibleRoot(root); setFilesShown(true);
      if (revealPath) { setPreviewPath(revealPath); setFileReveal(previous => ({ path: revealPath, id: (previous?.id ?? 0) + 1 })); }
      else setFileReveal(null);
    } catch (reason) { if (visit === rootVisit.current) setError(errorText(reason)); }
  }, [allowRoot]);
  function revealFile(path: string) {
    const root = browserRoot && insideRoot(path, browserRoot) ? browserRoot
      : current?.workspace && insideRoot(path, current.workspace) ? current.workspace : path.slice(0, path.lastIndexOf('/')) || '/';
    void changeVisibleRoot(root, path);
  }
  const openAbsoluteFile = useCallback(async (absolutePath: string, kind?: OpenFile['kind'], fragment?: string, lineRange?: FileLineRange) => {
    const path = absolutePath.replace(/^\/\/+/, '/');
    const sourceRoot = browserRoot && insideRoot(path, browserRoot) ? browserRoot
      : current?.workspace && insideRoot(path, current.workspace) ? current.workspace : path.slice(0, path.lastIndexOf('/')) || '/';
    try {
      const root = await allowRoot(sourceRoot);
      openPreview(path.slice(sourceRoot.replace(/\/$/, '').length + 1), undefined, kind ?? (isAnnotatableDocPath(path) ? 'doc' : 'code'), root, fragment, lineRange);
    } catch (reason) { setError(errorText(reason)); }
  }, [browserRoot, current?.workspace, allowRoot, openPreview]);
  // The Changed files window is a singleton: asking again retargets its scope and raises it.
  const openChanges = useCallback((scope: string) => {
    setChangesScope(scope);
    setOpenPins(previous => [...previous, changesWindowId]);
  }, []);
  const openChange = useCallback((change: WorkspaceFileChange) => {
    void openAbsoluteFile(change.path);
    revealFile(change.path);
  }, [openAbsoluteFile, revealFile]);
  const workspaceRoot = useRef<string | undefined>(undefined);
  workspaceRoot.current = current?.workspace;
  const resolveLink = (kind: 'doc' | 'code', target: string, baseDir?: string) => {
    const root = workspaceRoot.current;
    if (!root) return null;
    // Repository-style code paths (src/app.ts:4) are workspace-relative; ./ and ../ follow the linking file.
    return resolveWorkspaceLink(target, root, kind === 'code' && !/^\.\.?\//.test(target) ? root : baseDir ?? root);
  };
  const handleLink = useRef<OpenWorkspaceLink>(() => undefined);
  handleLink.current = (kind, target, baseDir) => {
    const [source, suffix] = splitLineSuffix(target);
    const html = !suffix && kind === 'doc' ? source.match(/^([^#]*\.html?)(#.*)$/i) : null;
    const file = html ? html[1] : source;
    const lineRange = fileLineRange(suffix);
    const resolved = resolveLink(kind, file, baseDir);
    if (!resolved) openPreview(file, 'This document has no recorded workspace. Reopen it from your agent.');
    else void openAbsoluteFile('outside' in resolved ? resolved.outside : `${workspaceRoot.current}/${resolved.path}`, kind, html?.[2], lineRange);
  };
  // Stable identity so memoized documents and messages do not re-render on every state tick.
  const openLink = useCallback<OpenWorkspaceLink>((...args) => handleLink.current(...args), []);
  useEffect(() => {
    // Plannotator's hover preview for `path:line` code references reads Sidecar's code route.
    setDocPreviewFetcher(async (candidate) => {
      const [file] = splitLineSuffix(candidate);
      const resolved = resolveLink('code', file);
      if (!resolved || 'outside' in resolved) return null;
      const response = await fetch(viewerPath(`/api/files/code?document=${encodeURIComponent(documentId)}&path=${encodeURIComponent(resolved.path)}`));
      if (!response.ok) return null;
      const data = await response.json() as { contents: string; filepath: string };
      return { contents: data.contents, filepath: data.filepath };
    });
  }, [documentId]);
  const clearSelection = useCallback(() => {
    fileSelectionVisit.current++;
    removeAttachment();
    clearPendingSelection();
  }, [removeAttachment, clearPendingSelection]);
  const openComment = useCallback(() => {
    removeAttachment();
    setComposing(true);
    window.getSelection()?.removeAllRanges();
  }, [removeAttachment]);

  const documentClosed = useCallback((result: ClosedDocument) => {
    const storageError = forgetDocument(result.documentId, result.threadIds);
    if (result.documentId === documentId) {
      // Unmounting the editor drops its unsaved text and its unload warning, so keep the text on screen.
      setUnsavedText(editMode.current?.isDirty() ? editMode.current.getText() : '');
      passageDrafts.current.clear();
      setClosedDocument({ ...result, cleanupError: result.cleanupError ?? storageError });
      setContent({ html: '', markdown: '', version: '' });
      setSelection(undefined);
      setComposing(false);
      setChoices(null);
      setError('');
      document.title = 'Document closed — Sidecar';
    }
  }, [documentId]);
  useEffect(() => {
    if (!documentId || closedDocument) return;
    const key = `sidecar-closed-document:${documentId}`;
    const showClosed = () => documentClosed({ documentId, threadIds: [], nextDocumentId: null });
    const onStorage = (event: StorageEvent) => { if (event.key === key && event.newValue === '1') showClosed(); };
    // A stopped viewer cannot broadcast closure; the library still updates its open tabs.
    try { if (localStorage.getItem(key) === '1') showClosed(); } catch { /* Live viewer events still work without storage. */ }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [documentId, closedDocument, documentClosed]);
  useEffect(() => {
    if (closedDocument) return;
    let stopped = false,
      refreshing = false,
      again = false,
      version = '',
      connectionGeneration = 0,
      snapshotGeneration = 0;
    let latestRuntime: ViewerRuntime | undefined;
    async function refresh() {
      if (refreshing) {
        again = true;
        return;
      }
      refreshing = true;
      try {
        do {
          again = false;
          const generation = connectionGeneration;
          const next = await api<ViewerState>('/api/state');
          if (stopped) return;
          if (generation !== connectionGeneration) { again = true; continue; }
          // A slow history response must not rewind newer text/status received over the live stream.
          if (!latestRuntime || next.runtimeRevision >= latestRuntime.runtimeRevision) {
            const { stateRevision, runtimeRevision, stream, streams, agentControl, activity, reset, connectionError } = next;
            latestRuntime = { stateRevision, runtimeRevision, stream, streams, agentControl, activity, reset, connectionError };
          }
          const runtime = latestRuntime, hadSnapshot = snapshotGeneration === generation;
          snapshotGeneration = generation;
          setState(current => mergeRuntime(
            hadSnapshot && current && current.runtimeRevision > next.runtimeRevision ? { ...next, stream: current.stream, streams: current.streams } : next,
            runtime,
          ));
          const id = requestedDocument ?? Object.keys(next.documents)[0] ?? '';
          const doc = next.documents[id];
          if (!doc) { setContent({ html: '', markdown: '', version: '' }); continue; }
          setDocumentError(doc.error ?? '');
          if (!version || (doc.version && version !== doc.version)) {
            try {
              const data = await api<Content>(`/api/documents/${id}`);
              if (stopped) return;
              version = data.version;
              setContent(data);
              setDocumentError('');
            } catch (reason) {
              if (!stopped) setDocumentError(errorText(reason));
            }
          }
        } while (again && !stopped);
      } catch (reason) {
        if (!stopped) setError(errorText(reason));
      } finally {
        refreshing = false;
      }
    }
    const events = new ViewerEvents(viewerPath('/api/events?updates=1'));
    events.onopen = () => {
      // Revisions belong to one server lifetime; a reconnect may follow an upgrade.
      connectionGeneration++; latestRuntime = undefined;
      setConnected(true);
      void refresh();
    };
    events.onerror = () => setConnected(false);
    events.addEventListener('runtime', (event) => {
      const runtime: ViewerRuntime = JSON.parse(event.data);
      if (stopped || (latestRuntime && runtime.runtimeRevision < latestRuntime.runtimeRevision)) return;
      latestRuntime = runtime;
      // Keep live text until its saved progress/final replacement is in history.
      setState(current => current ? mergeRuntime(current, runtime) : current);
    });
    events.addEventListener('change', () => {
      void refresh();
    });
    events.addEventListener('document-closed', (event) => {
      const result: ClosedDocument = JSON.parse(event.data);
      if (result.documentId === documentId) { stopped = true; events.close(); }
      documentClosed(result);
    });
    return () => {
      stopped = true;
      events.close();
    };
  }, [requestedDocument, documentClosed, closedDocument]);

  // Late-rendering content (HTML blocks, diagrams, images) changes the DOM text after layout; repaint when it does.
  const [documentText, setDocumentText] = useState('');
  useLayoutEffect(() => {
    const root = article.current;
    if (!root) return;
    const refresh = () => setDocumentText(selectionText(root));
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [content.version, isEditing, canCollapseLists]);
  const [highlightRevision, setHighlightRevision] = useState(0);
  useLayoutEffect(
    () =>
      onCodeHighlightSwap((element) => {
        if (!article.current?.contains(element)) return;
        highlighter.current?.removeAll();
        painted.current.clear();
        setHighlightRevision((version) => version + 1);
      }),
    [],
  );
  const anchors = JSON.stringify(
    selectedMessages.filter(({ selection }) => selection.isVisible).map(({ selection }) => ({ id: selection.id, quote: selection.quote })),
  );
  useLayoutEffect(() => {
    const root = article.current;
    if (!root) return;
    const painter = new Highlighter({
      $root: root,
      wrapTag: 'mark',
      exceptSelectors: [excludedSelection],
      style: { className: 'annotation-highlight' },
    });
    highlighter.current = painter;
    painted.current.clear();
    return () => {
      painter.dispose();
      highlighter.current = null;
    };
  }, [content.version, isEditing, canCollapseLists]);
  useLayoutEffect(() => {
    const root = article.current,
      painter = highlighter.current;
    if (!root || !painter) return;
    let paintingId = '';
    const releaseId = painter.hooks.Render.UUID.tap(() => paintingId);
    const targets: { id: string; quote?: Quote }[] = documentError ? [] : JSON.parse(anchors);
    if (selection && !documentError) targets.push({ id: 'selection', quote: selection });
    const desired = new Map(targets.map((target) => [target.id, JSON.stringify(target.quote)]));
    for (const [id, quote] of painted.current) {
      if (desired.get(id) !== quote) {
        painter.remove(id);
        painted.current.delete(id);
      }
    }
    for (const target of targets) {
      if (!target.quote || painted.current.has(target.id)) continue;
      // Exact overlaps leave empty text nodes inside the library's marks. A later
      // partial overlap detaches those nodes while wrapping; normalize only marks.
      for (const mark of painter.getDoms()) mark.normalize();
      const match = locateQuote(content.markdown, target.quote, content.version);
      const ranges = match ? sourceToRanges(root, content.markdown, match.start, match.end) : [];
      if (!ranges.length) continue;
      paintingId = target.id;
      for (const range of ranges) painter.fromRange(range);
      painted.current.set(target.id, JSON.stringify(target.quote));
    }
    releaseId();
    for (const mark of painter.getDoms()) {
      const ids = [painter.getIdByDom(mark), ...painter.getExtraIdByDom(mark)];
      mark.toggleAttribute('data-pending', ids.includes('selection'));
      mark.toggleAttribute('data-active', !!activeMessageId && ids.includes(activeMessageId));
      mark.removeAttribute('tabindex');
      mark.removeAttribute('role');
      mark.removeAttribute('title');
      const saved = targets.filter((target) => target.id !== 'selection' && ids.includes(target.id));
      if (saved.length) {
        mark.tabIndex = 0;
        mark.setAttribute('role', 'button');
        mark.title = 'Open passage thread';
      }
    }
  }, [content.version, anchors, selection, documentError, highlightRevision, documentText, activeMessageId, isEditing, canCollapseLists]);

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (
        ignoreClick.current || keepsAttachment(event.target) ||
        (event.target instanceof Element && event.target.closest('.markdown-edit-mode')) ||
        (event.target instanceof Node &&
          (toolbar.current?.contains(event.target) || composer.current?.contains(event.target)))
      )
        return;
      if (composing && (sendingComment.current || passageDrafts.current.get(draftKey)?.text.trim())) return;
      const range = window.getSelection();
      if (!range || range.isCollapsed || !article.current?.contains(range.anchorNode)) {
        if (composing) passageDrafts.current.delete(draftKey);
        clearSelection();
      }
    };
    document.addEventListener('mouseup', outside);
    return () => document.removeEventListener('mouseup', outside);
  }, [composing, draftKey, clearSelection]);
  // Use Plannotator's editable-target guards; C only acts while the selection toolbar is open.
  useEffect(() => {
    if (!selection || composing || choices) return;
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        (innerWidth <= 850 && isSidebarShown) ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.key.toLowerCase() !== 'c'
      )
        return;
      if (
        window.getSelection()?.anchorNode?.parentElement?.closest('.file-preview') ||
        [event.target, document.activeElement].some(
          (node) =>
            node instanceof Element &&
            node.closest('.file-preview, input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])'),
        )
      )
        return;
      event.preventDefault();
      openComment();
    };
    // Copied from Viewer's native copy handler: the highlighter owns the
    // visible selection after mouseup, so supply its captured text to Cmd/Ctrl+C.
    const copy = (event: ClipboardEvent) => {
      const nativeSelection = window.getSelection();
      if (nativeSelection && !nativeSelection.isCollapsed && !article.current?.contains(nativeSelection.anchorNode)) return;
      if (
        event.target instanceof Element &&
        event.target.closest('.file-preview, input, textarea, [contenteditable]:not([contenteditable="false"])')
      )
        return;
      event.preventDefault();
      event.clipboardData?.setData('text/plain', selection.exact);
    };
    window.addEventListener('keydown', shortcut);
    document.addEventListener('copy', copy);
    return () => {
      window.removeEventListener('keydown', shortcut);
      document.removeEventListener('copy', copy);
    };
  }, [selection, composing, choices, openComment, isSidebarShown]);
  // Plannotator dismisses the quick menu and pending highlight on an outside press.
  useEffect(() => {
    if (!(selection || htmlPending) || composing) return;
    const outside = (event: MouseEvent) => {
      // Preserve double/triple-click selection gestures before removing highlight nodes.
      if (event.detail >= 2) return;
      if (!(event.target instanceof Node) || toolbar.current?.contains(event.target) || keepsAttachment(event.target)) return;
      // A press on document text may begin an overlapping drag. Keep its text
      // nodes alive until mouseup captures the new range (or dismisses a click).
      if (article.current?.contains(event.target)) return;
      clearSelection();
      const selected = window.getSelection();
      if (article.current?.contains(selected?.anchorNode ?? null)) selected?.removeAllRanges();
    };
    document.addEventListener('mousedown', outside, true);
    return () => document.removeEventListener('mousedown', outside, true);
  }, [selection, htmlPending, composing, clearSelection]);
  // Like Plannotator, dismiss an empty composer without stealing the clicked target's focus.
  useEffect(() => {
    if (!composing) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || composer.current?.contains(event.target) || keepsAttachment(event.target)) return;
      if (article.current?.contains(event.target)) return;
      if (sendingComment.current || passageDrafts.current.get(draftKey)?.text.trim()) return;
      passageDrafts.current.delete(draftKey);
      clearSelection();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [composing, draftKey, clearSelection]);
  useLayoutEffect(() => {
    if (pendingFocus.current && threads.some((thread) => thread.id === pendingFocus.current)) {
      openThread(pendingFocus.current);
      pendingFocus.current = null;
    }
  }, [threads, openThread]);
  const anchor = useCallback(() => {
    if (choices) return highlighter.current?.getDoms(choices.ids[0])[0]?.getBoundingClientRect() ?? choices.rect;
    if (htmlPending) return htmlPending.rect;
    const root = article.current;
    const range = root && selection && quoteSourceRange(root, content.markdown, selection, content.version);
    if (range) lastRect.current = range.getBoundingClientRect();
    return lastRect.current;
  }, [selection, htmlPending, choices, content.version, content.markdown]);
  usePosition(composer, composing ? anchor : null, 384);
  usePosition(toolbar, ((selection || htmlPending) && !composing) || choices ? anchor : null, choices ? 300 : 76, !choices);

  function captureSelection() {
    if (sendingComment.current) return;
    const selected = window.getSelection(),
      root = article.current;
    if (!root || !selected || selected.isCollapsed || !selected.rangeCount) return;
    const range = selected.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
    if ([range.startContainer, range.endContainer].some((node) => node.parentElement?.closest(excludedSelection)))
      return;
    revealRange(range);
    const span = rangeToSource(root, content.markdown, range);
    if (!span) {
      clearSelection();
      return;
    }
    lastRect.current = range.getBoundingClientRect();
    // As in web-highlighter's pointer-end handler, the painted mark owns the
    // preview; a native selection left here makes the next drag move text.
    selected.removeAllRanges();
    ignoreClick.current = true;
    requestAnimationFrame(() => {
      ignoreClick.current = false;
    });
    const quote = sourceQuote(content.markdown, span.start, span.end, content.version);
    fileSelectionVisit.current++;
    setSelection(quote);
    if (activeThreadId && isSidebarShown) {
      const draft = drafts.get(activeThreadId) ?? { text: '', retry: null };
      const { messageQuote, fileQuote, ...rest } = draft;
      drafts.set(activeThreadId, { ...rest, quote });
    }
    setComposing(false);
    setChoices(null);
    return quote;
  }
  function openMessage(id: string) {
    const selected = selectedMessages.find(({ selection }) => selection.id === id);
    if (!selected) return;
    openThread(selected.thread.id);
    setActiveMessageId(id);
    setMessageVisit(visit => visit + 1);
  }
  function visitHighlight(target: EventTarget | null) {
    if (ignoreClick.current || sendingComment.current || !(target instanceof Element)) return;
    const mark = target.closest('mark'),
      painter = highlighter.current;
    if (!mark || !painter) return;
    const ids = [...new Set([painter.getIdByDom(mark), ...painter.getExtraIdByDom(mark)])].filter((id) =>
      selectedMessages.some(({ selection }) => selection.id === id),
    );
    if (ids.length && innerWidth > 850) setSidebarShown(true);
    if (ids.length === 1) {
      clearSelection();
      if (!proposalReview.open(ids[0], mark)) openMessage(ids[0]);
    } else if (ids.length > 1) {
      setComposing(false);
      setSelection(undefined);
      setChoices({ ids, rect: mark.getBoundingClientRect() });
    }
    return ids.length > 0;
  }
  // The editor's own selection is of unsaved text until Save & send saves it; it is checked then.
  // View mode checks the saved source; edit mode the editor's current text (matched by text once it differs from the saved source).
  const passageIssue = (quote: Quote) => {
    if (documentError) return 'Document unavailable';
    if (!content.version) return null;
    if (isEditing && editStatus.dirty) {
      if (editorQuote.current && sameQuote(quote, editorQuote.current)) return null;
      return quoteIssue(editMode.current?.getText() ?? content.markdown, quote);
    }
    return quoteIssue(content.markdown, quote, content.version);
  };
  async function attachToConversation(attachment: { fileQuote: FileQuote } | { quote: Quote }) {
    const visit = ++fileSelectionVisit.current;
    if ('fileQuote' in attachment) clearPendingSelection();
    ignoreClick.current = true;
    requestAnimationFrame(() => { ignoreClick.current = false; });
    try {
      let target = activeThreadId;
      if (!target) {
        fileThread.current ??= api<Thread>('/api/threads', { id: randomId(), documentId, ...(threadFile ? { file: threadFile } : {}) });
        const thread = await fileThread.current;
        setState(previous => previous ? { ...previous, threads: { ...previous.threads, [thread.id]: thread } } : previous);
        target = thread.id;
      }
      if (visit !== fileSelectionVisit.current) return;
      const { quote, messageQuote, fileQuote, ...draft } = drafts.get(target) ?? { text: '', retry: null };
      drafts.set(target, { ...draft, ...attachment });
      if (activeThreadId !== target || !isSidebarShown) openThread(target);
      else if ('quote' in attachment) setSelection(attachment.quote);
      setError('');
    } catch (reason) { fileThread.current = null; setError(errorText(reason)); }
  }
  function showConversations() {
    if (isSidebarShown) return;
    const pending = captureSelection() ?? selection;
    if (pending && !composing) void attachToConversation({ quote: pending });
    else if (htmlPending && !composing) void attachToConversation({ fileQuote: htmlPending.quote });
    else setSidebarShown(true);
  }
  const toggleConversations = () => isSidebarShown ? setSidebarShown(false) : showConversations();
  const latestToggle = useRef(toggleConversations);
  latestToggle.current = toggleConversations;
  const latestComment = useRef<(fromFrame?: boolean) => void>(() => {});
  latestComment.current = (fromFrame = false) => {
    if (composing || choices) return;
    if (fromFrame ? htmlPending : selection || htmlPending || editMode.current?.captureSourceSelection()) {
      if (innerWidth > 850 || !isSidebarShown) openComment();
    } else if (!fromFrame) {
      // Frame messages never create: page scripts can forge them.
      setSidebarShown(true);
      newThread.current?.();
    }
  };
  const latestPicker = useRef<() => void>(() => {});
  const resolveButton = useRef<HTMLButtonElement>(null);
  const newThread = useRef<() => void>(null);
  const latestSelectionToggle = useRef<() => void>(() => {});
  latestSelectionToggle.current = () => {
    if (!activeThreadId) return;
    const selections = selectedMessages.filter(({ thread }) => thread.id === activeThreadId);
    if (!selections.length) return;
    const isVisible = !selections.some(({ selection }) => selection.isVisible);
    void api(`/api/threads/${activeThreadId}/selections`, { isVisible })
      .then(() => setError(''), reason => setError(errorText(reason)));
  };
  // Window capture runs before any field, editor or button handler; HTML frames forward the key themselves.
  useEffect(() => {
    let prefix: number | undefined;
    const key = (event: KeyboardEvent) => {
      if (document.querySelector('dialog:modal')) {
        window.clearTimeout(prefix);
        prefix = undefined;
        return;
      }
      if (prefix !== undefined && ['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) return;
      if (prefix !== undefined) {
        window.clearTimeout(prefix);
        prefix = undefined;
        if (['c', 'e', 'h', 'n', 'p', 'r', 's'].includes(event.key) && !event.isComposing && !event.repeat && !event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
          event.preventDefault(); event.stopImmediatePropagation();
          if (event.key === 'c') { latestToggle.current(); return; }
          if (event.key === 'h') { latestSelectionToggle.current(); return; }
          if (event.key === 'n') { latestComment.current(); return; }
          if (event.key === 'r') { resolveButton.current?.click(); return; }
          if (event.key === 's') { editMode.current?.toggleSync(); return; }
          if (event.key === 'p') { latestPicker.current(); return; }
          const input = document.querySelector<HTMLTextAreaElement>('#conversation-sidebar:not([hidden]) #threads textarea[aria-label="Message"]');
          const editor = editMode.current;
          if (!editor) {
            if (!editButton.current || editButton.current.disabled) return;
            focusOnEdit.current = true;
            if (innerWidth <= 850) setSidebarShown(false);
            editButton.current.click();
            return;
          }
          if (!input || input === document.activeElement) {
            if (innerWidth <= 850) setSidebarShown(false);
            editor.focusSource();
          } else input.focus({ preventScroll: true });
          return;
        }
      }
      if (!isConversationShortcut(event)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      prefix = window.setTimeout(() => { prefix = undefined; }, 1000);
    };
    const frame = (event: MessageEvent) => {
      if (document.querySelector('dialog:modal')) return;
      const action = frameShortcut(event);
      if (action === 'toggle-conversations') { latestToggle.current(); return; }
      if (event.source !== frameRef.current?.contentWindow) return;
      if (action === 'comment-selection') latestComment.current(true);
      if (action === 'toggle-picker') latestPicker.current();
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('message', frame);
    return () => { window.clearTimeout(prefix); window.removeEventListener('keydown', key, true); window.removeEventListener('message', frame); };
  }, []);
  const attachHtml = (exact: string, selector: string, fingerprint?: string) => {
    if (htmlAbsolute) void attachToConversation({ fileQuote: { path: htmlAbsolute, kind: 'html', exact, selector, ...(fingerprint ? { isElement: true, fingerprint } : {}) } });
  };
  // The last reported page position, restored only after an agent revision reloads the frame (never after a user's own change).
  const [htmlChecks, setHtmlChecks] = useState<Record<string, boolean>>({}), checkRequest = useRef<{ id: number; keys: string[] }>({ id: 0, keys: [] });
  const pageScroll = useRef<Extract<BridgeMessage, { type: 'scroll' }> | null>(null), restoreScroll = useRef<typeof pageScroll.current>(null);
  const postBridge = useHtmlBridge(frameRef, message => {
    if (message.type === 'hash') {
      if (!htmlView) return;
      const first = hashFresh.current, chain = frameChain.current?.hash === message.hash ? frameChain.current.chain : [];
      hashFresh.current = false;
      if (first && message.missing && syncedHash.current === message.hash) {
        // Only a load's first report counts (a later click on a dead link keeps its hash). Start clean: no notice-less stale URL, no saved scroll.
        frameHash.current = ''; syncedHash.current = null; frameChain.current = null; pageScroll.current = restoreScroll.current = null;
        if (htmlViewKey) writeView(htmlViewKey, { zoom: htmlZoomNow.current });
        history.replaceState(history.state, '', location.pathname + location.search);
        setHtmlNotice(`Section ${message.hash} is no longer on this page.`);
        // With the full bridge the page can go to the nearest surviving parent section; otherwise (or if none survives) the top.
        if (bridgeLive.current && chain.length) postBridge({ type: 'nearest', chain }); else postBridge({ type: 'scroll', x: 0, y: 0 });
        return;
      }
      // A hash the page never had (a link's own #fragment used as data) is left alone; only one we saw present can go "missing".
      frameHash.current = message.hash; if (!message.missing) syncedHash.current = message.hash;
      htmlSaver.run();
      if (location.hash !== message.hash) history.replaceState(history.state, '', location.pathname + location.search + message.hash);
    }
    else if (message.type === 'hash-anchor') { frameChain.current = { hash: message.hash, chain: message.chain }; htmlSaver.run(); }
    else if (message.type === 'nearest') {
      if (message.ok) setHtmlNotice(notice => notice.replace(/\.$/, '; showing the nearest remaining section.'));
      else postBridge({ type: 'scroll', x: 0, y: 0 });
    }
    else if (message.type === 'ready') {
      bridgeLive.current = true; setBridgeReady(true); setPicking(false);
      if (restoreScroll.current) postBridge(restoreScroll.current);
      restoreScroll.current = null;
    }
    else if (message.type === 'scroll') {
      pageScroll.current = message; htmlSaver.run();
      // The quick menu would no longer sit beside the text; an attached quote stays on the draft.
      if (htmlPending && !composing) setHtmlPending(null);
    }
    else if (message.type === 'selection') {
      // As captureSelection does for a Markdown passage: offer the quick menu and attach to the visible thread.
      // Page events never reach this document, so a press in the page is the outside press here: it dismisses the
      // menu, or an empty floating comment, and a new selection replaces them; typed comment text is never dropped.
      const hasText = composing && (sendingComment.current || !!passageDrafts.current.get(draftKey)?.text.trim());
      if (!message.exact || !message.rect) {
        if (htmlPending && !hasText) { if (composing) passageDrafts.current.delete(draftKey); clearSelection(); }
        return;
      }
      const frame = frameRef.current?.getBoundingClientRect(), zoom = htmlZoom / 100, box = message.rect;
      if (!htmlAbsolute || !frame || hasText) return;
      if (composing) passageDrafts.current.delete(draftKey);
      const quote: FileQuote = { path: htmlAbsolute, kind: 'html', exact: message.exact, selector: message.selector };
      fileSelectionVisit.current++;
      setHtmlPending({ quote, rect: new DOMRect(frame.left + box.left * zoom, frame.top + box.top * zoom, (box.right - box.left) * zoom, (box.bottom - box.top) * zoom) });
      if (activeThreadId && isSidebarShown) {
        const { quote: _, messageQuote, fileQuote, ...rest } = drafts.get(activeThreadId) ?? { text: '', retry: null };
        drafts.set(activeThreadId, { ...rest, fileQuote: quote });
      }
      setComposing(false);
      setChoices(null);
    }
    else if (message.type === 'pick') { setPicking(false); attachHtml(message.exact, message.selector, message.fingerprint); }
    else if (message.type === 'picker') setPicking(false);
    else if (message.type === 'open-file') openPageLink(message.href);
    else if (message.type === 'checked') { if (message.id === checkRequest.current.id) setHtmlChecks(Object.fromEntries(checkRequest.current.keys.map((key, index) => [key, message.results[index]]))); }
    else setHtmlNotice(message.ok ? '' : 'This part of the page changed or was removed since it was attached.');
  });
  // Page links are untrusted input: open only files inside the registered workspace, never grant another root.
  const openPageLink = (href: string) => {
    const root = current?.workspace, target = root && htmlAbsolute ? pageLinkTarget(href, root, htmlAbsolute.replace(/\/[^/]*$/, '')) : null;
    // A click in the frame activates this page too; a script posting on its own (e.g. at load) does not.
    if (navigator.userActivation?.isActive === false) return;
    // A standalone HTML document opened without a workspace grants no other file.
    if (!root) return setHtmlNotice('Files open from the page only when this document has a workspace. Reopen it from your agent with one.');
    if (!target) return;
    if ('outside' in target) return setHtmlNotice(`Only files inside this document’s workspace open from the page: ${target.outside}`);
    setHtmlNotice('');
    openPreview(target.path, undefined, isAnnotatableDocPath(target.path) ? 'doc' : 'code', root, target.fragment, target.lineRange);
  };
  const resetFrame = () => {
    setBridgeReady(false); setPicking(false); setHtmlNotice(''); setHtmlChecks({}); pageScroll.current = null; restoreScroll.current = null;
    hashFresh.current = true; bridgeLive.current = false;
    if (frameHash.current !== null) setHtmlFragment(frameHash.current);
    // The reloaded page has no selection; only typed floating-comment text keeps its quote.
    if (htmlPending && !(composing && passageDrafts.current.get(draftKey)?.text.trim())) clearPendingSelection();
  };
  const changeScripts = (enabled: boolean) => {
    if (scriptsKey) {
      setScriptChoice({ key: scriptsKey, enabled });
      try { if (enabled) sessionStorage.setItem(scriptsKey, '1'); else sessionStorage.removeItem(scriptsKey); } catch { /* Blocked storage: the in-memory choice still applies. */ }
    }
    resetFrame();
  };
  // An agent's edit reloads the frame, keeping Run scripts and the reading position. The first version seen only
  // records itself: remounting then would spend an extra script ticket and flash.
  // The page's own watcher entry is the version and availability source for both views (registered documents too).
  const pageVersion = watched.page?.version, pageDown = !!pageVersion?.startsWith('error:'), pageStatus = watched.page?.status;
  const seenVersion = useRef(''), wasDown = useRef(false), [htmlReload, setHtmlReload] = useState(0);
  useEffect(() => {
    if (!pageVersion) return;
    if (pageDown) {
      // Unavailable: the frame unmounts, so nothing it reported is valid; the last scroll/anchor stays for the return.
      wasDown.current = true; setBridgeReady(false); setPicking(false); setHtmlChecks({}); bridgeLive.current = false;
      return;
    }
    const before = seenVersion.current, recovered = wasDown.current;
    seenVersion.current = pageVersion; wasDown.current = false;
    if (!recovered && (!before || before === pageVersion)) return;
    const position = pageScroll.current;
    resetFrame();
    restoreScroll.current = position;
    setHtmlReload(count => count + 1);
  }, [pageVersion]);
  // Saved HTML quotes for this page are checked inside the frame (bridge) whenever it loads or the set changes.
  const htmlQuoteKey = (quote: FileQuote) => `${quote.selector}\0${quote.exact}\0${quote.fingerprint ?? ''}`;
  const htmlQuotes = useMemo(() => {
    const quotes = new Map<string, FileQuote>();
    for (const thread of threads) for (const message of thread.messages) for (const quote of [message.fileQuote, ...(message.fileSelections ?? []).map(selection => selection.fileQuote)])
      if (quote?.kind === 'html' && quote.selector && quote.path === htmlAbsolute) quotes.set(htmlQuoteKey(quote), quote);
    return [...quotes].slice(0, 500);
  }, [threads, htmlAbsolute]);
  const htmlQuotesJson = JSON.stringify(htmlQuotes);
  useEffect(() => {
    if (!isBridgeReady || !htmlQuotes.length) return;
    checkRequest.current = { id: checkRequest.current.id + 1, keys: htmlQuotes.map(([key]) => key) };
    postBridge({ type: 'check', id: checkRequest.current.id, items: htmlQuotes.map(([, quote]) => ({ selector: quote.selector, exact: quote.exact, isElement: !!quote.isElement, fingerprint: quote.fingerprint })) });
  }, [isBridgeReady, htmlQuotesJson]);
  // null means fine or unknown; a quote is never called changed without evidence.
  const fileQuoteIssue = (quote: FileQuote): string | null => {
    if (quote.kind === 'html') return isBridgeReady && quote.path === htmlAbsolute && htmlChecks[htmlQuoteKey(quote)] === false ? 'Selection changed' : null;
    const file = files.find(file => !file.refusal && `${(file.root ?? current?.workspace ?? '').replace(/\/$/, '')}/${file.path}` === quote.path), entry = file && watched[file.id];
    if (entry?.status === 404) return 'File unavailable';
    if (!file || entry?.data === undefined) return null;
    // Code and Markdown file quotes are source lines; they hold while their text is still in the file.
    return locateFileQuote(entry.data.text, quote) ? null : 'Selection changed';
  };
  const togglePicker = (on: boolean) => { setPicking(on); postBridge({ type: 'picker', on }); };
  latestPicker.current = () => {
    if (htmlView && areScriptsEnabled && isBridgeReady) togglePicker(!isPicking);
  };
  useEffect(() => {
    if (!isPicking) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') togglePicker(false); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [isPicking]);
  // A saved HTML target from another view opens its page's full-page view, which reveals it once Run scripts is on.
  // The tab opens inside the click gesture; an outside root is granted first, then that tab navigates.
  const [blockedPage, setBlockedPage] = useState<string | null>(null);
  function openHtmlPage(path: string, revealId: string) {
    const workspace = current?.workspace, inside = !!workspace && insideRoot(path, workspace);
    const sourceRoot = inside ? workspace! : path.slice(0, path.lastIndexOf('/')) || '/';
    const url = (root: string) => new URL(htmlFullPageUrl({ documentId, path: path.slice(sourceRoot.replace(/\/$/, '').length + 1), root }, revealId), location.href).href;
    const tab = window.open(inside ? url(sourceRoot) : 'about:blank', '_blank');
    if (tab) tab.opener = null;
    setBlockedPage(null);
    if (inside) { if (!tab) setBlockedPage(url(sourceRoot)); return; }
    void allowRoot(sourceRoot).then(root => {
      if (tab && !tab.closed) tab.location.href = url(root);
      else setBlockedPage(url(root));
    }, reason => { tab?.close(); setError(errorText(reason)); });
  }
  const selectionActions = {
    onOpenFileQuote: (quote: FileQuote, revealId?: string) => {
      if (quote.kind === 'html' && quote.selector && revealId && quote.path !== htmlAbsolute) return openHtmlPage(quote.path, revealId);
      if (!htmlView || quote.kind !== 'html' || quote.path !== htmlAbsolute || !quote.selector) return openLink(quote.kind === 'code' ? 'code' : 'doc', quote.path);
      if (innerWidth <= 850) setSidebarShown(false);
      if (!areScriptsEnabled) return setHtmlNotice('Turn on Run scripts to show this on the page.');
      setHtmlNotice('');
      postBridge({ type: 'reveal', selector: quote.selector, exact: quote.exact, isElement: !!quote.isElement, fingerprint: quote.fingerprint });
    },
    onQuoteMessage: (messageQuote: import('../src/quote.ts').MessageQuote) => {
      fileSelectionVisit.current++;
      const target = activeThreadId && isSidebarShown ? activeThreadId : messageQuote.threadId;
      clearPendingSelection();
      const { quote, fileQuote, ...draft } = drafts.get(target) ?? { text: '', retry: null };
      drafts.set(target, { ...draft, messageQuote });
      if (activeThreadId !== target || !isSidebarShown) openThread(target);
      ignoreClick.current = true;
      requestAnimationFrame(() => { ignoreClick.current = false; });
    },
    activeSelectionId: activeMessageId,
    passageIssue,
    fileQuoteIssue,
    showOriginal: (selectionId: string, afterLeave = false): boolean | Promise<boolean> => {
      if (editAnchor !== null && !afterLeave) return leaveEditingFirst().then(left => { if (left) selectionActions.showOriginal(selectionId, true); return left; });
      const entry = selectedMessages.find(({ selection }) => selection.id === selectionId);
      if (entry) setActiveThreadId(entry.thread.id);
      clearSelection();
      window.getSelection()?.removeAllRanges();
      setOriginalMessageId(selectionId);
      setPreviewPath(null);
      setActiveMessageId(selectionId);
      if (innerWidth <= 850) setSidebarShown(false);
      return true;
    },
    showPassage: (selection: import('../src/store.ts').MessageSelection): boolean => {
      const entry = selectedMessages.find(item => item.selection.id === selection.id);
      if (entry) setActiveThreadId(entry.thread.id);
      setActiveMessageId(selection.id);
      setOriginalMessageId(null);
      setPreviewPath(null);
      // Editing stays editing: scroll the source pane to the quote.
      if (editAnchor !== null) { editMode.current?.revealQuote(selection.id); if (innerWidth <= 850) setSidebarShown(false); return true; }
      const reveal = () => {
        const root = article.current, range = root && quoteSourceRange(root, content.markdown, selection.quote, content.version);
          if (!range) return;
        revealRange(range);
        const node = range.startContainer.parentElement;
        node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        if (innerWidth <= 850) setSidebarShown(false);
        (node?.closest('mark') ?? root)?.focus({ preventScroll: true });
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
          for (const mark of highlighter.current?.getDoms(selection.id) ?? [])
            mark.animate([{ boxShadow: '0 0 0 5px oklch(0.75 0.18 280 / 0.6)' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 700 });
        }
      };
      requestAnimationFrame(reveal);
      return true;
    },
  };
  // ?reveal= from another view: open its thread now, reveal once the user turns on Run scripts and the page is ready.
  const [revealId, setRevealId] = useState(() => urlHtmlView ? revealParameter() : null);
  const revealTarget = revealId ? threads.flatMap(thread => thread.messages.flatMap(message => [
    ...(message.id === revealId && message.fileQuote ? [message.fileQuote] : []), ...(message.fileSelections ?? []).filter(s => s.id === revealId).map(s => s.fileQuote),
  ].filter(quote => quote.path === htmlAbsolute).map(quote => ({ thread, quote }))))[0] : undefined;
  const revealThread = useRef<string | null>(null);
  useEffect(() => {
    if (!revealId || !state) return;
    if (!revealTarget) { setRevealId(null); return; }
    if (revealThread.current !== revealTarget.thread.id) { revealThread.current = revealTarget.thread.id; openThread(revealTarget.thread.id); }
    if (!areScriptsEnabled) { setHtmlNotice('Turn on Run scripts to show this on the page.'); return; }
    if (!isBridgeReady) return;
    setRevealId(null);
    selectionActions.onOpenFileQuote(revealTarget.quote);
  }, [revealId, !!state, !!revealTarget, areScriptsEnabled, isBridgeReady]);
  const proposalReview = useProposalReview({
    documentId, proposals: Object.values(state?.proposals ?? {}).filter(p => p.documentId === documentId),
    selections: selectedMessages.map(item => item.selection), article, markdown: content.markdown, version: content.version,
    isHistorical: !!originalMessageId || !!previewPath,
    decisionBlocked: editAnchor !== null && editStatus.dirty ? 'Save or discard your edits first' : undefined,
    // Clicking a reference never switches modes: while editing, the passage is revealed in the source pane.
    onShowSelection: selection => selectionActions.showPassage(selection), onShowOriginal: selectionActions.showOriginal,
    onReturnToCurrent: () => { setOriginalMessageId(null); setPreviewPath(null); },
  });
  const cancel = () => {
    if (!sendingComment.current) {
      clearSelection();
      article.current?.focus({ preventScroll: true });
    }
  };
  const sent = (request: RequestRecord) => {
    clearSelection();
    pendingFocus.current = request.threadId;
    openThread(request.threadId);
  };
  async function closeCurrentDocument() {
    if (!current || isClosing) return;
    if (Object.values(state?.requests ?? {}).some(request => request.documentId === documentId && ['queued', 'claimed', 'uncertain'].includes(request.status))) {
      setError('Wait for this document’s pending agent requests to finish before closing it.');
      return;
    }
    if (!confirmCloseDocument(current.title)) return;
    if (editMode.current && !await editMode.current.requestExit()) return;
    setClosing(true);
    try {
      documentClosed(await api<ClosedDocument>(`/api/documents/${documentId}`, undefined, 'DELETE'));
    } catch (reason) { setError(errorText(reason)); }
    finally { setClosing(false); }
  }
  if (closedDocument) return (
    <>
      <header className="topbar"><div className="brand"><Icon name="logo" />Sidecar</div></header>
      <main className="canvas">
        <div className="reading-width">
          <h1>Document closed</h1>
          <p>Your Markdown file is unchanged.</p>
          {closedDocument.cleanupError && <p role="alert">{closedDocument.cleanupError}</p>}
          {unsavedText && <>
            <p>This document was closed while you had unsaved edits. Copy them below.</p>
            <textarea aria-label="Unsaved edits" readOnly rows={16} value={unsavedText} style={{ width: '100%' }} />
          </>}
          <a href={libraryPath()}>Browse all documents</a>
        </div>
      </main>
    </>
  );
  return (
    <WorkspaceLinks.Provider value={openLink}>
      <ProposalReviewContext.Provider value={proposalReview.context}>
      {proposalReview.popover}
      <div className={`viewer${htmlView ? ' html-view' : ''}`} ref={viewer} data-chat-open={isSidebarShown}>
      <header className={`topbar${htmlView ? ' html-topbar' : ''}`} data-editing={isEditing && !htmlView || undefined}>
        {htmlView ? <HtmlControls file={htmlView} isDocument={!urlHtmlView} areScriptsEnabled={areScriptsEnabled} onScripts={changeScripts} isReady={areScriptsEnabled && isBridgeReady}
          isPicking={isPicking} onPick={() => togglePicker(!isPicking)} zoom={htmlZoom} onZoom={changeHtmlZoom} /> : <>
        <div className="brand">
          <Icon name="logo" />
          <span>Sidecar</span>
        </div>
        <span className="separator" />
        {current && <TitleForm key={documentId} id={documentId} title={current.title} />}
        {Object.keys(state?.documents ?? {}).length > 1 && (
          <select
            className="document-picker"
            aria-label="Documents"
            value={documentId}
            onChange={async (event) => {
              const target = event.target.value;
              if (editMode.current && !await editMode.current.requestExit()) return;
              location.href = viewerPath(`/?document=${target}`);
            }}
          >
            {Object.values(state?.documents ?? {}).map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.title}
              </option>
            ))}
          </select>
        )}
        </>}
        <AgentStatus state={state} connected={connected} />
        {/* The page's zoom is also in Settings because a phone header has no room for its controls. */}
        <AppMenu version={state?.appVersion} sync={isEditing && !htmlView ? { on: editStatus.synced, toggle: () => editMode.current?.toggleSync() } : null} format={isEditing && !htmlView ? { busy: editStatus.formatting, disabledReason: hasCarriageReturn ? 'This file uses Windows (CRLF) line endings, which Prettier would change.' : undefined, run: async () => { await editMode.current?.format(); } } : null}>
          {htmlView && <ZoomControls zoom={htmlZoom} onZoom={changeHtmlZoom} />}
        </AppMenu>
        <button
          className="sidebar-toggle conversation-toggle"
          aria-label={isSidebarShown ? 'Hide conversations' : 'Show conversations'}
          title={`${isSidebarShown ? 'Hide conversations' : 'Show conversations'} (${conversationShortcut.label})`}
          aria-expanded={isSidebarShown}
          aria-controls="conversation-sidebar"
          onPointerDown={() => { if (!isSidebarShown) captureSelection(); }}
          onClick={toggleConversations}
        >
          <Icon name="panel" />
          <span>{isSidebarShown ? 'Document' : 'Chat'}</span>
        </button>
        {current && !htmlView && (editAnchor === null
          ? documentError ? null : <button ref={editButton} className="sidebar-toggle edit-action" disabled={hasCarriageReturn || !content.version} onClick={startEditing}
              title={hasCarriageReturn ? 'This file uses Windows (CRLF) line endings, which the editor would change. Edit it in your own editor.' : 'Edit this document'}>Edit</button>
          : <>
              {editStatus.dirty && <span className="markdown-edit-dirty">● Unsaved</span>}
              <button className="sidebar-toggle edit-action edit-sync-toggle" aria-pressed={editStatus.synced} title={`Sync scroll (${syncScrollShortcut})`} onClick={() => editMode.current?.toggleSync()}>Sync scroll</button>
              <button className="sidebar-toggle edit-action" disabled={!editStatus.dirty || editStatus.saving} onClick={() => { void editMode.current?.save(); }}>Save</button>
              <button className="sidebar-toggle edit-action" onClick={() => { void editMode.current?.requestExit(); }}>Done</button>
            </>)}
        {current && !htmlView && (
          <button className="sidebar-toggle" aria-label="Close document" title="Close document" disabled={isClosing} onClick={() => { void closeCurrentDocument(); }}>
            <Icon name="close" />
          </button>
        )}
      </header>
      {current?.workspace && <button
        className="files-edge-toggle"
        aria-label={isFilesShown ? 'Hide files' : 'Show files'} title={isFilesShown ? 'Hide files' : 'Show files'}
        aria-expanded={isFilesShown} aria-controls="files-panel"
        onClick={() => setFilesShown(shown => !shown)}
      ><Icon name="folder" /></button>}
      {blockedPage && <p className="app-error" role="alert">The browser blocked the new tab. <a href={blockedPage} target="_blank" rel="noopener noreferrer" onClick={() => setBlockedPage(null)}>Open the HTML page</a></p>}
      {error && (
        <p className="app-error" role="alert">
          {error}
        </p>
      )}
      <div className={`layout${isSidebarShown ? '' : ' sidebar-collapsed'}${isFilesShown && current?.workspace ? ' files-open' : ''}`}>
        {isFilesShown && current?.workspace && (
          <>
            <FilesPanel key={`${documentId}:${browserRoot}`} documentId={documentId} root={browserRoot ?? current.workspace} workspace={current.workspace}
              activePath={previewPath} reveal={fileReveal} comparison={comparison} onSelect={openAbsoluteFile} onRootChange={changeVisibleRoot} onOpenChanges={openChanges} />
            <ResizeHandle
              {...filesResize.handleProps}
              className="files-resize"
              side="left"
              hideHoverTrack
              tooltip="Drag to resize · Click to collapse"
              onCollapse={() => setFilesShown(false)}
            />
          </>
        )}
        <div className="document-workspace" id="document-workspace" ref={workspace}>
        <main ref={canvas} className={`canvas${htmlView ? ' html-canvas' : ''}${isEditing && !htmlView ? ' editing' : ''}`} style={htmlView ? { '--html-zoom': htmlZoom / 100 } as React.CSSProperties : undefined}>
          {htmlView ? <>
            {htmlNotice && <p className="html-notice" role="status">{htmlNotice}</p>}
            {pageDown ? <p role="alert">This HTML file is unavailable (HTTP {pageStatus}). It reloads when the file is back.</p>
              : htmlView.root || current?.workspace ? <HtmlFileViewer key={`${htmlView.path}:${htmlRoot}:${htmlReload}`} file={htmlFragment === undefined ? htmlView : { ...htmlView, fragment: htmlFragment }} areScriptsEnabled={areScriptsEnabled} bridge frameRef={frameRef} />
              : state ? <p role="alert">This document has no recorded workspace. Reopen it from your agent.</p> : <p role="status">Loading HTML file…</p>}
          </> : <div className="reading-width">
            {originalMessage?.quote && activeThreadId && (
              <OriginalDocument
                key={originalMessage.id}
                documentId={documentId}
                threadId={activeThreadId}
                selectionId={originalMessage.id}
                quote={originalMessage.quote}
                onReturn={() => setOriginalMessageId(null)}
              />
            )}
            {!originalMessage && (documentError || !current) && (
              <p data-testid="document-error" role="alert">
                {documentError || 'Open a document from your agent.'}
              </p>
            )}
            {editAnchor !== null && current ? (
              <MarkdownEditMode documentId={documentId} linkBase={current.path.replace(/\/[^/]*$/, '')} markdown={content.markdown} version={content.version} diskMarkdown={content.markdown} diskVersion={content.version}
                anchor={editAnchor} handleRef={editMode} quotes={editQuotes} onSelect={selectInEditor} onOpenQuote={openMessage} onExit={leaveEditing} onError={setError} onStatus={setEditStatus} />
            ) : (
            <article
              className="document-card w-full bg-card rounded-xl p-5 md:p-8 lg:p-10 xl:p-12 shadow-xl border border-border/50"
              id="document"
              hidden={!!originalMessage}
              ref={article}
              tabIndex={-1}
              aria-label="Document"
              key={`${content.version}:${canCollapseLists}`}
              onMouseUp={captureSelection}
              onTouchEnd={captureSelection}
              onClick={(event) => {
                if (ignoreClick.current || visitHighlight(event.target)) event.preventDefault();
              }}
              onKeyUp={(event) => {
                if (event.key.startsWith('Arrow') || event.key === 'Shift') captureSelection();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') cancel();
                if (
                  event.target instanceof HTMLElement &&
                  event.target.matches('mark') &&
                  ['Enter', ' '].includes(event.key)
                ) {
                  event.preventDefault();
                  visitHighlight(event.target);
                }
              }}
            >
              {current && !documentError && <DocumentHeader key={documentId} repoInfo={current.repoInfo} markdown={content.markdown} onError={setError} />}
              <MarkdownDocument markdown={content.markdown} documentId={documentId} linkBase={current?.path.replace(/\/[^/]*$/, '')} canCollapseHeadings canCollapseLists={canCollapseLists} sourceLines />
            </article>
            )}
          </div>}
        </main>
        <PinnedWindows key={documentId} viewScope={viewScope} isRestored={restoredView === documentId} watched={watched} workspace={workspace} threads={threads} files={files} onSetLineRangeVisible={(id, visible) => setFiles(previous => previous.map(file => file.id === id ? { ...file, isLineRangeVisible: visible } : file))} onSetFileScripts={(id, enabled) => setFiles(previous => previous.map(file => file.id === id ? { ...file, areScriptsEnabled: enabled } : file))} root={current?.workspace} documentId={documentId} comparison={comparison} changesScope={changesScope} onCloseChanges={() => setChangesScope(null)} onOpenChange={openChange} onQuoteFile={fileQuote => attachToConversation({ fileQuote })} onRevealFile={revealFile} openRequests={openPins} onOpened={ids => setOpenPins(previous => previous.filter(id => !ids.includes(id)))} onCloseFile={id => {
          setFiles(previous => previous.filter(file => file.id !== id));
          setPreviewPath(previous => `file:${previous}` === id ? null : previous);
        }} {...selectionActions} onGoToMessage={goToMessage} />
        </div>
        {isSidebarShown && (
          <ResizeHandle
            {...panelResize.handleProps}
            className="sidebar-resize"
            side="right"
            hideHoverTrack
            tooltip="Drag to resize · Click to collapse"
            onCollapse={() => setSidebarShown(false)}
          />
        )}
        <ConversationSidebar
          resolveButton={resolveButton}
          newThread={newThread}
          onUnreadChange={setUnreadCount}
          documentId={documentId}
          threads={threads}
          activeId={activeThreadId ?? null}
          onOpen={openThread}
          onCreated={(thread) =>
            setState((previous) =>
              previous && !previous.threads[thread.id]
                ? { ...previous, threads: { ...previous.threads, [thread.id]: thread } }
                : previous,
            )
          }
          requests={Object.values(state?.requests ?? {})}
          stream={state?.streams?.filter(reply => reply.threadId === activeThreadId).at(-1) ?? state?.stream ?? null}
          agentControl={state?.agentControl}
          isCompacting={state?.activity === 'compacting'}
          {...selectionActions}
          isShown={isSidebarShown}
          drafts={drafts}
          onRemoveSelection={clearSelection}
          activeMessageId={selectedMessages.find(({ selection }) => selection.id === activeMessageId)?.message.id ?? null}
          messageVisit={messageVisit}
          onMessageSent={request => setSentRequestId(request.id)}
          onOpenPin={id => {
            setOpenPins(previous => [...previous.filter(value => value !== id), id]);
            if (innerWidth <= 850) setSidebarShown(false);
          }}
          onGoToMessage={goToMessage}
          messageJump={messageJump}
          threadFile={threadFile}
          composerRevision={composerRevision}
          {...saveFirst}
        />
      </div>
      </div>
      {(((selection || htmlPending) && !composing) || choices) &&
        createPortal(
          <div
            ref={toolbar}
            key={choices ? 'choices' : draftKey}
            className={`floating selection-actions${choices ? '' : ' annotation-toolbar'}${isSidebarShown ? ' chat-open' : ''}`}
            onKeyDown={(event) => {
              if (event.key === 'Escape') cancel();
            }}
          >
            {choices ? (
              choices.ids.map((id) => {
                const entry = selectedMessages.find(({ selection }) => selection.id === id);
                const preview = entry?.selection.label ?? (entry ? messagePreview(entry.message.text) : 'Open message');
                return <button
                  key={id}
                  className="highlight-choice"
                  onClick={(event) => {
                    clearSelection();
                    if (!proposalReview.open(id, event.currentTarget)) openMessage(id);
                  }}
                >
                  <span className="highlight-choice-thread" title={entry?.thread.title ?? 'Unnamed'}>{entry?.thread.title ?? 'Unnamed'}</span>
                  <span className="highlight-choice-preview">{preview.length > 240 ? `${preview.slice(0, 240)}…` : preview}</span>
                </button>;
              })
            ) : (
              <>
                {/* C reaches this document only from a Markdown passage; an HTML page keeps its own keys. */}
                <button
                  className="comment-action"
                  onClick={openComment}
                  aria-label="Comment"
                  aria-keyshortcuts={htmlPending ? undefined : 'c'}
                  title={`Comment (${htmlPending ? '' : 'C or '}${commentShortcut})`}
                >
                  <Icon name="comment" />
                </button>
                <span className="toolbar-divider" aria-hidden="true" />
                <button onClick={cancel} aria-label="Cancel selection" title="Cancel">
                  <Icon name="close" />
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
      {composing &&
        (selection || htmlPending) &&
        createPortal(
          <section ref={composer} className={`floating comment-popover${isSidebarShown ? ' chat-open' : ''}`} role="dialog" aria-label="Comment on selection">
            <QuestionForm
              key={draftKey}
              documentId={documentId}
              quote={selection}
              fileQuote={htmlPending?.quote}
              threadFile={htmlPending ? threadFile : undefined}
              quoteIssue={selection ? passageIssue(selection) : null}
              disabled={!current}
              {...saveFirst}
              floating
              onCancel={cancel}
              onSent={sent}
              drafts={floatingDrafts}
              draftKey={draftKey}
              onSendingChange={(sending) => {
                sendingComment.current = sending;
              }}
            />
          </section>,
          document.body,
        )}
      </ProposalReviewContext.Provider>
    </WorkspaceLinks.Provider>
  );
}
const root = document.getElementById('root');
const query = new URLSearchParams(location.search);
if (root) createRoot(root).render(<SettingsProvider>{isGateway && publishedSlug() ? <PublishedPage slug={publishedSlug()!} /> : query.get('view') === 'html' && !isHtmlViewValid(readHtmlView()!) ? <p role="alert">Open this page with a document and file from its Sidecar viewer.</p> : (query.has('library') || isGateway && !query.has('document')) ? <DocumentLibrary /> : <App />}</SettingsProvider>);
