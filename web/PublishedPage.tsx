import { useEffect, useState } from 'react';
import type { PublishedPageSummary } from '../src/published.ts';
import { api, errorText } from './api.ts';
import { AppMenu } from './AppMenu.tsx';
import { Icon } from './conversations.tsx';

type PublishedTicket = PublishedPageSummary & { path: string; frameUrl: string };

export function publishedSlug(pathname = typeof location === 'undefined' ? '/' : location.pathname): string | null {
  const match = /^\/p\/([a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?)\/$/.exec(pathname);
  return match ? match[1] : null;
}

export function PublishedPage({ slug }: { slug: string }) {
  const [page, setPage] = useState<PublishedTicket | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    setError('');
    try {
      const result = await api<PublishedTicket>(`/api/published/${encodeURIComponent(slug)}/ticket`, {});
      setPage(result);
      document.title = `${result.title} — Sidecar`;
    } catch (reason) {
      setPage(null);
      setError(errorText(reason));
      document.title = 'Published page — Sidecar';
    } finally {
      setLoading(false);
    }
  }

  async function remove() {
    if (deleting || !window.confirm(`Delete published page “${page?.title ?? slug}”?\n\nIts URL /p/${slug}/ will stop working immediately.`)) return;
    setDeleting(true);
    setError('');
    try {
      await api(`/api/published/${encodeURIComponent(slug)}`, undefined, 'DELETE');
      location.href = '/';
    } catch (reason) {
      setError(errorText(reason));
      setDeleting(false);
    }
  }

  useEffect(() => {
    void load();
  }, [slug]);

  return (
    <>
      <header className="topbar html-topbar published-topbar">
        <a className="html-back sidebar-toggle" href="/" aria-label="All documents" title="All documents">
          <Icon name="back" />
          <span>All documents</span>
        </a>
        <strong className="published-title" title={page?.title ?? slug}>{page?.title ?? slug}</strong>
        <code className="html-filename">/p/{slug}/</code>
        <div className="library-actions">
          <button disabled={loading || deleting} onClick={() => { void load(); }}>Refresh</button>
          {page && <button disabled={loading || deleting} onClick={() => { void remove(); }}>Delete</button>}
          <AppMenu library />
        </div>
      </header>
      <main className="published-canvas">
        {error ? (
          <div className="reading-width" style={{ padding: '24px 16px' }}>
            <p role="alert">{error}</p>
            <p className="library-note"><a href="/">Return to All documents</a></p>
          </div>
        ) : page ? (
          <iframe
            key={page.frameUrl}
            className="file-preview-frame published-frame"
            title={page.title}
            sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            src={`${page.frameUrl}${location.hash}`}
          />
        ) : (
          <div className="reading-width" style={{ padding: '24px 16px' }}>
            <p role="status">Loading published page…</p>
          </div>
        )}
      </main>
    </>
  );
}
