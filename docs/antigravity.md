# Antigravity (agy) support: how it works, known gaps, test plan

Antigravity is a third owner type (`antigravity-<conversation UUID>`). Verified against agy 1.5.28 on 2026-12-10.

## How it works
- **Identity:** `ANTIGRAVITY_CONVERSATION_ID` in agent shells, and `conversationId` in every hook payload (same value). `/new` or `/resume` inside one agy process switches it, so it is a different owner and the agent must run `open` again.
- **Activity:** `hooks/antigravity.example.json` is merged by the user into `~/.gemini/config/hooks.json` (or a workspace `.agents/hooks.json`). `PreInvocation`, `PreToolUse`, `PostToolUse` are busy; `Stop` is idle; `SessionStart` is unknown. The hook prints nothing on stdout, because a `{}` reply to `PreToolUse` is treated as a deny.
- **Delivery:** the agent runs `sidecar watch --owner KEY` as a background task. For Antigravity the watcher exits after each delivered request, because only a background task exiting wakes an idle agy; output lines alone do not. The agent restarts it.
- **Replies:** agy has no streaming hook. On `Stop`, `src/hook.ts` reads the transcript (`transcriptPath`) and forwards `PLANNER_RESPONSE` steps that contain `[[sidecar` markers, after the last non-model step, to `/agent/stream-events`.

## Known gaps (not yet tested or fixed)
1. **Legacy watch format.** The server only uses the compact protocol (small notification, content fetched with `sidecar request`) for Codex, or for Claude once it sends its protocol signal. agy always gets the full request printed on one line. A very large question or document may exceed what agy's background task log handles. Idea: make antigravity compact-capable and have the skill tell the agent to fetch with `sidecar request ID --stream`.
2. **Transcript size.** The `Stop` hook reads and parses the whole transcript within the hook timeout (5s in the example). A multi-megabyte transcript could time out and lose the reply; the request then stays "claimed". Idea: read only the tail.
3. **Marker matching.** Any model message containing `[[sidecar` after the last non-model step is forwarded. A message that merely quotes markers is harmless unless it matches an active request, but it is untested.
4. **Watcher restart depends on the agent.** If the agent forgets to restart `sidecar watch`, delivery stops. Claude has native delivery and Codex has `codex queue`.
5. **Untested with agy:** stop/interrupt, reset, recovery requests, several queued requests, mid-turn follow-ups, compaction, and the browser UI.
6. **No disconnect or permission signal** in agy hooks (no `SessionEnd`, `UserPromptSubmit` or permission events), so Sidecar cannot show "agent left" or "waiting on approval". No thread names either (no native title source).
7. **Hook timeouts.** Hooks timed out at 2s in the first interactive run; the example now uses 5s. The cause was never found.
8. **Mixed releases.** An owner server on an older release rejects the shared ID registry once it holds an Antigravity entry ("registry is missing or invalid"). Restart owner servers and the gateway after updating.

## Test plan once Antigravity is activated
- Use disposable agy sessions in an isolated `SIDECAR_STATE_DIR` and `SIDECAR_CONFIG` (own gateway ports), not the live state.
- Send a 100 KB question and a large document; check wake-up, claim and reply.
- Build a conversation with a multi-megabyte transcript; time the `Stop` hook and confirm the reply still lands.
- Send two or three questions while the agent is mid-turn; check ordering and that the watcher restarts.
- Exercise stop, reset and recovery requests; compare with the Claude behaviour.
- agy probe tips: the picker `/model` writes `"model"` globally into `~/.gemini/antigravity-cli/settings.json`; interactive `--model` flags are ignored; accepting the folder-trust prompt adds the directory to global `trustedWorkspaces`.
