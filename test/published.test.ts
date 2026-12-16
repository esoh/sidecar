import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  MAX_PUBLISHED_BUNDLE_BYTES,
  MAX_PUBLISHED_FILE_BYTES,
  MAX_PUBLISHED_FILES,
  MAX_PUBLISHED_HTML_BYTES,
  openPublishedStore,
} from '../src/published.ts';
import { gatewayCli, setupGateway } from './gateway-support.ts';

const execFileAsync = promisify(execFile);

async function makeVideo(path: string, format: 'mp4' | 'webm') {
  const args =
    format === 'mp4'
      ? ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.4', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path]
      : ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=0.4', '-c:v', 'libvpx-vp9', '-b:v', '50k', path];
  await execFileAsync('ffmpeg', args, { timeout: 15000 });
}

test('published store validates single-file, bundle, symlinks, and size limits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sidecar-pub-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(MAX_PUBLISHED_HTML_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_PUBLISHED_FILE_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_PUBLISHED_BUNDLE_BYTES, 200 * 1024 * 1024);
  assert.equal(MAX_PUBLISHED_FILES, 500);

  const store = await openPublishedStore({
    directory: join(root, 'published'),
    maxHtmlBytes: 200,
    maxFileBytes: 300,
    maxBundleBytes: 450,
    maxFiles: 3,
    graceMs: 50,
  });
  t.after(() => store.close());

  const src = join(root, 'src');
  await mkdir(src, { recursive: true });
  const single = join(src, 'dash.html');
  await writeFile(single, '<!doctype html><title>Work in Flight</title><p>ok</p>');

  const pub1 = await store.publish({ file: single, slug: 'work-status' });
  assert.equal(pub1.slug, 'work-status');
  assert.equal(pub1.title, 'Work in Flight');
  assert.equal(pub1.fileCount, 1);

  await assert.rejects(() => store.publish({ file: single, slug: 'work-status' }), /already exists/i);
  const pub2 = await store.publish({ file: single, slug: 'work-status', title: 'Custom Title', replace: true });
  assert.equal(pub2.replaced, true);
  assert.equal(pub2.title, 'Custom Title');
  assert.notEqual(pub2.version, pub1.version);

  const linkHtml = join(src, 'link.html');
  await symlink(single, linkHtml);
  await assert.rejects(() => store.publish({ file: linkHtml }), /symlinks/i);

  const bundle = join(src, 'bundle');
  await mkdir(join(bundle, '.git'), { recursive: true });
  await mkdir(join(bundle, 'img'), { recursive: true });
  await writeFile(join(bundle, 'index.html'), '<title>Bundle</title><img src="img/a.png">');
  await writeFile(join(bundle, 'img', 'a.png'), Buffer.alloc(100, 1));
  await writeFile(join(bundle, 'notes.md'), '# ignored');
  await writeFile(join(bundle, '.git', 'HEAD'), 'ref: refs/heads/main');

  const bpub = await store.publish({ dir: bundle });
  assert.equal(bpub.title, 'Bundle');
  assert.equal(bpub.fileCount, 2);
  assert.equal(bpub.skippedFiles, 1);

  await symlink(single, join(bundle, 'evil.html'));
  await assert.rejects(() => store.publish({ dir: bundle, slug: 'bad-sym' }), /symlinks/i);
  await rm(join(bundle, 'evil.html'));

  await writeFile(join(bundle, 'big.html'), 'x'.repeat(250));
  await assert.rejects(() => store.publish({ dir: bundle, slug: 'too-big-html' }), /limit/i);
  await rm(join(bundle, 'big.html'));

  await writeFile(join(bundle, 'img', 'b.png'), Buffer.alloc(200, 2));
  await writeFile(join(bundle, 'img', 'c.png'), Buffer.alloc(200, 3));
  await assert.rejects(() => store.publish({ dir: bundle, slug: 'too-many' }), /limit/i);
});

test('in-flight readers survive replacement grace window and delete revokes immediately', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sidecar-pub-grace-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = await openPublishedStore({ directory: join(root, 'published'), graceMs: 80 });
  t.after(() => store.close());

  const f1 = join(root, 'v1.html');
  const f2 = join(root, 'v2.html');
  await writeFile(f1, '<title>V1</title><p>one</p>');
  await writeFile(f2, '<title>V2</title><p>two</p>');

  const p1 = await store.publish({ file: f1, slug: 'live-dash' });
  const tok1 = store.mintToken('live-dash', false);

  // Hold an active reader on v1 while replacing with v2.
  const activeV1 = await store.resolveTokenAsset('live-dash', tok1.token, 'index.html', false);
  const p2 = await store.publish({ file: f2, slug: 'live-dash', replace: true });
  assert.notEqual(p2.version, p1.version);

  const tok2 = store.mintToken('live-dash', false);
  const resV2 = await store.resolveTokenAsset('live-dash', tok2.token, 'index.html', false);
  assert.equal(resV2.version, p2.version);
  resV2.releaseReader();

  // Wait past graceMs while activeV1 is still held: v1 must remain readable until released.
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal((await stat(activeV1.filePath)).isFile(), true);
  activeV1.releaseReader();

  // After release + pending cleanup, v1 is gone and its token is revoked.
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(() => store.resolveTokenAsset('live-dash', tok1.token, 'index.html', false), /not found/i);

  // Publish v3, hold v2 in grace window, then delete immediately revokes both.
  const tok2b = store.mintToken('live-dash', false);
  await store.publish({ file: f1, slug: 'live-dash', replace: true });
  const tok3 = store.mintToken('live-dash', false);

  await store.delete('live-dash');
  await assert.rejects(() => store.resolveTokenAsset('live-dash', tok2b.token, 'index.html', false), /not found/i);
  await assert.rejects(() => store.resolveTokenAsset('live-dash', tok3.token, 'index.html', false), /not found/i);
  await assert.rejects(() => stat(join(root, 'published', 'blobs', 'live-dash')));
});

test('gateway serves published MP4/WebM with byte ranges, enforces isolation, and revokes on delete/passphrase rotation', async t => {
  const f = await setupGateway(t);
  const bundle = join(f.root, 'review-bundle');
  await mkdir(bundle, { recursive: true });
  const mp4Path = join(bundle, 'clip.mp4');
  const webmPath = join(bundle, 'clip.webm');
  await makeVideo(mp4Path, 'mp4');
  await makeVideo(webmPath, 'webm');
  const mp4Bytes = await readFile(mp4Path);
  const webmBytes = await readFile(webmPath);

  await writeFile(
    join(bundle, 'index.html'),
    '<!doctype html><html><head><title>Video Review</title></head><body><video controls src="clip.mp4"></video><video controls src="clip.webm"></video></body></html>',
  );

  const token = (await readFile(join(f.root, 'gateway/agent-token'), 'utf8')).trim();
  const pubRes = await fetch(`${f.gateway.url}/gateway/published`, {
    method: 'POST',
    headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: bundle, slug: 'video-review' }),
  });
  assert.equal(pubRes.status, 201);

  const ticketRes = await f.view('/api/published/video-review/ticket', {});
  assert.equal(ticketRes.status, 200);
  const ticket = await ticketRes.json();
  assert.ok(ticket.frameUrl.startsWith('/p/video-review/_/'));

  const htmlRes = await fetch(f.gateway.url + ticket.frameUrl);
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get('content-security-policy') ?? '';
  assert.match(csp, /sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.match(csp, /media-src http:\/\/127\.0\.0\.1:\d+\/p\/video-review\/_\/[^;]+ data: blob:/);
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /target','_blank'/);

  const baseAsset = ticket.frameUrl.replace(/index\.html$/, '');
  for (const [name, expectedBytes, expectedMime] of [
    ['clip.mp4', mp4Bytes, 'video/mp4'],
    ['clip.webm', webmBytes, 'video/webm'],
  ] as const) {
    const headRes = await fetch(`${f.gateway.url}${baseAsset}${name}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), expectedMime);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(headRes.headers.get('content-length')), expectedBytes.length);

    const rangeRes = await fetch(`${f.gateway.url}${baseAsset}${name}`, {
      headers: { Range: 'bytes=0-15', Origin: 'null' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${expectedBytes.length}`);
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), expectedBytes.subarray(0, 16));

    const badRange = await fetch(`${f.gateway.url}${baseAsset}${name}`, {
      headers: { Range: `bytes=${expectedBytes.length + 10}-${expectedBytes.length + 20}` },
    });
    assert.equal(badRange.status, 416);
  }

  // LAN / tunnel auth + passphrase rotation revocation.
  await f.gateway.setNetworkAccess(true, 'passphrase-one', 'https://sidecar.example');
  const target = f.gateway.networkStatus(true).tunnelTarget!;
  const lanCall = (path: string, body?: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>((resolve, reject) => {
      const req = httpRequest(
        target + path,
        {
          method: body === undefined ? 'GET' : 'POST',
          headers: { Host: 'sidecar.example', 'X-Forwarded-Proto': 'https', Origin: 'https://sidecar.example', ...headers },
        },
        res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', part => { text += part; });
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });

  assert.match((await lanCall('/p/video-review/')).text, /Passphrase/);
  const login = await lanCall('/p/video-review/', 'passphrase=passphrase-one', { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(login.status, 303);
  const lanCookie = String(login.headers['set-cookie']![0]).split(';')[0];

  const lanTicket = JSON.parse((await lanCall('/api/published/video-review/ticket', '{}', { Cookie: lanCookie })).text);
  assert.equal((await lanCall(lanTicket.frameUrl)).status, 200);
  // Local token cannot be used on LAN listener.
  assert.equal((await lanCall(ticket.frameUrl)).status, 404);
  // /gateway/published is blocked on LAN.
  assert.equal((await lanCall('/gateway/published', undefined, { Cookie: lanCookie })).status, 403);

  // Rotating passphrase revokes LAN asset tokens immediately.
  await f.gateway.setNetworkAccess(true, 'passphrase-two', 'https://sidecar.example');
  assert.equal((await lanCall(lanTicket.frameUrl)).status, 404);

  // HTTP-level in-flight replacement: v1 ticket still serves v1 during grace window while new ticket serves v2.
  await writeFile(
    join(bundle, 'index.html'),
    '<!doctype html><html><head><title>Video Review v2</title></head><body><p>v2</p></body></html>',
  );
  const replaceRes = await fetch(`${f.gateway.url}/gateway/published`, {
    method: 'POST',
    headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: bundle, slug: 'video-review', replace: true }),
  });
  assert.equal(replaceRes.status, 200);
  assert.match(await (await fetch(`${f.gateway.url}${ticket.frameUrl}`)).text(), /Video Review<\/title>/);
  const v2Ticket = await (await f.view('/api/published/video-review/ticket', {})).json();
  assert.match(await (await fetch(`${f.gateway.url}${v2Ticket.frameUrl}`)).text(), /Video Review v2<\/title>/);

  // Delete revokes everything immediately.
  assert.equal((await f.view('/api/published/video-review', undefined, 'DELETE')).status, 200);
  assert.equal((await fetch(`${f.gateway.url}${ticket.frameUrl}`)).status, 404);
  assert.equal((await fetch(`${f.gateway.url}${v2Ticket.frameUrl}`)).status, 404);
  assert.equal((await fetch(`${f.gateway.url}${baseAsset}clip.mp4`, { headers: { Range: 'bytes=0-1' } })).status, 404);
});

test('CLI publish, list, replace, delete survive gateway restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sidecar-pub-cli-'));
  const cli = await gatewayCli(t, root);

  const html = join(root, 'status.html');
  await writeFile(html, '<!doctype html><title>Status v1</title><p>v1</p>');

  const created = await cli.run('publish', '--file', html, '--slug', 'work-status');
  assert.equal(created.slug, 'work-status');
  assert.equal(created.title, 'Status v1');

  await writeFile(html, '<!doctype html><title>Status v2</title><p>v2</p>');
  const updated = await cli.run('publish', '--file', html, '--slug', 'work-status', '--replace');
  assert.equal(updated.replaced, true);
  assert.equal(updated.title, 'Status v2');

  await cli.run('gateway', 'stop');
  const listed = await cli.run('publish', 'list');
  assert.equal(listed.pages.length, 1);
  assert.equal(listed.pages[0].slug, 'work-status');
  assert.equal(listed.pages[0].title, 'Status v2');

  const deleted = await cli.run('publish', 'delete', 'work-status');
  assert.equal(deleted.ok, true);
  assert.equal((await cli.run('publish', 'list')).pages.length, 0);
});
