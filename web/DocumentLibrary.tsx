import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@plannotator/ui/components/ui/dropdown-menu';
import { copyTextToClipboard } from '@plannotator/ui/utils/clipboard';
import { sortDocuments, sortSessions, sessionTimes, type LibrarySort } from '../src/library-sort.ts';
import { isGateway, viewerBase, viewerPath, libraryPath } from './viewer-path.ts';
import { useEffect, useState } from 'react';
import type { LibraryDocument, LibraryState, LibrarySession } from '../src/library.ts';
import type { PublishedPageSummary } from '../src/published.ts';
import { api, errorText, type ClosedDocument } from './api.ts';
import { confirmCloseDocument, confirmCloseAllDocuments } from './close-document.ts';
import { forgetDocument } from './useQuestionDrafts.ts';
import { AgentDot, Icon, age } from './conversations.tsx';
import { AgentSession } from './AgentSession.tsx';
import { MarkdownDocument } from './MarkdownDocument.tsx';
import { AppMenu } from './AppMenu.tsx';
import { isHtmlPath } from './HtmlFile.tsx';

type Preview = { markdown: string; title: string };
type PublishedEntry = PublishedPageSummary & { path: string };
function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
export function DocumentLibrary() {
  const [library, setLibrary] = useState<LibraryState | null>(null), [published, setPublished] = useState<PublishedEntry[]>([]), [error, setError] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null), [loading, setLoading] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [closing, setClosing] = useState<string | null>(null);
  const parameters = new URLSearchParams(location.search), key = parameters.get('owner'), id = parameters.get('document');
  const alias = viewerBase().split('/')[2], isAgentList = isGateway && !alias && !key;
  const session = library?.sessions.find(session => session.ownerKey === key || session.ownerAlias === alias);
  const preference = `sidecar.library.${isAgentList ? 'agents' : 'documents'}.sort`;
  const [sort, setSort] = useState<LibrarySort>(() => { try { return localStorage.getItem(preference) === 'activity' ? 'activity' : 'opened'; } catch { return 'opened'; } });
  const sessions = sortSessions(library?.sessions ?? [], sort);
  function chooseSort(value: string) {
    const next = value === 'activity' ? 'activity' : 'opened'; setSort(next);
    try { localStorage.setItem(preference, next); } catch { /* Sorting still works without browser storage. */ }
  }

  async function refresh() {
    setLoading(true); setError(''); setNow(Date.now());
    try {
      const [lib, pub] = await Promise.all([
        api<LibraryState>('/api/library'),
        isAgentList ? api<{ pages: PublishedEntry[] }>('/api/published') : Promise.resolve(null),
      ]);
      setLibrary(lib);
      if (pub) setPublished(pub.pages);
      if (key && id) {
        const result = await api<Preview>(`/api/library/${encodeURIComponent(key)}/documents/${encodeURIComponent(id)}`);
        setPreview(result); document.title = `${result.title} — Sidecar`;
      } else document.title = isAgentList ? 'Agents — Sidecar' : 'Documents — Sidecar';
    } catch (reason) { setError(errorText(reason)); }
    finally { setLoading(false); }
  }
  async function deleteDocument(owner: string, document: LibraryDocument, discardPending = false) {
    const result = await api<ClosedDocument>(`/api/library/${encodeURIComponent(owner)}/documents/${encodeURIComponent(document.id)}${discardPending ? '?discardPending=true' : ''}`, undefined, 'DELETE');
    const storageError = forgetDocument(result.documentId, result.threadIds);
    setLibrary(current => current && { ...current, sessions: current.sessions.map(session => session.ownerKey === owner
      ? { ...session, documents: session.documents.filter(item => item.id !== result.documentId) } : session).filter(session => isGateway || session.documents.length) });
    return result.cleanupError ?? storageError;
  }
  async function closeDocument(owner: string, document: LibraryDocument) {
    if (closing || !confirmCloseDocument(document.title)) return;
    setClosing(document.id); setError('');
    try { setError(await deleteDocument(owner, document) ?? ''); }
    catch (reason) { setError(errorText(reason)); }
    finally { setClosing(null); }
  }
  async function deletePublished(page: PublishedEntry) {
    if (closing || !window.confirm(`Delete published page “${page.title}”?\n\nIts URL ${page.path} will stop working immediately.`)) return;
    setClosing(page.slug); setError('');
    try {
      await api(`/api/published/${encodeURIComponent(page.slug)}`, undefined, 'DELETE');
      setPublished(current => current.filter(item => item.slug !== page.slug));
    } catch (reason) { setError(errorText(reason)); }
    finally { setClosing(null); }
  }
  async function removeAgent(session: LibrarySession) {
    const label = session.sessionName ?? session.ownerAlias ?? session.owner.sessionId;
    if (closing || !window.confirm(`Remove “${label}” from the agents list?\n\nThe agent session and files stay untouched. Opening a Sidecar document from this agent makes it appear again.`)) return;
    setClosing(session.ownerKey); setError('');
    try {
      await api(`/api/library/${encodeURIComponent(session.ownerKey)}`, undefined, 'DELETE');
      await refresh();
    } catch (reason) { setError(errorText(reason)); }
    finally { setClosing(null); }
  }
  async function closeAllDocuments(session: LibrarySession) {
    const label = `${session.sessionName ?? session.owner.agent} (${session.ownerAlias ?? session.owner.sessionId})`;
    if (closing || !session.documents.length || !confirmCloseAllDocuments(label, session.documents.length)) return;
    setClosing(session.ownerKey); setError('');
    let closed = 0;
    const errors: string[] = [];
    try {
      for (const document of session.documents) {
        try {
          const cleanupError = await deleteDocument(session.ownerKey, document, true); closed++;
          if (cleanupError) errors.push(`${document.title}: ${cleanupError}`);
        } catch (reason) { errors.push(`${document.title}: ${errorText(reason)}`); }
      }
      if (errors.length) setError(`Closed ${closed} of ${session.documents.length} documents. ${errors.join(' ')}`);
    } finally { setClosing(null); }
  }
  useEffect(() => {
    void refresh();
    if (key && id) void api(`/api/library/${encodeURIComponent(key)}/documents/${encodeURIComponent(id)}/opened`, {}).catch(reason => setError(errorText(reason)));
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      <header className="topbar">
        <a className="brand" href={libraryPath()}><Icon name="logo" />Sidecar</a>
        {session && <AgentSession owner={session.owner} />}
        <div className="library-actions"><button disabled={loading || !!closing} onClick={() => { void refresh(); }}>Refresh</button><AppMenu library /></div>
      </header>
      <main className="canvas library-canvas">
        <div className="reading-width">
          {error && <p role="alert">{error}</p>}
          {key && id ? (
            <>
              <p className="library-note"><a href={isGateway && alias ? viewerPath('/') : libraryPath()}>All documents</a> · Read-only preview. Open Sidecar from the original agent to continue the conversation.</p>
              {/* A stopped agent's HTML document is not rendered here: its frame belongs to the live viewer. */}
              {preview && isHtmlPath(session?.documents.find(document => document.id === id)?.path ?? '') ? <p>This is an HTML document. Open Sidecar from the original agent to view it with its conversations.</p>
                : preview && <article className="document-card w-full bg-card rounded-xl p-5 md:p-8 lg:p-10 xl:p-12 shadow-xl border border-border/50" aria-label="Document">
                <MarkdownDocument markdown={preview.markdown} documentId={id} libraryOwner={key} />
              </article>}
            </>
          ) : (
            <>
              {isGateway && alias && <a className="library-note" href="/">All agents</a>}
              <div className="library-heading"><h1>{isAgentList ? 'Agents' : 'Documents'}</h1>
                <DropdownMenu>
                  <DropdownMenuTrigger className="thread-filter" aria-label={isAgentList ? 'Sort agents' : 'Sort documents'}>{sort === 'opened' ? 'Last opened' : 'Recent conversation activity'}<Icon name="chevron" /></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="thread-filter-menu"><DropdownMenuRadioGroup value={sort} onValueChange={chooseSort}>
                    <DropdownMenuRadioItem closeOnClick value="opened">Last opened</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem closeOnClick value="activity">Recent conversation activity</DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup></DropdownMenuContent>
                </DropdownMenu>
              </div>
              {isAgentList ? sessions.map(session => <AgentRow key={session.ownerKey} session={session} sort={sort} now={now} onError={setError} disabled={loading || !!closing} onCloseAll={() => { void closeAllDocuments(session); }} onRemove={() => { void removeAgent(session); }} />) : sessions.map(session => (
                <section className="library-session" key={session.ownerKey} aria-label={`${session.owner.agent} ${session.owner.sessionId}`}>
                  <header className="library-owner-header">
                    <AgentIdentity session={session} details />
                  </header>
                  {sortDocuments(session.documents, sort).map(document => (
                    <div className="library-document-row" key={document.id}>
                    <a className="library-document" href={session.url
                      ? `${session.url}/?document=${document.id}`
                      : `${isGateway && session.ownerAlias ? `/a/${session.ownerAlias}/` : '/'}?library=1&owner=${encodeURIComponent(session.ownerKey)}&document=${document.id}`}>
                      <span><strong>{document.title}</strong><small title={document.path}>{document.path}</small></span>
                      <span className="library-document-meta"><span>{document.threadCount} {document.threadCount === 1 ? 'thread' : 'threads'} · {session.url ? 'Open' : 'Preview'}</span><LibraryTime times={document} sort={sort} now={now} /></span>
                    </a>
                    <button className="icon-button library-document-close" aria-label={`Close “${document.title}”`} title="Close document" disabled={loading || !!closing} onClick={() => { void closeDocument(session.ownerKey, document); }}>
                      <Icon name="close" />
                    </button>
                    </div>
                  ))}
                  {!session.documents.length && <p>No saved documents.</p>}
                </section>
              ))}
              {library && !library.sessions.length && <p>{isAgentList ? 'No saved agents.' : 'No saved documents.'}</p>}
              {!!library?.unavailable && <p role="alert">{library.unavailable} saved sessions could not be read.</p>}
              {isAgentList && (
                <section className="library-published" aria-label="Published pages">
                  <div className="library-heading"><h2>Published pages</h2></div>
                  {published.map(page => (
                    <div className="library-document-row" key={page.slug}>
                      <a className="library-document" href={page.path}>
                        <span><strong>{page.title}</strong><small title={page.path}>{page.path}</small></span>
                        <span className="library-document-meta">
                          <span>{page.fileCount} {page.fileCount === 1 ? 'file' : 'files'} · {formatBytes(page.totalBytes)}</span>
                          <span>Updated {age(page.updatedAt, now)}{age(page.updatedAt, now) !== 'now' ? ' ago' : ''}</span>
                        </span>
                      </a>
                      <button className="icon-button library-document-close" aria-label={`Delete “${page.title}”`} title="Delete published page" disabled={loading || !!closing} onClick={() => { void deletePublished(page); }}>
                        <Icon name="close" />
                      </button>
                    </div>
                  ))}
                  {!published.length && <p className="library-note">No published pages.</p>}
                </section>
              )}
            </>
          )}
        </div>
      </main>
    </>
  );
}

function AgentRow({ session, sort, now, onError, disabled, onCloseAll, onRemove }: { session: LibrarySession; sort: LibrarySort; now: number; onError: (error: string) => void; disabled: boolean; onCloseAll: () => void; onRemove: () => void }) {
  const [copied, setCopied] = useState(false), times = sessionTimes(session);
  return <section className="library-agent-row library-session">
    <a className="library-document" href={`/a/${session.ownerAlias}/`}>
      <AgentIdentity session={session} />
      <span className="library-document-meta"><span>{session.documents.length} {session.documents.length === 1 ? 'document' : 'documents'} · {session.url ? 'Running' : 'Stopped'}</span>
        <LibraryTime times={times} sort={sort} now={now} /></span>
    </a>
    <DropdownMenu onOpenChange={open => { if (open) setCopied(false); }}>
      <DropdownMenuTrigger className="icon-button" aria-label="Agent actions" title="Agent actions" disabled={disabled}><Icon name="more" /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="thread-filter-menu">
        <DropdownMenuItem closeOnClick={false} onClick={async () => {
          if (await copyTextToClipboard(session.owner.sessionId)) setCopied(true); else onError('Could not copy the session ID.');
        }}><Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied session ID' : 'Copy session ID'}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={session.documents.length ? onCloseAll : onRemove}><Icon name="close" />{session.documents.length ? 'Close all documents' : 'Remove agent'}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </section>;
}

const activityLabels: Record<string, string> = { idle: 'Idle', busy: 'Busy', waiting: 'Waiting for input', compacting: 'Compacting' };
function LibraryAgentDot({ session }: { session: LibrarySession }) {
  const label = !session.url ? 'No viewer running' : session.online === false ? 'Offline' : session.online ? `Online · ${activityLabels[session.activity] ?? 'Unknown'}` : 'Status unknown';
  const activity = session.online ? session.activity : session.online === false ? 'offline' : 'unknown';
  return <AgentDot label={label} tip={`${label} (as of last refresh)`} activity={activity} focusable={false} />;
}

function AgentIdentity({ session, details = false }: { session: LibrarySession; details?: boolean }) {
  const workspace = sortDocuments(session.documents, 'opened')[0]?.workspace;
  const name = session.sessionName || workspace?.branch || 'Unnamed session';
  return <span className="library-agent-identity">
    <strong className="library-agent-name" title={name}><LibraryAgentDot session={session} /> {name}</strong>
    <span className="library-agent-meta">
      {session.sessionName && workspace?.branch && <span className="library-agent-branch" title={workspace.branch}>{workspace.branch}</span>}
      {details ? <AgentSession owner={session.owner} /> : <span>{session.owner.agent === 'claude' ? 'Claude' : session.owner.agent === 'antigravity' ? 'Antigravity' : 'Codex'}</span>}
      <code className="library-session-id" title={session.owner.sessionId}>{!details && session.ownerAlias && `${session.ownerAlias}:`}{session.owner.sessionId.slice(0, 3)}…{session.owner.sessionId.slice(-3)}</code>
    </span>
    {workspace && <small className="library-agent-context"><span title={workspace.path}>{workspace.displayPath}</span></small>}
  </span>;
}

function LibraryTime({ times, sort, now }: { times: Pick<LibraryDocument, 'lastOpenedAt' | 'updatedAt'>; sort: LibrarySort; now: number }) {
  const time = sort === 'activity' ? times.updatedAt : times.lastOpenedAt, relative = time ? age(time, now) : null;
  return <span>{sort === 'activity' ? 'Last message:' : 'Last opened'} {time ? <time dateTime={new Date(time).toISOString()} title={new Date(time).toLocaleString()}>{relative}{sort === 'opened' && relative !== 'now' ? ' ago' : ''}</time> : '—'}</span>;
}
