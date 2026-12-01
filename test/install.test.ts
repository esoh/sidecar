import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

function withInput(command: string, args: string[], cwd: string, input: string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(output) : reject(new Error(error)));
    child.stdin.end(input);
  });
}

test('installer preserves a working release on failure and safely publishes an update', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sidecar-install-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repository = join(directory, 'source repo'), tools = join(directory, 'tools');
  const install = join(directory, 'app data'), bin = join(directory, 'user bin');
  await mkdir(join(repository, 'scripts'), { recursive: true });
  await cp(join(root, 'src'), join(repository, 'src'), { recursive: true });
  await copyFile(join(root, 'scripts/run-hook.ts'), join(repository, 'scripts/run-hook.ts'));
  await mkdir(tools);
  await copyFile(join(root, 'scripts/sidecar'), join(repository, 'scripts/sidecar'));
  await chmod(join(repository, 'scripts/sidecar'), 0o755);
  await writeFile(join(repository, 'src/cli.ts'), `
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (process.argv.includes('--version')) console.log('Sidecar ' + version);
else { let input = ''; for await (const chunk of process.stdin) input += chunk; console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input })); }
`);
  // The installer test is offline; the separate clean-install smoke uses real pnpm.
  await writeFile(join(tools, 'pnpm'), `#!${process.execPath}\nconst fs = require('node:fs');
require('node:assert/strict').deepEqual(process.argv.slice(4), ['install', '--prod', '--frozen-lockfile']);
if (process.env.SIDECAR_TEST_FAIL_INSTALL) process.exit(17);
fs.symlinkSync(${JSON.stringify(join(root, 'node_modules'))}, process.argv[3] + '/node_modules', 'dir');
`);
  await chmod(join(tools, 'pnpm'), 0o755);
  const git = (...args: string[]) => exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Sidecar Test', '-c', 'user.email=sidecar@example.invalid', ...args], { cwd: repository });
  await git('init', '-b', 'main');
  const revision = async (version: string) => {
    await writeFile(join(repository, 'package.json'), JSON.stringify({ type: 'module', version }));
    await git('add', '.'); await git('commit', '-m', version);
    return (await git('rev-parse', 'HEAD')).stdout.trim();
  };
  const first = await revision('0.1.0');
  const env = { ...process.env, PATH: `${tools}:${process.env.PATH}`, SIDECAR_REPOSITORY: repository, SIDECAR_INSTALL_DIR: install, SIDECAR_BIN_DIR: bin };
  const run = (extra = {}) => exec('bash', [join(root, 'install.sh')], { env: { ...env, ...extra } });
  await run(); await run(); // Installing the same revision again is idempotent.
  const command = join(bin, 'sidecar');
  const before = await readlink(join(install, 'current'));
  assert.equal(before, join(install, 'releases', first));
  assert.match((await exec(command, ['--version'])).stdout, /Sidecar 0.1.0/);
  assert.deepEqual(JSON.parse(await withInput(command, ['reply', 'id with spaces', '--stdin'], directory, 'body\n$(not-a-command)')), {
    args: ['reply', 'id with spaces', '--stdin'], cwd: directory, input: 'body\n$(not-a-command)',
  });
  const stop = JSON.stringify({ session_id: '00000000-0000-4000-8000-000000000000', hook_event_name: 'Stop' });
  assert.equal(await withInput(command, ['hook', '--agent', 'codex'], directory, stop), '{}\n');
  const second = await revision('0.2.0');
  await assert.rejects(run({ SIDECAR_TEST_FAIL_INSTALL: '1' }));
  assert.equal(await readlink(join(install, 'current')), before);
  assert.match((await exec(command, ['--version'])).stdout, /Sidecar 0.1.0/);
  await chmod(bin, 0o555);
  try {
    await assert.rejects(run(), /EACCES|permission denied/i);
    assert.equal(await readlink(join(install, 'current')), before, 'publishing failure must retain the selected release');
  } finally { await chmod(bin, 0o755); }
  await run();
  assert.equal(await readlink(join(install, 'current')), join(install, 'releases', second));
  assert.match((await exec(command, ['--version'])).stdout, /Sidecar 0.2.0/);
  assert.match((await exec(join(before, 'scripts/sidecar'), ['--version'])).stdout, /Sidecar 0.1.0/);
  await rm(command); await writeFile(command, 'Unrelated command');
  await assert.rejects(run(), /Refusing to replace an unrelated command/);
  assert.equal(await readFile(command, 'utf8'), 'Unrelated command');
});

test('both native manifests load the canonical skill and share the application version', async () => {
  const app = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  for (const host of ['claude', 'codex']) {
    const manifest = JSON.parse(await readFile(join(root, '.agents', `.${host}-plugin/plugin.json`), 'utf8'));
    assert.equal(manifest.version, app.version);
    assert.equal(manifest.skills, './skills/');
    assert.match(await readFile(join(root, '.agents', manifest.skills, 'sidecar/SKILL.md'), 'utf8'), /sidecar --version/);
  }
  assert.ok(app.dependencies.tsx, 'production installations need the TypeScript loader');
});

test('marketplaces cache only self-contained integration assets, never runtime dependencies', async t => {
  const codex = JSON.parse(await readFile(join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  const claude = JSON.parse(await readFile(join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  const pluginRoot = await realpath(join(root, codex.plugins[0].source.path));
  assert.notEqual(pluginRoot, await realpath(root), 'a runtime checkout must not become the hook trust bundle');
  assert.equal(pluginRoot, await realpath(join(root, claude.plugins[0].source)));
  const cache = await mkdtemp(join(tmpdir(), 'sidecar-plugin-cache-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  await cp(pluginRoot, cache, { recursive: true });
  const entries = await readdir(cache, { recursive: true });
  assert.ok(!entries.some(path => path.split(/[\\/]/).some(part => ['node_modules', '.git', 'src', 'web'].includes(part))));
  for (const path of entries) assert.ok(!(await lstat(join(cache, path))).isSymbolicLink(), 'cached assets must not depend on source-checkout links');
  for (const host of ['codex', 'claude']) {
    const manifest = JSON.parse(await readFile(join(cache, `.${host}-plugin/plugin.json`), 'utf8'));
    assert.equal(await readFile(join(cache, manifest.skills, 'sidecar/SKILL.md'), 'utf8'), await readFile(join(root, '.agents/skills/sidecar/SKILL.md'), 'utf8'));
    const hooks = JSON.parse(await readFile(join(cache, manifest.hooks), 'utf8'));
    if (host === 'codex') {
      for (const groups of Object.values<any>(hooks.hooks)) for (const group of groups) for (const hook of group.hooks) {
        assert.equal(hook.command, 'sidecar hook --agent codex');
        assert.equal(hook.timeout, 2, 'fix packaging rather than extending the hook budget');
      }
    } else {
      const { register } = await import(pathToFileURL(join(cache, 'hooks', hooks.modules[0])).href);
      const events: string[] = [];
      register((name: string) => events.push(name));
      assert.ok(events.includes('tool.call'));
      assert.ok(events.includes('turn.complete'));
    }
  }
  // Copying a plugin must leave the separately installed app/loader available.
  await lstat(join(root, 'node_modules/tsx'));
  assert.match((await exec(join(root, 'scripts/sidecar'), ['--version'])).stdout, /Sidecar 0\.1\.0/);
});
