# Collapsible nested lists

Date: 2026-11-30. Design approved by Sean; implementation follows the linked plan.

## Intent and scope

Make long nested lists easier to read, with the same folding behavior as headings. Sean chose folding in the rendered main document and editor preview only. The Markdown source stays fully visible and editable, and the split panes must remain synchronized.

## Interaction

Approved defaults and details:

- Add **Collapsible lists** under **Settings → Reading**, off by default. It is a browser preference, like the other reading controls.
- When enabled, a list item with nested list items gets a small chevron with a generous click target. Its parent text stays visible when collapsed; nested descendants disappear. Peer items remain visible. Bullet, numbered and task-list items retain their existing appearance and numbering.
- Mirror heading controls: show the chevron on hover or keyboard focus while expanded, and always while collapsed. Support keyboard activation and preserve text selection and links.
- Remember folds per document in this browser, shared by reading and editing views. Turning the setting off shows everything; turning it back on restores remembered folds. Unchanged parent items retain their folds when text above them changes; an identity that no longer matches falls back to expanded.
- Navigating to a hidden annotation expands every necessary ancestor before measuring and scrolling. That expansion becomes the remembered state, just like headings.
- Folding does not edit or save the Markdown file. Existing heading folds remain independent. Conversation messages, file-window previews and HTML pages are outside this change.

## Approach

The recommended approach is to reuse the existing renderer and native `details`/`summary` folding. Plannotator already supplies list nesting levels and ordered indices. Sidecar can group nested list items without replacing the parser or changing how individual items render.

The existing reveal helpers open ancestor `details`, and split-pane scroll sync already skips their hidden content. Preserve the source-line wrappers used by selections and sync; extend those helpers only if targeted regressions demonstrate a gap.

Folding source lines as well would change editing behavior and was explicitly declined. A separate custom hide/show system would duplicate existing keyboard, navigation and scroll-sync behavior without improving the requested interaction.

Use stable item identities based on parent context, item text and duplicate occurrence rather than line numbers alone. No server, protocol, saved-document schema or dependency changes are needed.

## Verification

- Setting default, persistence, disabling/re-enabling and shared reader/preview state.
- Nested and mixed lists, repeated parent labels, multiple nesting levels, numbering, parent continuation text and adjacent content.
- Keyboard/touch-sized controls, selecting text and following links without accidental folding.
- Annotation navigation through collapsed heading and list ancestors, with folds remembered afterward.
- Scroll both source and preview around collapsed regions; fold/unfold, edit above them, resize and change text size. Verify passage alignment and unchanged source/undo behavior, including phone Source/Preview switching.
- Run focused regressions during implementation, then typecheck and full affected suites before release.

## As built (local verification, 2026-11-30)

The Reading preference and native details controls are implemented in the task worktree. List identities use full heading ancestry and share duplicate counters across list runs under the same heading; source-line wrappers and ordered numbering are preserved. The existing reveal and scroll-sync helpers required no changes in focused tests. Changing the preference rebuilds annotation paint in both reader and preview. Fold entries use the existing per-document browser key and are cleared by existing document-close cleanup. If the upstream parser merges parent continuation prose into a nested item, that parent is kept expanded; safe peers and descendants still fold.

Verification: `pnpm typecheck`, all 431 unit/script tests (`pnpm test`), all 335 Chromium browser tests (`pnpm exec playwright test`), 13 focused WebKit feature cases, and `git diff --check` passed. Checks cover settings, saved folds, mixed lists, duplicate labels, edits, annotation reveal/repaint, keyboard/selection, phone layouts and both scroll directions. The independent review found two content-ownership/identity cases; both were reproduced and fixed with regressions. Browser probes were corrected to respect native disclosure visibility and CodeMirror virtualization rather than treating stale layout boxes as visible content or assigning missing measurements to scrolling. No installed service or live document was changed. A physical phone was not tested; ambiguous parent continuation prose deliberately remains unfolded.

## Approved follow-up: scrolling alignment guides

Sean also requested a very subtle alignment line visible only during scrolling, and authorized releasing both changes together. Each split pane reuses its alignment marker for a one-pixel guide at approximately 11% effective opacity. It follows the configured alignment point, resizes with the pane, ignores pointer input, and fades away after scrolling stops (500ms idle delay, 200ms fade). Reduced-motion preferences disable the fade transition. The existing small resting triangle is unchanged.

The guide passed focused Chromium and WebKit checks for positioning, faint visibility and disappearance, including a resize and an Align at change. Screenshots from a disposable fixture were inspected both while scrolling and idle. Combined release verification passed: 431 unit/script tests, all 335 Chromium browser tests, typecheck and diff checks; the two focused WebKit guide cases also passed.
