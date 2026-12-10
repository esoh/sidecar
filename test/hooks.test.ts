import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startServer } from '../src/server.ts';
import { forwardHook } from '../src/hook.ts';
import { ownerKey } from '../src/store.ts';

test('antigravity hooks normalise camelCase payloads, map events, and print nothing on stdout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sidecar-hooks-'));
  const owner = { agent: 'antigravity' as const, sessionId: randomUUID() }, key = ownerKey(owner), directory = join(root, key);
  const previous = process.env.SIDECAR_STATE_DIR;
  process.env.SIDECAR_STATE_DIR = root;
  const server = await startServer({ owner, directory, stateRoot: directory });
  t.after(async () => { process.env.SIDECAR_STATE_DIR = previous; if (previous === undefined) delete process.env.SIDECAR_STATE_DIR; await server.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(join(directory, 'runtime.json'), JSON.stringify({ url: server.url, instanceId: server.instanceId, ownerKey: key }));
  const activity = async () => {
    const cookie = (await fetch(server.url)).headers.get('set-cookie')!.split(';')[0]!;
    return (await (await fetch(server.url + '/api/state', { headers: { Cookie: cookie } })).json()).activity;
  };
  const send = (hookEventName: string) => forwardHook('antigravity', { conversationId: owner.sessionId, hookEventName, cwd: '/x' });
  for (const [event, expected] of [['PreInvocation', 'busy'], ['Stop', 'idle'], ['PreToolUse', 'busy'], ['PostToolUse', 'busy'], ['Stop', 'idle'], ['SessionStart', 'unknown'], ['PreToolUse', 'busy'], ['Mystery', 'busy']] as const) {
    await send(event);
    assert.equal(await activity(), expected, event);
  }
  const { runHook } = await import('../src/hook.ts');
  const { Readable } = await import('node:stream');
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!, writes: string[] = [], write = process.stdout.write;
  Object.defineProperty(process, 'stdin', { value: Readable.from([JSON.stringify({ conversationId: owner.sessionId, hookEventName: 'Mystery' })]), configurable: true });
  process.stdout.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try { await runHook('antigravity'); } finally { process.stdout.write = write; Object.defineProperty(process, 'stdin', stdin); }
  assert.deepEqual(writes, []); // {} would deny PreToolUse in agy
});

for (const agent of ['codex', 'claude'] as const) {
  test(`${agent} activity hooks are owner-scoped, transient, and never invent cancellation`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'sidecar-hooks-'));
    const owner = { agent, sessionId: randomUUID() }, key = ownerKey(owner), directory = join(root, key);
    const previous = process.env.SIDECAR_STATE_DIR;
    process.env.SIDECAR_STATE_DIR = root;
    let server = await startServer({ owner, directory, stateRoot: directory });
    t.after(async () => { process.env.SIDECAR_STATE_DIR = previous; if (previous === undefined) delete process.env.SIDECAR_STATE_DIR; await server.close(); await rm(root, { recursive: true, force: true }); });
    const runtime = () => writeFile(join(directory, 'runtime.json'), JSON.stringify({ url: server.url, instanceId: server.instanceId, ownerKey: key }));
    await runtime();
    const snapshot = async () => {
      const cookie = (await fetch(server.url)).headers.get('set-cookie')!.split(';')[0]!;
      return (await fetch(server.url + '/api/state', { headers: { Cookie: cookie } })).json();
    };
    assert.equal((await snapshot()).activity, 'unknown');
    await writeFile(join(directory, 'runtime.json'), JSON.stringify({ url: server.url, instanceId: randomUUID(), ownerKey: key }));
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PreToolUse' });
    assert.equal((await snapshot()).activity, 'unknown', 'a stale runtime cannot deliver to the replacement viewer');
    await runtime();
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'UserPromptSubmit', turn_id: 'current-turn' });
    assert.equal((await snapshot()).activity, 'busy', 'terminal work is busy without a Sidecar request');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'Stop', turn_id: 'old-turn' });
    assert.equal((await snapshot()).activity, 'busy', 'stale turn completion cannot mark a newer turn idle');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'Stop', agent_id: 'child', turn_id: 'current-turn' });
    assert.equal((await snapshot()).activity, 'busy', 'subagent activity cannot overwrite its owner');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PermissionRequest', turn_id: 'current-turn' });
    assert.equal((await snapshot()).activity, 'waiting');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PostToolUse', turn_id: 'current-turn' });
    assert.equal((await snapshot()).activity, 'busy');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'Stop', turn_id: 'current-turn' });
    assert.equal((await snapshot()).activity, 'idle');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'SessionEnd' });
    assert.equal((await snapshot()).activity, 'disconnected');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'SessionStart' });
    assert.equal((await snapshot()).activity, 'unknown');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PreCompact' });
    assert.equal((await snapshot()).activity, 'compacting');
    await forwardHook(agent, { session_id: randomUUID(), hook_event_name: 'PostCompact' });
    assert.equal((await snapshot()).activity, 'compacting');
    const token = await readFile(join(directory, 'agent-token'), 'utf8');
    const forged = await fetch(server.url + '/agent/lifecycle', { method: 'POST', headers: { 'X-Sidecar-Token': token }, body: JSON.stringify({ ownerKey: `${agent}-${randomUUID()}`, event: 'compaction-completed' }) });
    assert.equal(forged.status, 409);
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PostCompact' });
    assert.equal((await snapshot()).activity, 'unknown');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'CompactCancelled' });
    assert.equal((await snapshot()).activity, 'unknown');
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PreCompact' });
    if (agent === 'codex') {
      await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'Interrupt', turn_id: 'turn-test' });
      assert.equal((await snapshot()).activity, 'idle');
      assert.equal((await snapshot()).lastLifecycle.event, 'interrupted');
      await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PreCompact' });
    }
    await server.close(); server = await startServer({ owner, directory, stateRoot: directory }); await runtime();
    assert.equal((await snapshot()).activity, 'unknown');
    await server.close();
    await forwardHook(agent, { session_id: owner.sessionId, hook_event_name: 'PreCompact' });
    await forwardHook(agent, { session_id: randomUUID(), hook_event_name: 'PreCompact' });
  });
}

test('antigravity Stop forwards the marked reply from its transcript into the thread', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sidecar-hooks-'));
  const owner = { agent: 'antigravity' as const, sessionId: randomUUID() }, key = ownerKey(owner), directory = join(root, key);
  const previous = process.env.SIDECAR_STATE_DIR;
  process.env.SIDECAR_STATE_DIR = root;
  const server = await startServer({ owner, directory, stateRoot: directory });
  t.after(async () => { process.env.SIDECAR_STATE_DIR = previous; if (previous === undefined) delete process.env.SIDECAR_STATE_DIR; await server.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(join(directory, 'runtime.json'), JSON.stringify({ url: server.url, instanceId: server.instanceId, ownerKey: key }));
  const token = await readFile(join(directory, 'agent-token'), 'utf8');
  const agent = (path: string, body: unknown) => fetch(server.url + path, { method: 'POST', headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const file = join(root, 'a.md'); await writeFile(file, '# Doc');
  const doc = await (await agent('/agent/documents', { path: file })).json();
  const cookie = (await fetch(server.url)).headers.get('set-cookie')!.split(';')[0]!;
  const question = await (await fetch(server.url + '/api/questions', { method: 'POST', headers: { Cookie: cookie, Origin: server.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ documentId: doc.id, text: 'Hi?', clientMessageId: 'c1' }) })).json();
  const prepared = await (await agent(`/agent/requests/${question.id}/prepare`, {})).json();
  const transcriptPath = join(root, 'transcript.jsonl');
  const step = (step_index: number, source: string, type: string, content: string) => JSON.stringify({ step_index, source, type, content });
  await writeFile(transcriptPath, [step(0, 'USER_EXPLICIT', 'USER_INPUT', 'go'), step(1, 'MODEL', 'PLANNER_RESPONSE', 'plain chatter'), step(2, 'SYSTEM', 'SYSTEM_MESSAGE', 'wake'), step(3, 'MODEL', 'PLANNER_RESPONSE', prepared.stream.prefix + 'Hello back' + prepared.stream.suffix)].join('\n'));
  await forwardHook('antigravity', { conversationId: owner.sessionId, hookEventName: 'Stop', transcriptPath });
  const state = await (await fetch(server.url + '/api/state', { headers: { Cookie: cookie } })).json();
  assert.equal(state.requests[question.id].status, 'completed');
  assert.equal(state.requests[question.id].answer.text, 'Hello back');
});
