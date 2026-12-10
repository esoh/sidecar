import { buffer } from 'node:stream/consumers';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { agentCall, ownerDirectory, readRuntime } from './agent.ts';
import { isObject, isOwner, ownerKey } from './store.ts';

// Antigravity has no UserPromptSubmit/SessionEnd/permission events; every Stop is idle because background watchers keep fullyIdle false.
const antigravityEvents: Record<string, string> = { SessionStart: 'SessionStart', PreInvocation: 'PreToolUse', PreToolUse: 'PreToolUse', PostToolUse: 'PostToolUse', Stop: 'Stop' };

// agy has no streaming hook, so on Stop forward its marked reply blocks from the transcript. Duplicates are harmless: finished streams no longer match.
async function forwardAntigravityReplies(key: string, payload: Record<string, unknown>) {
  if (payload.hookEventName !== 'Stop' || typeof payload.transcriptPath !== 'string') return;
  const steps: any[] = (await readFile(payload.transcriptPath, 'utf8').catch(() => '')).split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const boundary = steps.map(step => step.source !== 'MODEL').lastIndexOf(true);
  for (const step of steps.slice(boundary + 1)) {
    if (step.type !== 'PLANNER_RESPONSE' || typeof step.content !== 'string' || !step.content.includes('[[sidecar')) continue;
    await agentCall(key, '/agent/stream-events', { ownerKey: key, messageId: `agy:${payload.conversationId}:${step.step_index}`, turnId: `agy:${payload.conversationId}:${step.step_index}`, index: 0, delta: step.content, final: true }).catch(() => {});
  }
}

export async function forwardHook(agent: string | undefined, payload: unknown): Promise<void> {
  if (!isObject(payload)) throw new Error('Expected native hook JSON');
  const native = payload;
  if (agent === 'antigravity') payload = { session_id: payload.conversationId, hook_event_name: antigravityEvents[String(payload.hookEventName)] };
  if (!isObject(payload)) return;
  const owner = { agent, sessionId: payload.session_id };
  if (!isOwner(owner)) throw new Error('Expected hook agent and native session UUID');
  if (payload.agent_id) return; // Subagent hooks must not overwrite the original agent's activity.
  if (agent === 'antigravity') await forwardAntigravityReplies(ownerKey(owner), native);
  if (agent === 'claude' && payload.hook_event_name === 'MessageDisplay') {
    await agentCall(ownerKey(owner), '/agent/stream-events', { ownerKey: ownerKey(owner), messageId: payload.message_id, turnId: payload.turn_id, index: payload.index, delta: payload.delta, final: payload.final }).catch(() => {});
    return;
  }
  const events = new Map([
    ['UserPromptSubmit', 'agent-busy'], ['PreToolUse', 'agent-busy'], ['PostToolUse', 'agent-busy'], ['PostToolUseFailure', 'agent-busy'],
    ['Stop', 'agent-idle'], ['PermissionRequest', 'agent-waiting'], ['SessionEnd', 'agent-disconnected'], ['SessionStart', 'agent-unknown'],
    ['PreCompact', 'compaction-started'], ['PostCompact', 'compaction-completed'],
  ]);
  if (agent === 'codex') events.set('Interrupt', 'interrupted');
  else events.set('StopFailure', 'agent-idle');
  const notification = agent === 'claude' && payload.hook_event_name === 'Notification' ? payload.notification_type : undefined;
  const event = ['idle_prompt', 'agent_completed'].includes(String(notification)) ? 'agent-idle'
    : ['permission_prompt', 'agent_needs_input'].includes(String(notification)) ? 'agent-waiting'
    : typeof payload.hook_event_name === 'string' ? events.get(payload.hook_event_name) : undefined;
  if (!event) return;
  const key = ownerKey(owner);
  const directory = ownerDirectory(key);
  const runtime = await readRuntime(key, directory).catch(() => undefined);
  if (!runtime?.instanceId) return;
  const token = await readFile(join(directory, 'agent-token'), 'utf8').catch(() => '');
  if (!token.trim()) return;
  // The viewer checks the instance on this POST, so startup needs no status preflight.
  await new Promise<void>((resolve, reject) => {
    const req = request(runtime.url + '/agent/lifecycle', {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'X-Sidecar-Token': token.trim(), 'X-Sidecar-Instance': runtime.instanceId, 'Content-Type': 'application/json' },
    }, response => {
      response.once('error', reject);
      response.once('end', () => response.statusCode === 200 ? resolve() : reject(new Error(`Sidecar HTTP ${response.statusCode}`)));
      response.resume();
    });
    req.once('error', reject);
    req.end(JSON.stringify({ ownerKey: key, event, ...(typeof payload.turn_id === 'string' ? { turnId: payload.turn_id } : {}) }));
  }).catch(error => {
    if (error?.code !== 'ECONNREFUSED') process.stderr.write(`Sidecar lifecycle delivery unavailable: ${error instanceof Error ? error.message : 'connection closed'}\n`);
  });
}

export async function runHook(agent: string | undefined) {
  const payload = JSON.parse((await buffer(process.stdin)).toString('utf8'));
  await forwardHook(agent, payload);
  if (agent === 'codex' && payload.hook_event_name === 'Stop') process.stdout.write('{}\n'); // Antigravity must print nothing: a {} reply to PreToolUse is treated as a deny.
}
