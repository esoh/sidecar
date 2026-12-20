import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { DomainError, isObject } from './store.ts';

export const MAX_PUBLISHED_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_PUBLISHED_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_PUBLISHED_BUNDLE_BYTES = 200 * 1024 * 1024;
export const MAX_PUBLISHED_FILES = 500;
export const DEFAULT_REPLACE_GRACE_MS = 30_000;
export const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_TOKENS = 2048;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const isHtmlExtension = (ext: string) => ext === '.html' || ext === '.htm';
export const isPublishedSlug = (value: string): boolean => /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(value);

export type PublishedPageSummary = {
  slug: string;
  title: string;
  entry: string;
  version: string;
  createdAt: number;
  updatedAt: number;
  fileCount: number;
  totalBytes: number;
};

export type PublishInput = {
  file?: string;
  dir?: string;
  entry?: string;
  slug?: string;
  title?: string;
  replace?: boolean;
};

export type PublishResult = PublishedPageSummary & {
  replaced: boolean;
  skippedFiles: number;
};

export type PublishedStoreOptions = {
  directory: string;
  graceMs?: number;
  maxHtmlBytes?: number;
  maxFileBytes?: number;
  maxBundleBytes?: number;
  maxFiles?: number;
  tokenTtlMs?: number;
};

export type ResolvedPublishedAsset = {
  filePath: string;
  mime: string;
  isHtml: boolean;
  version: string;
  relPath: string;
  size: number;
  releaseReader: () => void;
};

type PublishedIndex = {
  version: 1;
  pages: Record<string, PublishedPageSummary>;
};

type TokenRecord = {
  slug: string;
  version: string;
  isLan: boolean;
  expiresAt: number;
};

type RetiredRecord = {
  slug: string;
  version: string;
  pendingCleanup: boolean;
  timer: NodeJS.Timeout;
};

const EXTERNAL_LINK_HELPER = String.raw`<script>(function(){'use strict';document.addEventListener('click',function(e){if(e.defaultPrevented)return;var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a||a.getAttribute('target'))return;var h=(a.getAttribute('href')||'').trim();if(/^https?:\/\//i.test(h)){a.setAttribute('target','_blank');a.setAttribute('rel','noopener noreferrer');}});})();</script>`;

export function injectPublishedHelper(html: string): string {
  const at = /^\uFEFF?(?:\s|<!--(?:(?!-->)[\s\S])*-->)*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0;
  return `${html.slice(0, at)}${EXTERNAL_LINK_HELPER}${html.slice(at)}`;
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return undefined;
  const cleaned = decodeBasicEntities(match[1]).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : undefined;
}

function slugPrefix(value: string): string {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return base || 'page';
}

function normalizeRelativeAssetPath(input: string): string {
  if (!input || input.includes('\0') || input.includes('\\') || input.startsWith('/')) {
    throw new DomainError('Invalid asset path', 400);
  }
  const normalized = posix.normalize(input);
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    throw new DomainError('Invalid asset path', 400);
  }
  const segments = normalized.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    throw new DomainError('Invalid asset path', 400);
  }
  return normalized;
}

function parseByteRange(header: string, size: number): { start: number; end: number } | 'unsatisfiable' {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || size <= 0) return 'unsatisfiable';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'unsatisfiable';
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'unsatisfiable';
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable';
  return { start, end };
}

export async function openPublishedStore(options: PublishedStoreOptions) {
  const directory = resolve(options.directory);
  const blobsDir = join(directory, 'blobs');
  const indexPath = join(directory, 'index.json');
  const graceMs = options.graceMs ?? DEFAULT_REPLACE_GRACE_MS;
  const maxHtmlBytes = options.maxHtmlBytes ?? MAX_PUBLISHED_HTML_BYTES;
  const maxFileBytes = options.maxFileBytes ?? MAX_PUBLISHED_FILE_BYTES;
  const maxBundleBytes = options.maxBundleBytes ?? MAX_PUBLISHED_BUNDLE_BYTES;
  const maxFiles = options.maxFiles ?? MAX_PUBLISHED_FILES;
  const tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;

  await mkdir(blobsDir, { recursive: true, mode: 0o700 });

  let index: PublishedIndex = { version: 1, pages: {} };
  try {
    const raw: unknown = JSON.parse(await readFile(indexPath, 'utf8'));
    if (isObject(raw) && raw.version === 1 && isObject(raw.pages)) {
      for (const [slug, value] of Object.entries(raw.pages)) {
        if (!isPublishedSlug(slug) || !isObject(value)) continue;
        if (
          typeof value.title === 'string' &&
          typeof value.entry === 'string' &&
          typeof value.version === 'string' &&
          /^[a-f0-9-]{8,64}$/i.test(value.version) &&
          typeof value.createdAt === 'number' &&
          typeof value.updatedAt === 'number' &&
          typeof value.fileCount === 'number' &&
          typeof value.totalBytes === 'number'
        ) {
          index.pages[slug] = {
            slug,
            title: value.title,
            entry: value.entry,
            version: value.version,
            createdAt: value.createdAt,
            updatedAt: value.updatedAt,
            fileCount: value.fileCount,
            totalBytes: value.totalBytes,
          };
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }

  // Prune orphan blob directories left behind by crashes.
  const slugDirs = await readdir(blobsDir, { withFileTypes: true }).catch(() => []);
  for (const slugDir of slugDirs) {
    if (!slugDir.isDirectory()) continue;
    const active = index.pages[slugDir.name];
    if (!active) {
      await rm(join(blobsDir, slugDir.name), { recursive: true, force: true });
      continue;
    }
    const versions = await readdir(join(blobsDir, slugDir.name), { withFileTypes: true }).catch(() => []);
    for (const versionDir of versions) {
      if (versionDir.name !== active.version) {
        await rm(join(blobsDir, slugDir.name, versionDir.name), { recursive: true, force: true });
      }
    }
  }

  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  }

  async function saveIndex() {
    const tmp = `${indexPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(index, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(tmp, indexPath);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  const tokens = new Map<string, TokenRecord>();
  const retired = new Map<string, RetiredRecord>();
  const activeReaders = new Map<string, number>();
  const versionKey = (slug: string, version: string) => `${slug}\0${version}`;

  function revokeTokensFor(slug: string, version?: string) {
    for (const [tok, rec] of tokens) {
      if (rec.slug === slug && (version === undefined || rec.version === version)) {
        tokens.delete(tok);
      }
    }
  }

  function revokeLanTokens() {
    for (const [tok, rec] of tokens) {
      if (rec.isLan) tokens.delete(tok);
    }
  }

  function cleanupRetired(slug: string, version: string) {
    const key = versionKey(slug, version);
    const rec = retired.get(key);
    if (rec) {
      clearTimeout(rec.timer);
      retired.delete(key);
    }
    revokeTokensFor(slug, version);
    void rm(join(blobsDir, slug, version), { recursive: true, force: true }).catch(() => {});
  }

  function scheduleRetirement(slug: string, version: string) {
    const key = versionKey(slug, version);
    const existing = retired.get(key);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const current = retired.get(key);
      if (!current) return;
      if ((activeReaders.get(key) ?? 0) > 0) {
        current.pendingCleanup = true;
        return;
      }
      cleanupRetired(slug, version);
    }, graceMs);
    timer.unref();
    retired.set(key, { slug, version, pendingCleanup: false, timer });
  }

  function list(): PublishedPageSummary[] {
    return Object.values(index.pages).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function get(slug: string): PublishedPageSummary | undefined {
    return isPublishedSlug(slug) ? index.pages[slug] : undefined;
  }

  async function publish(input: PublishInput): Promise<PublishResult> {
    const hasFile = typeof input.file === 'string' && input.file.length > 0;
    const hasDir = typeof input.dir === 'string' && input.dir.length > 0;
    if (hasFile === hasDir) throw new DomainError('Provide exactly one of --file or --dir');

    const source = (hasFile ? input.file : input.dir)!;
    if (!isAbsolute(source) || source.includes('\0')) {
      throw new DomainError('Published source path must be absolute');
    }

    if (input.slug !== undefined && !isPublishedSlug(input.slug)) {
      throw new DomainError('Slug must be 1–80 lowercase letters, digits, or hyphens');
    }

    const stageId = randomUUID();
    const stageDir = join(blobsDir, `.stage-${stageId}`);
    await mkdir(stageDir, { recursive: true, mode: 0o700 });

    let entryRel = 'index.html';
    let fileCount = 0;
    let totalBytes = 0;
    let skippedFiles = 0;
    let entryHtmlText = '';

    try {
      if (hasFile) {
        const parentReal = await realpath(dirname(source)).catch(() => {
          throw new DomainError('Published file is unavailable', 404);
        });
        const candidate = join(parentReal, basename(source));
        const info = await lstat(candidate).catch(() => {
          throw new DomainError('Published file is unavailable', 404);
        });
        if (info.isSymbolicLink()) throw new DomainError('Published files cannot be symlinks', 400);
        if (!info.isFile()) throw new DomainError('Published path must be a regular file', 400);
        const ext = extname(candidate).toLowerCase();
        if (!isHtmlExtension(ext)) throw new DomainError('Published --file must be an .html or .htm file', 400);
        if (info.size > maxHtmlBytes) {
          throw new DomainError(`HTML file exceeds the ${Math.round(maxHtmlBytes / (1024 * 1024))} MiB limit`, 413);
        }
        if (info.size > maxBundleBytes) {
          throw new DomainError(`Bundle exceeds the ${Math.round(maxBundleBytes / (1024 * 1024))} MiB limit`, 413);
        }
        entryHtmlText = await readFile(candidate, 'utf8');
        await copyFile(candidate, join(stageDir, entryRel));
        fileCount = 1;
        totalBytes = info.size;
      } else {
        const dirInfo = await lstat(source).catch(() => {
          throw new DomainError('Published directory is unavailable', 404);
        });
        if (dirInfo.isSymbolicLink()) throw new DomainError('Published directory cannot be a symlink', 400);
        if (!dirInfo.isDirectory()) throw new DomainError('Published --dir must be a directory', 400);
        const realRoot = await realpath(source);

        entryRel = normalizeRelativeAssetPath(input.entry ?? 'index.html');
        if (!isHtmlExtension(extname(entryRel).toLowerCase())) {
          throw new DomainError('Bundle --entry must be an .html or .htm file', 400);
        }

        let foundEntry = false;
        async function walk(currentDir: string) {
          const entries = await readdir(currentDir, { withFileTypes: true });
          for (const dirent of entries) {
            if (dirent.name.startsWith('.')) continue;
            const fullPath = join(currentDir, dirent.name);
            if (dirent.isSymbolicLink()) {
              throw new DomainError('Published bundles cannot contain symlinks', 400);
            }
            if (dirent.isDirectory()) {
              await walk(fullPath);
              continue;
            }
            if (!dirent.isFile()) continue;

            const rel = relative(realRoot, fullPath).split(sep).join('/');
            const ext = extname(dirent.name).toLowerCase();
            if (!MIME_TYPES[ext]) {
              skippedFiles++;
              continue;
            }
            const info = await stat(fullPath);
            fileCount++;
            if (fileCount > maxFiles) {
              throw new DomainError(`Bundle exceeds the ${maxFiles} file limit`, 413);
            }
            const limit = isHtmlExtension(ext) ? maxHtmlBytes : maxFileBytes;
            if (info.size > limit) {
              throw new DomainError(`File ${rel} exceeds the ${Math.round(limit / (1024 * 1024))} MiB limit`, 413);
            }
            totalBytes += info.size;
            if (totalBytes > maxBundleBytes) {
              throw new DomainError(`Bundle exceeds the ${Math.round(maxBundleBytes / (1024 * 1024))} MiB limit`, 413);
            }

            const destPath = join(stageDir, ...rel.split('/'));
            if (relative(stageDir, destPath).startsWith('..')) {
              throw new DomainError('Invalid bundle path', 400);
            }
            await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
            await copyFile(fullPath, destPath);
            if (rel === entryRel) {
              foundEntry = true;
              entryHtmlText = await readFile(fullPath, 'utf8');
            }
          }
        }

        await walk(realRoot);
        if (!foundEntry) {
          throw new DomainError(`Entry HTML file "${entryRel}" was not found in bundle`, 400);
        }
      }

      const explicitTitle = typeof input.title === 'string' ? input.title.trim().slice(0, 200) : '';
      const extractedTitle = extractHtmlTitle(entryHtmlText);
      const baseNameTitle = basename(source, extname(source));

      return await serialize(async () => {
        let slug = input.slug;
        if (!slug) {
          const prefix = slugPrefix(explicitTitle || extractedTitle || baseNameTitle);
          for (let i = 0; i < 8; i++) {
            const candidate = `${prefix}-${randomBytes(3).toString('hex')}`;
            if (!index.pages[candidate]) {
              slug = candidate;
              break;
            }
          }
          if (!slug) throw new DomainError('Could not allocate a unique slug', 500);
        }

        const existing = index.pages[slug];
        if (existing && !input.replace) {
          throw new DomainError(`Published page "${slug}" already exists. Pass --replace to update it.`, 409);
        }

        const version = randomBytes(8).toString('hex');
        const slugRoot = join(blobsDir, slug);
        const versionDir = join(slugRoot, version);
        await mkdir(slugRoot, { recursive: true, mode: 0o700 });
        await rename(stageDir, versionDir);

        const now = Date.now();
        const record: PublishedPageSummary = {
          slug,
          title: explicitTitle || extractedTitle || slug,
          entry: entryRel,
          version,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          fileCount,
          totalBytes,
        };
        index.pages[slug] = record;
        await saveIndex();

        if (existing) {
          scheduleRetirement(slug, existing.version);
        }

        return { ...record, replaced: Boolean(existing), skippedFiles };
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function remove(slug: string): Promise<void> {
    if (!isPublishedSlug(slug)) throw new DomainError('Published page not found', 404);
    await serialize(async () => {
      const existing = index.pages[slug];
      if (!existing) throw new DomainError('Published page not found', 404);
      delete index.pages[slug];
      await saveIndex();

      for (const [key, rec] of retired) {
        if (rec.slug === slug) {
          clearTimeout(rec.timer);
          retired.delete(key);
        }
      }
      revokeTokensFor(slug);
      await rm(join(blobsDir, slug), { recursive: true, force: true });
    });
  }

  function mintToken(slug: string, isLan: boolean): { token: string; page: PublishedPageSummary; frameUrl: string } {
    const page = get(slug);
    if (!page) throw new DomainError('Published page not found', 404);
    const now = Date.now();
    for (const [tok, rec] of tokens) {
      if (rec.expiresAt <= now) tokens.delete(tok);
    }
    while (tokens.size >= MAX_TOKENS) {
      const oldest = tokens.keys().next().value;
      if (!oldest) break;
      tokens.delete(oldest);
    }
    const token = randomBytes(24).toString('base64url');
    tokens.set(token, { slug, version: page.version, isLan, expiresAt: now + tokenTtlMs });
    return { token, page, frameUrl: `/p/${slug}/_/${token}/${page.entry}` };
  }

  async function resolveTokenAsset(slug: string, token: string, rawRelPath: string, isLan: boolean): Promise<ResolvedPublishedAsset> {
    const record = tokens.get(token);
    if (!record || record.expiresAt <= Date.now()) {
      if (record) tokens.delete(token);
      throw new DomainError('Published page not found', 404);
    }
    if (record.slug !== slug || record.isLan !== isLan) {
      throw new DomainError('Published page not found', 404);
    }

    const key = versionKey(slug, record.version);
    const active = index.pages[slug];
    const isCurrent = active?.version === record.version;
    const isRetired = retired.has(key);
    if (!isCurrent && !isRetired) {
      throw new DomainError('Published page not found', 404);
    }

    const relPath = normalizeRelativeAssetPath(rawRelPath);
    const ext = extname(relPath).toLowerCase();
    const mime = MIME_TYPES[ext];
    if (!mime) throw new DomainError('Unsupported asset type', 404);

    const versionRoot = await realpath(join(blobsDir, slug, record.version)).catch(() => {
      throw new DomainError('Published page not found', 404);
    });
    const candidate = join(versionRoot, ...relPath.split('/'));
    const filePath = await realpath(candidate).catch(() => {
      throw new DomainError('Published asset not found', 404);
    });
    if (relative(versionRoot, filePath).startsWith('..') || isAbsolute(relative(versionRoot, filePath))) {
      throw new DomainError('Invalid asset path', 403);
    }
    const info = await stat(filePath).catch(() => {
      throw new DomainError('Published asset not found', 404);
    });
    if (!info.isFile()) throw new DomainError('Published asset not found', 404);

    activeReaders.set(key, (activeReaders.get(key) ?? 0) + 1);
    let released = false;
    const releaseReader = () => {
      if (released) return;
      released = true;
      const remaining = (activeReaders.get(key) ?? 1) - 1;
      if (remaining <= 0) activeReaders.delete(key);
      else activeReaders.set(key, remaining);

      const retiredRec = retired.get(key);
      if (remaining <= 0 && retiredRec?.pendingCleanup) {
        cleanupRetired(slug, record.version);
      }
    };

    return {
      filePath,
      mime,
      isHtml: isHtmlExtension(ext),
      version: record.version,
      relPath,
      size: info.size,
      releaseReader,
    };
  }

  function close() {
    for (const rec of retired.values()) clearTimeout(rec.timer);
    retired.clear();
  }

  return {
    list,
    get,
    publish,
    delete: remove,
    mintToken,
    revokeLanTokens,
    resolveTokenAsset,
    close,
    limits: {
      maxHtmlBytes,
      maxFileBytes,
      maxBundleBytes,
      maxFiles,
    },
  };
}

export async function servePublishedAsset(
  request: IncomingMessage,
  response: ServerResponse,
  asset: ResolvedPublishedAsset,
  context: { origin: string; slug: string; token: string },
): Promise<void> {
  const { filePath, mime, isHtml, version, size, releaseReader } = asset;
  const method = request.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    releaseReader();
    throw new DomainError('Method not allowed', 405);
  }

  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Type', mime);

  if (isHtml) {
    try {
      const assetPrefix = `${context.origin}/p/${context.slug}/_/${context.token}/`;
      response.setHeader(
        'Content-Security-Policy',
        `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline' ${assetPrefix}; style-src 'unsafe-inline' ${assetPrefix}; img-src ${assetPrefix} data: blob:; media-src ${assetPrefix} data: blob:; font-src ${assetPrefix} data:; connect-src ${assetPrefix}; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self';`,
      );
      response.setHeader('Cache-Control', 'no-store');
      if (method === 'HEAD') {
        response.writeHead(200);
        response.end();
        return;
      }
      const html = injectPublishedHelper(await readFile(filePath, 'utf8'));
      response.writeHead(200);
      response.end(html);
      return;
    } finally {
      releaseReader();
    }
  }

  response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  response.setHeader('Cache-Control', 'private, no-cache');
  response.setHeader('Accept-Ranges', 'bytes');
  const etag = `"${version}:${size}"`;
  response.setHeader('ETag', etag);

  if (method === 'HEAD') {
    response.setHeader('Content-Length', String(size));
    response.writeHead(200);
    response.end();
    releaseReader();
    return;
  }

  const rangeHeader = typeof request.headers.range === 'string' ? request.headers.range : undefined;
  if (!rangeHeader) {
    const ifNoneMatch = request.headers['if-none-match'];
    if (ifNoneMatch?.split(',').map(v => v.trim()).some(v => v === etag || v === '*')) {
      response.writeHead(304);
      response.end();
      releaseReader();
      return;
    }
  }

  let start = 0;
  let end = size - 1;
  let status = 200;
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, size);
    if (parsed === 'unsatisfiable') {
      response.setHeader('Content-Range', `bytes */${size}`);
      response.writeHead(416);
      response.end();
      releaseReader();
      return;
    }
    start = parsed.start;
    end = parsed.end;
    status = 206;
    response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }

  const length = size === 0 ? 0 : end - start + 1;
  response.setHeader('Content-Length', String(length));
  response.writeHead(status);
  if (length === 0) {
    response.end();
    releaseReader();
    return;
  }

  const stream = createReadStream(filePath, { start, end });
  const cleanup = () => {
    releaseReader();
  };
  response.once('close', () => {
    stream.destroy();
    cleanup();
  });
  stream.once('error', () => {
    if (!response.destroyed) response.destroy();
    cleanup();
  });
  stream.once('end', cleanup);
  stream.pipe(response);
}
