# Collapsible Lists Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fold nested list items in the main reader and editor preview without folding or changing source text, while preserving annotations and scroll sync.

**Architecture:** Group existing Plannotator list blocks by nesting level and render parents with children as native details/summary. Retain individual source-line wrappers, ordered indices and the existing renderer. Reuse heading fold storage and reveal/scroll-sync helpers; enable only through a Reading preference.

**Tech Stack:** React, TypeScript, existing Plannotator parser/renderer, native details, Playwright, Node test runner.

**Spec:** ../specs/2026-11-30-collapsible-lists-design.md (approved by Sean).

## Global Constraints

- Collapsible lists is off by default, under Settings → Reading.
- Main document and editor preview only; source remains fully editable and visible.
- Parent text and peers stay visible; nested descendants fold. Numbering and task styling stay intact.
- Remember per-document folds, including link-driven expansion. Disabling the feature shows all content without deleting folds.
- No server/protocol/schema/dependency changes. No installed services or real document changes during development.

## Review Focus

- Repeated parent labels under different headings/parents must not share folds; unrelated inserted source lines must not move a fold to another item (Task 1).
- Mixed list types, skipped indentation levels and continuation text must not swallow peers or reorder numbering (Tasks 1–2).
- A selected or linked parent must not accidentally collapse; keyboard users and phone users need usable controls (Task 2).
- Hidden source ranges must remain discoverable and expand all ancestors before scrolling, without stale annotation ranges after a setting change (Task 2).
- Fold toggles and edits must not desynchronize the source/preview, especially after resize, text sizing or switching mobile panes (Task 2).

## Task 1: Build list hierarchy and stable fold identities

**Files:** Create `web/list-folds.ts`, `test/list-folds.test.ts`.

**Interfaces:** `ListItemGroup = { block: Block; orderedIndex: number | null; key: string; children: ListItemGroup[] }`; `groupListItems(blocks: Block[], context: string): ListItemGroup[]`. The caller supplies a stable containing-heading/list context. Derive identities from ancestor labels and duplicate occurrences, not source line or parser IDs. Preserve `computeListIndices` results from the original flat run.

- [x] Add tests for nested/mixed/numbered/task lists, level jumps, peers, duplicate labels in separate contexts, and stable keys after inserting unrelated text above. Renamed parents get new keys.
- [x] Run `node --import tsx --test test/list-folds.test.ts`; confirm the missing helper fails.
- [x] Implement hierarchy with an ancestor stack and stable context keys. Keep the renderer's block objects unmodified.
- [x] Repeat the focused unit test and typecheck; all cases pass.

## Task 2: Wire reading preference, rendering, navigation and synchronization

**Files:** Modify `web/TextSettings.tsx`, `web/MarkdownDocument.tsx`, `web/app.tsx`, `web/MarkdownEditMode.tsx`, `web/EditPreview.tsx`, `web/app.css`, `test/browser.spec.ts`, `README.md`. Modify `web/reveal-target.ts` or `web/scroll-sync.ts` only if integration tests demonstrate a necessary adjustment.

**Interfaces:** Add `canCollapseLists: boolean` and `setCanCollapseLists(value: boolean)` to the settings context, persisted as `sidecar-collapse-lists`. Add optional `canCollapseLists` to MarkdownDocument (default false) and pass it through the two main-document rendering paths. List fold keys are namespaced within existing `sidecar-folds:${documentId}` so document cleanup already removes them.

- [x] Add browser regressions before rendering changes. Use existing fixture, openSettings, openSplit and source/preview alignment helpers.
- [x] Confirm the new setting test fails; add the Reading checkbox and pass the preference to the reader and edit preview only.
- [x] Render nested groups using details/summary and existing renderBlock. Keep hidden children mounted and each source-line wrapper attached to its own block, not the whole group. Preserve fold state across re-renders and reader/editor switches. Use stable containing heading ancestry plus list-label occurrence for keys.
- [x] Reuse heading chevron styling/animation with a list-specific indentation offset and at least the existing 32px gutter hit area. Keep links/selection usable, keyboard focus visible and leaf items free of toggles. Programmatic navigation must expand immediately before measurement.
- [x] Run browser tests named `Collapsible lists` covering: default off; setting persistence/off-on; fold persistence after reload, edit above, rename and mode switch; mixed lists/peers; repeated parents; storage unavailable; text selection and link activation; keyboard and phone controls; non-main Markdown unchanged; navigating an annotation inside both folded heading and nested list; source bytes unchanged.
- [x] Add `List fold sync` tests for scrolling both directions across hidden lists; fold/unfold at the alignment line; edit above with undo; resize and change text size; phone Source/Preview switching. Keep existing heading/sync tests green. Fix the responsible shared helper only if these tests expose a gap.
- [x] Document the Reading setting and rendered-only behavior; annotate the approved spec with the implementation and verified limits.
- [x] Run focused list/helper/navigation/sync tests, then `pnpm typecheck`, full `pnpm test`, full `pnpm exec playwright test`, and `git diff --check`. Run the focused UI cases in WebKit when the installed runtime supports it.
- [x] Review the final diff and provide a local preview/screenshot from disposable fixtures. Keep code ready for review; release/installation is a separate user decision.

**Completed locally, 2026-11-30:** 431 unit/script tests, 335 full Chromium browser tests, 13 focused WebKit cases, typecheck and diff checks passed. One independent review completed; both reproduced findings are fixed. Preview screenshots were shared. Local verification preceded Sean's authorization to merge and install the combined change.

**Release follow-up authorized by Sean:** include subtle scroll-only alignment guides with the list setting, submit one PR, merge to main and install. The guide uses the existing marker lifecycle; no new setting or synchronization algorithm. Verify the combined tree before submission, then refresh the shared gateway so its browser assets use the installed release.
