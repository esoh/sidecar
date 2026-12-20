import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setupGateway } from './gateway-support.ts';

const settings = (vimMode = true) => ({ editorThemes: { themes: [{ name: 'Mine', colors: { bg: '#112233' } }], colors: { cursor: '#AABBCC' }, active: 'Mine' }, vimMode, vimMappings: 'imap jj <Esc>' });

test('machine viewer settings are seeded once, then shared through every route', async t => {
  const f = await setupGateway(t), file = join(f.root, 'viewer-settings.json');
  const put = (path: string, body: unknown) => f.view(path, body, 'PUT');
  assert.deepEqual(await (await f.view('/api/viewer-settings')).json(), { settings: null });
  assert.equal((await put('/api/viewer-settings', { settings: settings() })).status, 409);
  await assert.rejects(stat(file));
  assert.equal((await put('/api/viewer-settings', { settings: settings(), create: true })).status, 200);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const before = await readFile(file, 'utf8');
  assert.equal((await put('/api/viewer-settings', { settings: settings(false), create: true })).status, 409);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal((await put('/api/viewer-settings', { settings: settings(false) })).status, 200);
  assert.equal((await (await f.view('/api/viewer-settings')).json()).settings.vimMode, false);
  assert.equal((await (await f.view(`/a/${f.owners[0].alias}/api/viewer-settings`)).json()).settings.vimMode, false);
  for (const bad of [{}, { settings: { ...settings(), vimMode: 'yes' } }, { settings: { ...settings(), vimMappings: 'x'.repeat(16385) } },
    { settings: { ...settings(), editorThemes: { ...settings().editorThemes, colors: { bg: 'red' } } } },
    { settings: { ...settings(), editorThemes: { ...settings().editorThemes, themes: [{ name: 'n'.repeat(61), colors: {} }] } } }]) {
    assert.equal((await put('/api/viewer-settings', bad)).status, 400);
  }
  assert.equal(await (await fetch(f.gateway.url + '/api/viewer-settings')).status, 403);
});
