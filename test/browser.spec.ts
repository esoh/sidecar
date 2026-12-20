import { QUIET_MS } from '../web/scroll-sync.ts';
import { test, expect, type Page } from '@playwright/test';
import { readFile, writeFile, rename, unlink, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createState, registerDocument, ownerKey } from '../src/store.ts';
import { fixture } from './support.ts';
let f: Awaited<ReturnType<typeof fixture>>;
let cleanup: (() => Promise<void>)[];
let pageErrors: string[];
test.beforeEach(async ({ page, context }, info) => {
  cleanup = []; pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && message.text().includes('Content Security Policy')) pageErrors.push(message.text()); });
  f = await fixture({ after: fn => { cleanup.push(fn); } });
  // Most UI tests exercise delivered chat. Transport tests control the handoff explicitly.
  if (!info.tags.includes('@manual-delivery')) {
    await context.route('**/api/questions', async route => {
      const response = await route.fetch();
      if (response.ok()) await f.agent(`/agent/requests/${(await response.json()).id}/accepted`, {});
      await route.fulfill({ response });
    });
    const view = f.view;
    f.view = async (...args) => {
      const response = await view(...args);
      if (args[0] === '/api/questions' && args[1] && response.ok) await f.agent(`/agent/requests/${(await response.clone().json()).id}/accepted`, {});
      return response;
    };
  }
});
test.afterEach(async () => { try { expect(pageErrors).toEqual([]); } finally { for (const fn of cleanup) await fn(); } });
// Settings now lives in the app-bar menu; a category opens its page (the dialog remembers the last one).
async function openSettings(page: Page, category?: 'Reading' | 'Editor' | 'Files' | 'Access' | 'About') {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(dialog).toBeVisible();
  if (category) await dialog.getByRole('button', { name: category, exact: true }).click();
}
async function pressSidecarShortcut(page: Page, key: 'c' | 'e' | 'h' | 'n' | 'p' | 'r' | 's') {
  await page.keyboard.press('ControlOrMeta+Backslash');
  await page.keyboard.press(key);
}
async function formatViaMenu(page: Page) {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Format/ }).click();
}
async function state() { return (await f.view('/api/state')).json(); }
async function lastRequest() { return Object.values<any>((await state()).requests).at(-1)!; }
async function answer(text: string) {
  const request = await lastRequest();
  await f.agent(`/agent/requests/${request.id}/claim`, {});
  await f.agent('/agent/replies', { requestId: request.id, documentId: request.documentId, threadId: request.threadId, text });
}

test('settings configures and clears the public tunnel URL without exposing it to remote control', async ({ page }) => {
  const previous = process.env.SIDECAR_CONFIG;
  process.env.SIDECAR_CONFIG = join(f.directory, 'test-config.json');
  cleanup.push(async () => { if (previous === undefined) delete process.env.SIDECAR_CONFIG; else process.env.SIDECAR_CONFIG = previous; });
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Access');
  await page.getByRole('checkbox', { name: 'Allow access on local network' }).click();
  await expect(page.getByRole('checkbox', { name: 'Allow access on local network' })).toBeChecked();
  const field = page.getByLabel('Public HTTPS URL', { exact: true });
  await expect(page.getByLabel('ngrok command')).toHaveValue(/^ngrok http http:\/\/127\.0\.0\.1:\d+ --inspect=false$/);
  await field.fill('http://insecure.example');
  await page.getByRole('button', { name: 'Save URL', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('HTTPS');
  await field.fill('https://sidecar.example/');
  await page.getByRole('button', { name: 'Save URL', exact: true }).click();
  await expect(field).toHaveValue('https://sidecar.example');
  await expect(page.getByRole('link', { name: /^https:\/\/sidecar\.example/ })).toHaveAttribute('href', `https://sidecar.example/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await openSettings(page, 'Access');
  await expect(field).toHaveValue('https://sidecar.example');
  await field.fill(''); await page.getByRole('button', { name: 'Save URL', exact: true }).click();
  await expect(page.getByRole('link', { name: /^https:\/\/sidecar\.example/ })).toHaveCount(0);
});

test('phone access enables from settings and sends conversations over plain LAN HTTP', { tag: '@manual-delivery' }, async ({ page, browser }) => {
  test.setTimeout(30000);
  const doc = await f.register('phone.md', '# Phone review\n\nHello from the same document.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Access');
  const setting = page.getByRole('checkbox', { name: 'Allow access on local network' });
  await expect(setting).not.toBeChecked(); await setting.click();
  await expect(setting).toBeChecked();
  const link = page.getByRole('link', { name: /^http:\/\// }).first();
  await expect(link).toBeVisible();
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  cleanup.unshift(() => phoneContext.close());
  const phone = await phoneContext.newPage();
  phone.on('pageerror', error => pageErrors.push(error.message));
  await phone.goto((await link.getAttribute('href'))!);
  await phone.getByLabel('Passphrase', { exact: true }).fill('wrong phrase');
  await phone.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(phone.getByRole('alert')).toContainText('Incorrect passphrase');
  await phone.getByLabel('Passphrase', { exact: true }).fill(await page.getByLabel('Network passphrase', { exact: true }).inputValue());
  await phone.getByRole('button', { name: 'Unlock', exact: true }).click();
  expect(await phone.evaluate(() => window.isSecureContext)).toBe(false);
  expect(await phone.evaluate(() => typeof crypto.randomUUID)).toBe('undefined');
  await phone.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect(phone.getByLabel('Message', { exact: true })).toBeVisible();
  const input = phone.getByLabel('Message', { exact: true });
  await input.fill('Can you read this from my phone?'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('Yes, **same document and agent**.');
  await expect(phone.locator('.sidebar').getByText('same document and agent', { exact: true })).toBeVisible();
  await phone.getByRole('button', { name: 'Threads', exact: true }).click();
  await phone.getByRole('button', { name: 'New conversation', exact: true }).click();
  await input.fill('Second thread from the phone'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('Second thread works too.');
  await expect(phone.getByText('Second thread works too.', { exact: true })).toBeVisible();
  await phone.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await phone.getByRole('button', { name: 'Copy file', exact: true }).click();
  await expect(phone.getByRole('button', { name: 'Copied!', exact: true })).toBeVisible();
  await openSettings(phone, 'Access');
  await expect(phone.getByRole('checkbox', { name: 'Allow access on local network' })).toBeDisabled();
  await page.getByLabel('Network passphrase', { exact: true }).fill('my new home phrase');
  await page.getByRole('button', { name: 'Save passphrase', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save passphrase', exact: true })).toBeDisabled();
  await phone.reload();
  await expect(phone.getByLabel('Passphrase', { exact: true })).toBeVisible();
  await phone.getByLabel('Passphrase', { exact: true }).fill('my new home phrase');
  await phone.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(phone.getByRole('button', { name: 'Show conversations', exact: true })).toBeVisible();
  await setting.click();
  await expect(setting).not.toBeChecked();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
});

async function proposalReply(page: Page, markdown = '# Retry policy\n\nThe client retries **failed requests** three times.\n') {
  const doc = await f.register('proposal.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Propose an edit'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"The client retries **failed requests** three times.","label":"Retry policy","proposal":{"before":"The client retries **failed requests** three times.","after":"The client retries **temporary failures** up to three times."}}]}]]\nReview [the retry policy](#selection-1).');
  await expect(page.locator('.sidebar .proposal-card')).toBeVisible();
  return doc;
}

test('passage navigation opens nested existing details, including the saved original', async ({ page }) => {
  const markdown = '# Review\n\n<details><summary>Outer details</summary><details><summary>Inner details</summary><p>Hidden target text.</p></details></details>\n';
  const doc = await f.register('nested-details.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Where is the target?'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Hidden target text."}]}]]\nRead [the hidden passage](#selection-1).');
  const mark = page.locator('#document mark').filter({ hasText: 'Hidden target text.' });
  await expect(mark).toHaveCount(1); await expect(mark).toBeHidden();
  await page.locator('.sidebar').getByRole('link', { name: 'the hidden passage', exact: true }).click();
  await expect(mark).toBeVisible();
  await expect(page.locator('#document details:not(.document-section)[open]')).toHaveCount(2);
  await page.locator('#document summary').filter({ hasText: /^Outer details$/ }).click();
  await expect(mark).toBeHidden();
  await page.getByRole('button', { name: 'Show passage: Hidden target text.', exact: true }).click();
  await expect(mark).toBeVisible();
  await writeFile(doc.path, markdown.replace('Hidden target text.', 'Changed target text.'));
  await expect(page.getByText('Passage changed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'View original document', exact: true }).click();
  await expect(page.locator('.original-document mark').filter({ hasText: 'Hidden target text.' })).toBeVisible();
});

test('main document headings fold their section and retain nested folds without changing other Markdown views', async ({ page }) => {
  const doc = await f.register('fold-headings.md', 'Introduction stays visible.\n\n## Outer\n\nOuter body.\n\n### Inner\n\nInner body.\n\n## Next\n\nNext body.\n\n# Last\n\nLast body.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  const toggle = (name: string) => article.locator('summary').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await expect(article.getByRole('heading', { name: 'Last', exact: true })).toHaveCSS('margin-top', '24px');
  await toggle('Inner').click(); await expect(article.getByText('Inner body.', { exact: true })).toBeHidden();
  await toggle('Outer').click(); await expect(article.getByText('Outer body.', { exact: true })).toBeHidden();
  await expect(article.getByRole('heading', { name: 'Inner', exact: true })).toBeHidden();
  for (const text of ['Introduction stays visible.', 'Next body.', 'Last body.']) await expect(article.getByText(text, { exact: true })).toBeVisible();
  await toggle('Outer').press('Enter'); await expect(article.getByText('Outer body.', { exact: true })).toBeVisible();
  await expect(article.getByText('Inner body.', { exact: true })).toBeHidden();
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Explain'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('## Reply heading\n\nReply text.');
  await expect(page.locator('.sidebar').getByRole('heading', { name: 'Reply heading' })).toBeVisible();
  await expect(page.locator('.sidebar details.document-section')).toHaveCount(0);
});

test('heading folds persist per document through reloads and body edits while new headings start open', async ({ page }) => {
  const markdown = '## Outer\n\nOuter body.\n\n### Inner\n\nInner body.\n\n## Other\n\nOther body.\n';
  const doc = await f.register('saved-folds.md', markdown);
  const other = await f.register('separate-folds.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  const toggle = (name: string) => article.locator('summary').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await toggle('Inner').click(); await expect(article.getByText('Inner body.', { exact: true })).toBeHidden();
  await toggle('Outer').click(); await expect(article.getByText('Outer body.', { exact: true })).toBeHidden();
  await page.reload();
  await expect(article.getByRole('heading', { name: 'Outer', exact: true })).toBeVisible();
  await expect(article.getByText('Outer body.', { exact: true })).toBeHidden();
  await toggle('Outer').click();
  await expect(article.getByText('Outer body.', { exact: true })).toBeVisible();
  await expect(article.getByText('Inner body.', { exact: true })).toBeHidden();
  await writeFile(doc.path, '## Added\n\nNew body.\n\n' + markdown.replace('Inner body.', 'Revised inner body.'));
  await expect(article.getByText('New body.', { exact: true })).toBeVisible();
  await expect(article.getByText('Revised inner body.', { exact: true })).toBeHidden();
  await expect(article.getByText('Outer body.', { exact: true })).toBeVisible();
  await page.goto(`${f.url}/?document=${other.id}`);
  await expect(article.getByText('Inner body.', { exact: true })).toBeVisible();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(article.getByText('Revised inner body.', { exact: true })).toBeHidden();
  await expect(article.getByText('Outer body.', { exact: true })).toBeVisible();
});

test('headings without URL slugs retain independent folds after body edits and reset when renamed', async ({ page }) => {
  const markdown = '## 😀\n\nFirst emoji body.\n\n## 😀\n\nSecond emoji body.\n';
  const doc = await f.register('emoji-folds.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  await article.locator('summary').first().click();
  await expect(article.getByText('First emoji body.', { exact: true })).toBeHidden();
  await expect(article.getByText('Second emoji body.', { exact: true })).toBeVisible();
  await writeFile(doc.path, 'Added introduction.\n\n' + markdown);
  await expect(article.getByText('Added introduction.', { exact: true })).toBeVisible();
  await expect(article.getByText('First emoji body.', { exact: true })).toBeHidden();
  await expect(article.getByText('Second emoji body.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(article.getByText('First emoji body.', { exact: true })).toBeHidden();
  await writeFile(doc.path, 'Added introduction.\n\n' + markdown.replace('## 😀', '## 🎉'));
  await expect(article.getByRole('heading', { name: '🎉', exact: true })).toBeVisible();
  await expect(article.getByText('First emoji body.', { exact: true })).toBeVisible();
});

test('folding still works when browser storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key) { if (key.startsWith('sidecar-folds:')) throw new Error('Storage unavailable'); return get.call(this, key); };
    Storage.prototype.setItem = function (key, value) { if (key.startsWith('sidecar-folds:')) throw new Error('Storage unavailable'); return set.call(this, key, value); };
  });
  const doc = await f.register('unavailable-fold-storage.md', '## Fold\n\nFold body.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const toggle = page.locator('#document summary');
  await toggle.click(); await expect(page.getByText('Fold body.', { exact: true })).toBeHidden();
  await toggle.press('Enter'); await expect(page.getByText('Fold body.', { exact: true })).toBeVisible();
});

test('trailing dividers and a blank spacer stay between sibling sections when nested headings fold', async ({ page }) => {
  const markdown = '# Review\n\n## Author Summary\n\n#### Dial-outcome inference\n\nSection content.\n\n---\n\nOrdinary paragraph after an internal divider.\n\nFollowing is the proposal:\n\n---\n\n<div><br><br><br></div>\n\n---\n\n## AI-generated summary\n\nGenerated content.\n';
  const doc = await f.register('divider-boundary.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  const toggle = (name: string) => article.locator('summary').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const rules = article.locator('hr'), spacer = article.locator('div:has(> br)');
  await expect(rules).toHaveCount(3); await expect(spacer).toBeVisible();
  const renderedText = await article.textContent();
  await toggle('Dial-outcome inference').click();
  await expect(rules.nth(0)).toBeHidden();
  for (const rule of [rules.nth(1), rules.nth(2)]) await expect(rule).toBeVisible();
  await expect(spacer).toBeVisible();
  await expect(article.getByText('Following is the proposal:', { exact: true })).toBeHidden();
  await toggle('Author Summary').click();
  for (const rule of [rules.nth(1), rules.nth(2)]) await expect(rule).toBeVisible();
  await expect(spacer).toBeVisible();
  await expect(article.getByRole('heading', { name: 'AI-generated summary' })).toBeVisible();
  await toggle('Review').click();
  await expect(rules.nth(1)).toBeHidden(); await expect(spacer).toBeHidden();
  expect(await article.textContent()).toBe(renderedText);
  expect(await readFile(doc.path, 'utf8')).toBe(markdown);
});

test('internal dividers, child-heading separators and trailing document dividers remain within their section', async ({ page }) => {
  const doc = await f.register('internal-dividers.md', '# Review\n\n## Section\n\nBefore internal rule.\n\n---\n\nAfter internal rule.\n\n<div>Meaningful HTML content.</div>\n\n---\n\n### Child\n\nChild content.\n\n<div><br><br></div>\n\n### Spacer only\n\nFinal content.\n\n---\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  const toggle = (name: string) => article.locator('summary').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await expect(article.locator('hr')).toHaveCount(3);
  await toggle('Child').click();
  await expect(article.locator('div:has(> br)')).toBeHidden();
  await expect(article.getByRole('heading', { name: 'Spacer only' })).toBeVisible();
  await toggle('Spacer only').click();
  await expect(article.locator('hr').nth(2)).toBeHidden();
  await toggle('Section').click();
  for (const rule of await article.locator('hr').all()) await expect(rule).toBeHidden();
  await expect(article.getByText('Meaningful HTML content.', { exact: true })).toBeHidden();
});

test('annotation and heading links reveal only the required folded ancestors', async ({ page }) => {
  const doc = await f.register('fold-navigation.md', '[Jump to inner](#inner)\n\n## Outer\n\nOuter body.\n\n### Inner\n\nNested selected passage.\n\n## Other\n\nOther body.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  const toggle = (name: string) => article.locator('summary').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Locate it'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Nested selected passage."}]}]]\nSee [the target](#selection-1).');
  const mark = article.locator('mark').filter({ hasText: 'Nested selected passage.' }); await expect(mark).toBeVisible();
  await toggle('Inner').click(); await toggle('Outer').click(); await toggle('Other').click();
  await expect(mark).toBeHidden(); await expect(page.getByText('Passage changed', { exact: true })).toHaveCount(0);
  await article.getByRole('link', { name: 'Jump to inner', exact: true }).click();
  await expect(article.getByRole('heading', { name: 'Inner', exact: true })).toBeVisible();
  await expect(mark).toBeHidden();
  await toggle('Outer').click();
  await page.locator('.sidebar').getByRole('link', { name: 'the target', exact: true }).click();
  await expect(mark).toBeVisible(); await expect(article.getByText('Other body.', { exact: true })).toBeHidden();
  await expect(page.getByText('Passage changed', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(mark).toBeVisible();
  await expect(article.getByText('Other body.', { exact: true })).toBeHidden();
});

test('fold animations finish before annotation and heading navigation scrolls', async ({ page }) => {
  const doc = await f.register('animated-folds.md', '[Jump to inner](#inner)\n\n## Outer\n\n' + 'Outer context.\n\n'.repeat(15) + '### Inner\n\n' + 'Inner context.\n\n'.repeat(15) + 'Animated target passage.\n\n## End\n\nEnd body.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Where?'); await input.press('Enter'); await expect(input).toHaveValue(''); await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Animated target passage."}]}]]\nSee [animated target](#selection-1).');
  await expect(page.locator('#document mark')).toHaveCount(1);
  const fold = (name: string) => page.locator('#document details.document-section').filter({ has: page.locator(`:scope > summary #${name}`) });
  // Native details-content transitions are not in getAnimations. Observe the
  // actual changing height over frames rather than a timer or just CSS rules.
  const heights = await fold('inner').evaluate(async element => {
    const values = [parseFloat(getComputedStyle(element, '::details-content').height)];
    element.querySelector('summary')!.click();
    for (let frame = 0; frame < 30; frame++) {
      await new Promise(requestAnimationFrame);
      values.push(parseFloat(getComputedStyle(element, '::details-content').height));
      if (values.at(-1) === 0) break;
    }
    return values;
  });
  expect(heights.at(-1)).toBe(0);
  expect(heights.some(height => height > 0 && height < heights[0])).toBe(true);
  await fold('outer').locator(':scope > summary').click();
  await expect(page.locator('#document mark')).toBeHidden();
  await page.evaluate(() => {
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (...args) {
      if (this.closest('#document')) {
        const active = document.getAnimations().filter(a => a instanceof CSSTransition && a.effect instanceof KeyframeEffect && a.effect.target instanceof Element && a.effect.target.closest('#document details.document-section') && a.playState !== 'finished');
        document.documentElement.dataset.scrollDuringFold = String(active.length);
        document.documentElement.dataset.scrolledText = this.textContent ?? '';
      }
      original.apply(this, args);
    };
  });
  await page.locator('.sidebar').getByRole('link', { name: 'animated target', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-scrolled-text', 'Animated target passage.');
  await expect(page.locator('html')).toHaveAttribute('data-scroll-during-fold', '0');
  await expect(page.locator('#document mark')).toBeInViewport();
  await fold('outer').locator(':scope > summary').click();
  await expect(page.locator('#document mark')).toBeHidden();
  await page.locator('#document').getByRole('link', { name: 'Jump to inner', exact: true }).click();
  await expect(page).toHaveURL(/#inner$/);
  await expect(page.locator('#inner')).toBeInViewport();
});

test('folds reverse cleanly and respect reduced motion', async ({ page }) => {
  const doc = await f.register('fold-motion.md', '## Fold\n\n' + 'Fold body.\n\n'.repeat(10));
  await page.goto(`${f.url}/?document=${doc.id}`);
  const section = page.locator('#document details.document-section');
  const originalHeight = await section.evaluate(el => el.getBoundingClientRect().height);
  await section.evaluate(async el => {
    const summary = el.querySelector('summary')!;
    summary.click(); el.getAnimations({ subtree: true });
    await new Promise(requestAnimationFrame);
    summary.click();
    await Promise.allSettled(el.getAnimations({ subtree: true }).map(a => a.finished));
  });
  await expect(section).toHaveAttribute('open', '');
  expect(await section.evaluate(el => el.getBoundingClientRect().height)).toBeCloseTo(originalHeight, 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const durations = await section.evaluate(el => {
    el.querySelector('summary')!.click();
    return el.getAnimations({ subtree: true }).map(a => a.effect?.getTiming().duration);
  });
  expect(durations).toEqual([]);
  await expect(page.locator('#document p').first()).toBeHidden();
  await section.locator('summary').press('Enter');
  await expect(page.locator('#document p').first()).toBeVisible();
});

test('selecting across folded content reveals the full passage before attaching it', async ({ page }) => {
  const doc = await f.register('select-folded.md', 'Visible introduction.\n\n## Folded\n\nPreviously hidden body.\n\n## End\n\nVisible ending.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  await article.locator('summary').filter({ has: page.getByRole('heading', { name: 'Folded', exact: true }) }).click();
  await expect(article.getByText('Previously hidden body.', { exact: true })).toBeHidden();
  await article.evaluate(root => {
    const paragraphs = root.querySelectorAll('p');
    const range = document.createRange(); range.setStart(paragraphs[0].firstChild!, 0); range.setEnd(paragraphs[paragraphs.length - 1].firstChild!, 'Visible ending.'.length);
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await expect(article.getByText('Previously hidden body.', { exact: true })).toBeVisible();
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Explain this passage'); await input.press('Enter'); await expect(input).toHaveValue('');
  const request = await lastRequest();
  expect(request.quote.exact).toContain('Previously hidden body.');
  expect(request.quote.exact).toContain('Visible ending.');
});

test('proposal window stays open while the reader clicks elsewhere and types in the thread', async ({ page }) => {
  await proposalReply(page);
  await page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  const draft = page.getByLabel('Message', { exact: true });
  await draft.click(); await draft.fill('Compare this with the proposed change');
  await expect(dialog).toBeVisible(); await expect(draft).toHaveValue('Compare this with the proposed change');
  await page.locator('.brand').click(); await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape'); await expect(dialog).toBeHidden();
});

test('proposal window moves and resizes without snapping back on content changes or document scrolling', async ({ page }) => {
  await proposalReply(page, '# Retry policy\n\nThe client retries **failed requests** three times.\n\n' + 'More context.\n\n'.repeat(60));
  const review = page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change', exact: true });
  await review.click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  const before = (await dialog.boundingBox())!;
  const title = (await dialog.locator('header').boundingBox())!;
  await page.mouse.move(title.x + 65, title.y + title.height / 2); await page.mouse.down();
  await page.mouse.move(title.x + 145, title.y + title.height / 2 + 60, { steps: 5 }); await page.mouse.up();
  await expect.poll(async () => (await dialog.boundingBox())!.x).toBeCloseTo(before.x + 80, 0);
  await expect.poll(async () => (await dialog.boundingBox())!.y).toBeCloseTo(before.y + 60, 0);
  const moved = (await dialog.boundingBox())!;
  await dialog.locator('summary').click();
  await page.locator('main.canvas').evaluate(node => { node.scrollTop = 150; });
  await expect.poll(async () => (await dialog.boundingBox())!.x).toBeCloseTo(moved.x, 0);
  await expect.poll(async () => (await dialog.boundingBox())!.y).toBeCloseTo(moved.y, 0);
  const corner = (await dialog.locator('.resize-se').boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2); await page.mouse.down();
  await page.mouse.move(corner.x + corner.width / 2 + 90, corner.y + corner.height / 2 + 75, { steps: 5 }); await page.mouse.up();
  await expect.poll(async () => (await dialog.boundingBox())!.width).toBeCloseTo(moved.width + 90, 0);
  await expect.poll(async () => (await dialog.boundingBox())!.height).toBeCloseTo(moved.height + 75, 0);
  const resized = (await dialog.boundingBox())!;
  const handle = dialog.getByRole('group', { name: 'Move proposed change' });
  await handle.press('ArrowLeft'); await handle.press('Shift+ArrowRight');
  await expect.poll(async () => (await dialog.boundingBox())!.x).toBeCloseTo(resized.x - 10, 0);
  await expect.poll(async () => (await dialog.boundingBox())!.width).toBeCloseTo(resized.width + 10, 0);
  await expect(dialog.getByRole('button', { name: /dock/i })).toHaveCount(0);
  const draft = page.getByLabel('Message', { exact: true }); await draft.fill('Keep reviewing while I draft');
  await expect(dialog).toBeVisible(); await expect(draft).toHaveValue('Keep reviewing while I draft');
  await page.keyboard.press('Escape'); await expect(dialog).toBeHidden(); await expect(review).toBeFocused();
});

test('proposal window keeps controls reachable while long content scrolls and the viewport shrinks', async ({ page }) => {
  const before = Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1} needs a clearer explanation of the retry policy.`).join('\n\n');
  const doc = await f.register('long-proposal.md', before);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Revise'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer(`[[sidecar-meta ${JSON.stringify({ highlights: [{ exact: before, label: 'Retry policy', proposal: { before, after: before.replaceAll('clearer', 'better') } }] })}]]\nReview this revision.`);
  await page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change' }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  const header = dialog.locator('header'), footer = dialog.locator('footer');
  const headerBefore = await header.boundingBox(), footerBefore = await footer.boundingBox();
  const body = dialog.locator('.proposal-content');
  await expect.poll(() => body.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await body.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect.poll(() => body.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  expect(await header.boundingBox()).toEqual(headerBefore); expect(await footer.boundingBox()).toEqual(footerBefore);
  // Take over the initial anchored placement, then exercise the independent viewport clamp.
  await dialog.getByRole('group', { name: 'Move proposed change' }).press('ArrowRight');
  await page.setViewportSize({ width: 360, height: 420 });
  await expect.poll(async () => {
    const rect = (await dialog.boundingBox())!;
    return rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 360 && rect.y + rect.height <= 420;
  }).toBe(true);
  for (const name of ['Close proposed change', 'View original document', 'Accept', 'Reject']) {
    const button = dialog.getByRole('button', { name, exact: true });
    await expect(button).toBeInViewport(); await button.click({ trial: true });
  }
  await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(dialog).toContainText('Rejected'); expect(await readFile(doc.path, 'utf8')).toBe(before);
});

test('proposal text size affects both previews and source diff and persists independently of reading settings', async ({ page, context }) => {
  await proposalReply(page);
  await context.addCookies([{ name: 'sidecar-proposal-text-size', value: '140', url: f.url }]);
  await openSettings(page);
  await page.getByRole('slider', { name: 'Document text size', exact: true }).fill('120');
  await page.getByRole('slider', { name: 'Conversation text size', exact: true }).fill('90');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  const review = page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change', exact: true });
  await review.click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  const size = dialog.getByRole('slider', { name: 'Proposal text size', exact: true });
  await expect(size).toHaveValue('100');
  await expect(size).toHaveAttribute('min', '25');
  await expect(size).toHaveAttribute('max', '100');
  await dialog.locator('summary').click();
  const preview = dialog.locator('.proposal-after strong'), source = dialog.locator('diffs-container');
  await expect(source.locator('[data-code]').first()).toBeVisible();
  const previewBefore = (await preview.boundingBox())!, sourceBefore = (await source.boundingBox())!;
  const closeBefore = (await dialog.getByRole('button', { name: 'Close proposed change' }).boundingBox())!;
  await size.fill('25');
  await expect.poll(async () => (await preview.boundingBox())!.height).toBeLessThan(previewBefore.height * 0.3);
  await expect.poll(async () => (await source.boundingBox())!.height).toBeLessThan(sourceBefore.height * 0.3);
  expect((await dialog.getByRole('button', { name: 'Close proposed change' }).boundingBox())!.height).toBe(closeBefore.height);
  await dialog.getByRole('button', { name: 'Close proposed change' }).click(); await expect(review).toBeFocused();
  await review.click(); await expect(size).toHaveValue('25');
  await page.reload(); await review.click(); await expect(size).toHaveValue('25');
  await page.keyboard.press('Escape');
  await openSettings(page);
  await expect(page.getByRole('slider', { name: 'Document text size', exact: true })).toHaveValue('120');
  await expect(page.getByRole('slider', { name: 'Conversation text size', exact: true })).toHaveValue('90');
  await page.getByRole('slider', { name: 'Document text size', exact: true }).fill('150');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await review.click(); await expect(size).toHaveValue('25');
  await dialog.getByRole('button', { name: 'Reset proposal text size', exact: true }).click(); await expect(size).toHaveValue('100');
});

test('proposal annotations, reply links and cards open one review without moving the thread; acceptance persists', async ({ page }) => {
  const doc = await proposalReply(page), original = await readFile(doc.path, 'utf8');
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Keep my draft');
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  await page.locator('#document mark').first().click();
  await expect(dialog).toBeVisible(); await expect(dialog).toContainText('temporary failures');
  expect(await readFile(doc.path, 'utf8')).toBe(original);
  await page.keyboard.press('Escape'); await expect(dialog).toBeHidden();
  const link = page.locator('.sidebar .message-bubble').getByRole('link', { name: 'the retry policy' });
  const log = page.getByRole('log'); const before = await log.evaluate(node => node.scrollTop);
  await link.click(); await expect(dialog).toBeVisible(); expect(await log.evaluate(node => node.scrollTop)).toBe(before);
  await page.keyboard.press('Escape'); await expect(link).toBeFocused();
  const review = page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change', exact: true });
  await review.focus(); await review.press('Enter'); await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(dialog).toContainText('Accepted');
  expect(await readFile(doc.path, 'utf8')).toBe('# Retry policy\n\nThe client retries **temporary failures** up to three times.\n');
  await expect(input).toHaveValue('Keep my draft');
  await page.keyboard.press('Escape'); await page.reload();
  await expect(page.locator('.sidebar .proposal-card')).toContainText('Accepted');
  await expect(page.locator('.sidebar .proposal-card').getByRole('button', { name: 'View change' })).toBeVisible();
  await expect(input).toHaveValue('Keep my draft');
});

test('proposal rejection preserves bytes and hidden pinned proposals remain reviewable', async ({ page }) => {
  const doc = await proposalReply(page), original = await readFile(doc.path, 'utf8');
  const selection = page.locator('.sidebar .message-selection');
  await selection.getByRole('button', { name: 'Hide selection', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveCount(0);
  const message = page.locator('.sidebar .message.agent'); await message.hover(); await message.getByRole('button', { name: 'Pin message', exact: true }).click();
  const window = page.locator('.reference-window'); await expect(window).toBeVisible();
  await window.getByRole('button', { name: 'Review change', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true }); await expect(dialog).toBeVisible();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(dialog).toContainText('Rejected'); expect(await readFile(doc.path, 'utf8')).toBe(original);
  await page.reload(); await expect(page.locator('.sidebar .proposal-card')).toContainText('Rejected');
});

test('proposal Accept all is per reply and explains overlapping and outdated targets', async ({ page }) => {
  const markdown = 'abcdef' + '.'.repeat(40) + 'valid' + '.'.repeat(40) + 'stale' + '.'.repeat(40) + 'other';
  const doc = await f.register('bulk.md', markdown); await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Propose several'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const highlights = [{ exact: 'abc', proposal: { before: 'abc', after: 'A' } }, { exact: 'bcd', proposal: { before: 'bcd', after: 'B' } }, { exact: 'valid', proposal: { before: 'valid', after: 'accepted' } }, { exact: 'stale', proposal: { before: 'already gone', after: 'new' } }];
  await answer(`[[sidecar-meta ${JSON.stringify({ highlights })}]]\nFirst suggestions.`);
  await input.fill('Another proposal'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"other","proposal":{"before":"other","after":"untouched"}}]}]]\nLater suggestion.');
  const first = page.locator('.sidebar .message.agent').first(), second = page.locator('.sidebar .message.agent').last();
  await first.getByRole('button', { name: 'Accept all (3)', exact: true }).click();
  await expect(first).toContainText('1 applied'); await expect(first).toContainText('overlap'); await expect(first).toContainText('Outdated');
  await expect(second).toContainText('Pending');
  expect(await readFile(doc.path, 'utf8')).toBe(markdown.replace('valid', 'accepted'));
});

test('proposal source diff exposes formatting-only changes and deletion with safe Markdown rendering', async ({ page }) => {
  const doc = await f.register('format.md', '**Bold**\n\nDelete me\n'); await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Propose formatting'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Bold","proposal":{"before":"**Bold**","after":"_Bold_"}},{"exact":"Delete me","proposal":{"before":"Delete me","after":""}}]}]]\nTwo changes.');
  await page.locator('.sidebar .proposal-card').first().getByRole('button', { name: 'Review change' }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  await expect(dialog.locator('details')).toHaveAttribute('open', '');
  await expect(dialog).toContainText('**Bold**'); await expect(dialog).toContainText('_Bold_');
  await expect(dialog.locator('.proposal-before')).toContainText('−'); await expect(dialog.locator('.proposal-after')).toContainText('+');
  await page.keyboard.press('Escape'); await page.locator('.sidebar .proposal-card').last().getByRole('button', { name: 'Review change' }).click();
  await expect(dialog).toContainText('Remove this passage'); await dialog.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(dialog).toContainText('Accepted');
  expect(await readFile(doc.path, 'utf8')).toBe('**Bold**\n\n\n');
  await page.keyboard.press('Escape');
  await expect(page.locator('.sidebar .proposal-card').last().getByRole('button', { name: 'View change', exact: true })).toBeFocused();
  await input.fill('Suggest HTML'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Bold","proposal":{"before":"**Bold**","after":"<script>window.proposalExecuted=true</script><a href=\\"javascript:alert(1)\\">click</a>"}}]}]]\nUnsafe source is text.');
  await page.locator('.sidebar .proposal-card').last().getByRole('button', { name: 'Review change' }).click();
  await expect(dialog.locator('script')).toHaveCount(0); await expect(dialog.locator('a[href^="javascript:"]')).toHaveCount(0);
  expect(await page.evaluate(() => 'proposalExecuted' in window)).toBe(false);
});

test('proposal review respects original-view read-only mode and keeps within a resized document viewport', async ({ page }) => {
  await proposalReply(page, '# Retry policy\n\nThe client retries **failed requests** three times.\n\n' + 'More context.\n\n'.repeat(60));
  const card = page.locator('.sidebar .proposal-card'), dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  await card.getByRole('button', { name: 'Review change' }).click();
  await page.setViewportSize({ width: 950, height: 650 });
  await expect.poll(async () => { const box = await dialog.boundingBox(), canvas = await page.locator('main.canvas').boundingBox(); return !!box && !!canvas && box.x >= canvas.x && box.x + box.width <= canvas.x + canvas.width + 1 && box.y >= canvas.y && box.y + box.height <= 651; }).toBe(true);
  await dialog.getByRole('button', { name: 'View original document', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Accept', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Return to current', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Accept', exact: true })).toBeEnabled();
  await page.locator('main.canvas').evaluate(node => { node.scrollTop = 150; });
  await expect.poll(async () => (await dialog.boundingBox())!.y).toBeGreaterThanOrEqual(48);
  // Changing the sidebar must keep the open proposal within its new canvas bounds.
  const panel = (await page.locator('.sidebar').boundingBox())!;
  await page.mouse.move(panel.x + 3, panel.y + 100); await page.mouse.down();
  await page.mouse.move(panel.x + 83, panel.y + 100, { steps: 5 }); await page.mouse.up();
  await card.getByRole('button', { name: 'Review change' }).click();
  await expect.poll(async () => { const box = (await dialog.boundingBox())!, canvas = (await page.locator('main.canvas').boundingBox())!; return box.x + box.width <= canvas.x + canvas.width; }).toBe(true);
  await page.locator('.brand').click(); await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close proposed change' }).click(); await expect(dialog).toBeHidden();
});

test('proposal decisions remain retryable after a save error and resolving a thread does not decide them', async ({ page }) => {
  const doc = await proposalReply(page), original = await readFile(doc.path, 'utf8'), request = await lastRequest();
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator(`[data-thread-id="${request.threadId}"]`).click();
  await page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change' }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  await expect(dialog).toContainText('Pending'); await expect(page.locator('#document mark')).toHaveCount(0);
  await page.route('**/api/proposals/*/decision', route => route.fulfill({ status: 409, json: { error: 'The file changed during preparation. Try again.' } }), { times: 1 });
  await dialog.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Try again');
  expect(await readFile(doc.path, 'utf8')).toBe(original);
  await dialog.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(dialog).toContainText('Accepted'); await expect(dialog.getByRole('alert')).toHaveCount(0);
  expect((await state()).threads[request.threadId].isResolved).toBe(true);
});

test('proposal source-unavailable diagnostics have no acceptance or original-document action', async ({ page }) => {
  const markdown = '# Temporarily missing\n\nOriginal sentence.\n', doc = await f.register('missing-proposal.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Propose'); await input.press('Enter'); await expect(input).toHaveValue('');
  await unlink(doc.path);
  await answer('[[sidecar-meta {"highlights":[{"exact":"Original sentence.","proposal":{"before":"Original sentence.","after":"Revised sentence."}}]}]]\nA suggestion.');
  await writeFile(doc.path, markdown);
  await page.locator('.sidebar .proposal-card').getByRole('button', { name: 'View change' }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  await expect(dialog).toContainText('could not be read');
  await expect(dialog.getByRole('button', { name: 'Accept', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'View original document', exact: true })).toHaveCount(0);
  expect(await readFile(doc.path, 'utf8')).toBe(markdown);
});

test('proposal diagnostics and ambiguous source stay non-actionable after navigation clarification', async ({ page }) => {
  const doc = await f.register('ambiguous-proposals.md', '# Same\n\nSame\n'); await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Propose'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Same","proposal":{"before":"Same","after":"New"}},{"exact":"Same","proposal":{"before":"","after":"Invalid"}}]}]]\nCheck these.');
  await expect(page.locator('.sidebar')).toContainText('This proposed change could not be prepared.');
  const first = page.locator('.sidebar .message-selection').first();
  await first.getByRole('button', { name: 'Choose passage' }).click();
  await page.getByRole('button', { name: 'Use passage 1', exact: true }).click();
  await first.getByRole('button', { name: 'View change', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true }); await expect(dialog).toContainText('Outdated');
  await expect(dialog.getByRole('button', { name: 'Accept', exact: true })).toBeDisabled();
});

test('the agent popover resets idle mismatches without losing output or a draft', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Explain'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  const prepared = await (await f.agent(`/agent/requests/${request.id}/prepare`, {})).json();
  const key = ownerKey(f.owner);
  await f.agent('/agent/stream-events', { ownerKey: key, turnId: 'old-turn', messageId: 'partial', index: 0, delta: prepared.stream.prefix + 'Partial answer', final: false });
  await f.agent('/agent/lifecycle', { ownerKey: key, event: 'agent-idle' });
  await input.fill('Keep this draft');
  await page.getByRole('button', { name: 'Claude session details', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeEnabled();
  await page.screenshot({ path: '/private/tmp/sidecar-reset-popover.png' });
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resetting…' })).toBeDisabled();
  expect((await state()).requests[request.id].status).toBe('claimed');
  const poll = await (await f.agent('/agent/control', { ownerKey: key, event: 'poll', turnId: 'idle' })).json();
  await f.agent('/agent/control', { ownerKey: key, event: 'reset-idle', resetId: poll.reset.id, turnId: 'idle' });
  await expect(page.getByText('Reset complete.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('log')).toContainText('Partial answer');
  await expect(page.getByRole('log')).toContainText('Stopped');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep this draft');
  await page.reload();
  await expect(page.getByRole('log')).toContainText('Partial answer');
});

test('queued previews wait for batch delivery and keep selections, order and drafts', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  const queue = page.getByRole('region', { name: 'Queued messages', exact: true });
  const log = page.getByRole('log');
  await expect(page.locator('#document')).toContainText('Hello world.');
  await select(page, 'Hello world.');
  await input.fill('Explain **this passage**'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const first = await lastRequest();
  await input.fill('And this follow-up'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect(queue).toContainText('Queued · 2');
  await expect(queue.getByRole('listitem')).toHaveText(['Explain this passage', 'And this follow-up']);
  await expect(log.locator('.message.user')).toHaveCount(0);
  await expect(queue.getByRole('button', { name: 'Show queued selection' })).toHaveCount(1);
  const prepared = await (await f.agent(`/agent/requests/${first.id}/prepare`, {})).json();
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await input.fill('Arrived after the batch'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const later = await lastRequest();
  await input.fill('Keep this draft'); await page.reload();
  await expect(queue).toContainText('Queued · 3');
  await expect(log.locator('.message.user')).toHaveCount(0);
  await f.agent(`/agent/requests/${first.id}/accepted`, {});
  await expect(queue.getByRole('listitem')).toHaveText(['Arrived after the batch']);
  await expect(log.locator('.message.user .message-bubble')).toHaveText(['Explain this passage', 'And this follow-up']);
  await expect(log.locator('.message-selection')).toContainText('Hello **world**.');
  await expect(log.locator('.message-status')).toHaveText('Working…');
  await f.agent('/agent/stream-events', { ownerKey: ownerKey(f.owner), turnId: 'queue-test', messageId: 'final', index: 0, delta: prepared.stream.prefix + 'First answer' + prepared.stream.suffix, final: true });
  await f.agent(`/agent/requests/${later.id}/prepare`, {});
  await expect(queue).toBeVisible();
  await f.agent(`/agent/requests/${later.id}/accepted`, {});
  await expect(queue).toHaveCount(0);
  await expect(log.locator('.message-bubble')).toHaveText(['Explain this passage', 'And this follow-up', 'First answer', 'Arrived after the batch']);
  await expect(input).toHaveValue('Keep this draft');
  await page.reload();
  await expect(queue).toHaveCount(0);
  await expect(log.locator('.message.user')).toHaveCount(3);
});

test('queued previews survive uncertain delivery and agent claims persist receipt', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Waiting for receipt'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  await f.agent(`/agent/requests/${request.id}/prepare`, {});
  await f.reopen();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const queue = page.getByRole('region', { name: 'Queued messages', exact: true });
  await expect(queue).toContainText('Waiting for receipt');
  await expect(page.getByRole('log').locator('.message.user')).toHaveCount(0);
  await f.agent(`/agent/requests/${request.id}/claim`, { resume: true });
  await expect(queue).toHaveCount(0);
  await expect(page.getByRole('log')).toContainText('Waiting for receipt');
  await f.reopen();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(queue).toHaveCount(0);
  await expect(page.getByRole('log')).toContainText('Waiting for receipt');
});

test('matching output moves a queued batch into chat even when its acknowledgement is missing', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Inspect this'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  const prepared = await (await f.agent(`/agent/requests/${request.id}/prepare`, {})).json();
  const queue = page.getByRole('region', { name: 'Queued messages', exact: true });
  const emit = (messageId: string, delta: string) => f.agent('/agent/stream-events', { ownerKey: ownerKey(f.owner), turnId: 'receipt-test', messageId, index: 0, delta, final: true });
  await emit('unrelated', 'An unrelated update');
  await expect(queue).toBeVisible();
  await emit('progress', prepared.stream.progress.prefix + 'Inspecting now' + prepared.stream.progress.suffix);
  await expect(queue).toHaveCount(0);
  await expect(page.getByRole('log').locator('.message-bubble')).toHaveText(['Inspect this', 'Inspecting now']);
  expect((await state()).requests[request.id].acceptedAt).toEqual(expect.any(Number));
  await f.reopen();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(queue).toHaveCount(0);
  await expect(page.getByRole('log').locator('.message-bubble')).toHaveText(['Inspect this', 'Inspecting now']);
});

test('unfinished replies show bounded recovery and a Retry button without disturbing the draft', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Explain'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  const prepared = await (await f.agent(`/agent/requests/${request.id}/prepare`, {})).json();
  const control = (event: string, turnId: string) => f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event, turnId, marker: prepared.stream.prefix });
  await input.fill('Keep my draft');
  await control('started', 'first'); await control('completed', 'first');
  await expect(page.getByText('Reply wasn’t saved; recovering…', { exact: true })).toBeVisible();
  const recovery = (await state()).requests[request.id].replyRecovery;
  await f.agent(`/agent/requests/${request.id}/recover`, { recoveryId: recovery.id });
  await control('started', 'second'); await control('completed', 'second');
  await expect(page.getByText('Reply couldn’t be saved.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry saving reply', exact: true }).click();
  await expect(page.getByText('Reply wasn’t saved; recovering…', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('Keep my draft');
  await f.agent('/agent/replies', { requestId: request.id, documentId: doc.id, threadId: request.threadId, text: 'Recovered.' });
  await expect(page.locator('.message.agent').getByText('Recovered.', { exact: true })).toBeVisible();
  await expect(page.getByText('Reply wasn’t saved; recovering…', { exact: true })).toHaveCount(0);
  await expect(input).toHaveValue('Keep my draft');
});

test('a batch shares one Working/Stopped indicator and preserves partial text without interrupting on Enter', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register('stop.md');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Explain'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  await input.fill('Also explain the follow-up'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const second = await lastRequest();
  const prepared = await (await f.agent(`/agent/requests/${request.id}/prepare`, {})).json();
  await f.agent(`/agent/requests/${request.id}/accepted`, {});
  await expect(page.locator('.message-status')).toHaveCount(1);
  await expect(page.locator('.message-status')).toHaveText('Working…');
  await expect(page.locator('.messages .message.user')).toHaveCount(2);
  const stop = page.getByRole('button', { name: 'Stop agent', exact: true });
  const control = (event: string) => f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event, turnId: 'active-turn', activity: 'busy' });
  await expect(stop).toHaveCount(0);
  await control('poll');
  await expect(stop).toBeEnabled();
  await f.agent('/agent/stream-events', { ownerKey: ownerKey(f.owner), turnId: 'active-turn', messageId: 'reply', index: 0, delta: prepared.stream.prefix + 'Partial **answer**', final: false });
  await f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event: 'started', turnId: 'active-turn', marker: prepared.stream.prefix });
  await expect(stop).toBeEnabled();
  await expect(page.locator('.message-status')).toHaveCount(0);
  await input.press('Enter');
  expect((await state()).stream.stopping).toBe(false);
  await input.fill('Follow-up'); await expect(stop).toHaveCount(0);
  await input.fill(''); await control('poll'); await expect(stop).toBeEnabled();
  await stop.click(); await expect(stop).toBeDisabled();
  await expect(page.getByText('Stopping…', { exact: true })).toBeVisible();
  expect((await (await control('poll')).json()).stop).toEqual({ turnId: 'active-turn' });
  await control('interrupted');
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  expect((await state()).requests[second.id].status).toBe('stopped');
  await expect(page.locator('.messages .message.agent')).toContainText('Partial answer');
  await expect(stop).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
});

test('quotes from sent messages, floating windows and the dock keep their source and draft', async ({ page }) => {
  const doc = await f.register('quotes.md');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Explain'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Explain');
  await answer('Alpha **bold** and `code` omega.');
  const request = await lastRequest(), source = (await state()).threads[request.threadId].messages.at(-1);
  const bubble = page.locator('.messages .message.agent .message-bubble');
  const selectMessage = async (selector: string, keyboard = false) => page.locator(selector).evaluate((root, keyboard) => {
    const range = document.createRange(); range.selectNodeContents(root.querySelector('p')!);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    root.dispatchEvent(keyboard ? new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }) : new MouseEvent('mouseup', { bubbles: true }));
  }, keyboard);
  await selectMessage('.messages .message.agent .message-bubble');
  await expect(page.locator('.draft-selection')).toContainText('Alpha bold and code omega.');
  await input.fill('Clarify'); await page.reload();
  await expect(input).toHaveValue('Clarify');
  await expect(page.locator('.draft-selection')).toContainText('Alpha bold and code omega.');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Clarify');
  const followup = await lastRequest();
  expect(followup.messageQuote).toEqual({ threadId: request.threadId, messageId: source.id, exact: 'Alpha bold and code omega.' });
  expect(followup.quote).toBeUndefined();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await expect(page.locator('.messages .message-quote')).toContainText('Alpha bold and code omega.');
  await bubble.hover();
  await page.locator('.messages .message.agent').getByRole('button', { name: 'Pin message', exact: true }).click();
  const floating = page.getByRole('dialog', { name: 'Pinned message', exact: true });
  await expect(floating).toBeVisible();
  await selectMessage('[aria-label="Pinned message"] .message-bubble');
  await expect(page.locator('.draft-selection')).toContainText('Alpha bold and code omega.');
  await page.getByRole('button', { name: 'Remove selection', exact: true }).click();
  await expect(page.locator('.draft-selection')).toHaveCount(0);
  await floating.getByRole('button', { name: 'Dock window', exact: true }).click();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await selectMessage('.pinned-dock .message-bubble', true);
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', request.threadId);
  await expect(page.locator('.draft-selection')).toContainText('Alpha bold and code omega.');
  await select(page, 'Hello world.');
  await expect(page.locator('.draft-selection')).toContainText('Hello **world**.');
  await expect(page.locator('.draft-selection')).not.toContainText('Alpha bold');
  // A hidden conversation must retain its own draft when a different pinned source opens.
  await answer('Follow-up answer.');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await input.fill('Other thread'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Other thread');
  await answer('Separate reply.');
  const other = await lastRequest();
  await selectMessage('.messages .message.agent .message-bubble');
  await input.fill('Keep this quote');
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await selectMessage('.pinned-dock .message-bubble');
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', request.threadId);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.locator(`[data-thread-id="${other.threadId}"]`).click();
  await expect(input).toHaveValue('Keep this quote');
  await expect(page.locator('.draft-selection')).toContainText('Separate reply.');
});

test('pinned references retain selections and dock expansion after the last tab is removed', async ({ page }) => {
  const doc = await f.register('pins.md', '# Pins\n\nA useful passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Find the useful passage');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Find the useful passage');
  await answer('[[sidecar-meta {"highlights":[{"exact":"A useful passage."}]}]]\nRead **this** [passage](#selection-1).');
  const message = page.locator('.messages .message.agent');
  await message.hover();
  await message.getByRole('button', { name: 'Pin message', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Pinned message', exact: true })).toHaveCount(1);
  const pins = page.getByRole('navigation', { name: 'Pinned messages' });
  await expect(pins.getByRole('button', { name: /Read/ })).toHaveCount(1);
  await pins.getByRole('button', { name: 'Pin options', exact: true }).click();
  const options = page.getByRole('dialog', { name: 'Pin options', exact: true });
  await options.getByRole('button', { name: 'Star', exact: true }).click();
  await options.getByRole('button', { name: 'Violet', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.reload();
  await pins.getByRole('button', { name: 'Pin options', exact: true }).click();
  await expect(options.getByRole('button', { name: 'Star', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(options.getByRole('button', { name: 'Violet', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await options.getByRole('button', { name: 'Letters', exact: true }).click();
  await page.keyboard.press('a');
  await expect(options.getByRole('button', { name: 'A', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('7');
  await expect(options.getByRole('button', { name: '7', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await options.getByRole('button', { name: 'Cyan', exact: true }).click();
  await options.getByRole('button', { name: 'Go to message', exact: true }).press('Enter');
  await expect(options).toBeHidden();
  await expect(message).toBeFocused();
  // The pinned window itself survives the refresh now (restored from this tab's session).
  await expect(page.getByRole('dialog', { name: 'Pinned message', exact: true })).toHaveCount(1);
  await pins.getByRole('button', { name: /Read/ }).click();
  const floating = page.getByRole('dialog', { name: 'Pinned message', exact: true });
  await expect(floating).toContainText('A useful passage.');
  await floating.getByRole('button', { name: 'Hide selection', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await writeFile(join(f.directory, 'pins.md'), '# Pins\n\nThe document has changed.');
  await expect(floating).toContainText('Passage changed');
  await floating.getByRole('button', { name: 'View original document' }).click();
  await expect(page.getByRole('region', { name: 'Original document', exact: true }).locator('mark')).toHaveText('A useful passage.');
  await page.getByRole('button', { name: 'Return to current' }).press('Enter');
  const beforeResize = (await floating.boundingBox())!;
  const edge = (await floating.locator('.resize-w').boundingBox())!;
  await page.mouse.move(edge.x + 3, edge.y + 40); await page.mouse.down();
  await page.mouse.move(edge.x - 67, edge.y + 40, { steps: 5 }); await page.mouse.up();
  expect((await floating.boundingBox())!.width).toBeGreaterThan(beforeResize.width + 50);
  await floating.getByRole('button', { name: 'Dock window', exact: true }).click();
  const dock = page.getByRole('region', { name: 'Window dock', exact: true });
  await expect(dock.getByRole('tabpanel')).toBeVisible();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await dock.getByRole('button', { name: 'Go to message', exact: true }).click();
  await expect(page.locator('.messages .message.agent')).toBeFocused();
  await expect(dock.getByRole('tabpanel')).toBeVisible();
  const rememberedHeight = (await dock.boundingBox())!.height;
  expect(rememberedHeight).toBeGreaterThan(140);
  await dock.getByRole('button', { name: 'Move out of dock', exact: true }).click();
  await expect(dock).toBeHidden();
  const title = await floating.locator('.reference-titlebar').boundingBox();
  const canvas = await page.locator('.document-workspace').boundingBox();
  await page.mouse.move(title!.x + 80, title!.y + 18); await page.mouse.down();
  await expect(dock).toContainText('Drop a window here');
  expect((await dock.boundingBox())!.height).toBe(140);
  await page.mouse.move(canvas!.x + 90, canvas!.y + canvas!.height - 200, { steps: 10 });
  await expect(dock).not.toHaveClass(/is-preview/);
  await page.mouse.move(canvas!.x + 90, canvas!.y + canvas!.height - 130, { steps: 10 });
  await expect(dock.getByRole('tabpanel')).toBeVisible();
  await page.mouse.up();
  await expect(floating).toHaveCount(0);
  await expect(dock.getByRole('tabpanel')).toBeVisible();
  expect((await dock.boundingBox())!.height).toBe(rememberedHeight);
  await dock.getByRole('button', { name: 'Close pinned window', exact: true }).click();
  await expect(dock).toBeHidden();
  await expect(pins.getByRole('button', { name: /Read/ })).toHaveCount(1);
  await pins.getByRole('button', { name: 'Pin options', exact: true }).click();
  await options.getByRole('button', { name: 'Unpin', exact: true }).click();
  await expect(pins).toHaveCount(0);
});

test('message copy formats exclude selection controls and preserve Markdown code and external links', async ({ page, context }) => {
  const doc = await f.register('copy.md', '# Copy\n\nThe passage.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Locate this');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Locate this');
  await answer('[[sidecar-meta {"highlights":[{"exact":"The passage."}]}]]\nRead **this** [passage](#selection-1) and [guide](https://example.com).\n\n`[example](#selection-2)`\n\n    [code example](#selection-3)\n\nSee [reference][ref].\n\n[ref]: #selection-1');
  const reply = page.locator('.messages .message.agent');
  await reply.hover();
  const copy = reply.getByRole('button', { name: 'Copy message', exact: true });
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Read **this** passage and [guide](https://example.com).\n\n`[example](#selection-2)`\n\n    [code example](#selection-3)\n\nSee reference.\n\n');
  await openSettings(page, 'Files');
  await page.getByRole('radio', { name: 'Plain text', exact: true }).check();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await reply.hover(); await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Read this passage and guide.\n\n[example](#selection-2)\n\n[code example](#selection-3)\n\nSee reference.');
  await openSettings(page, 'Files');
  await page.getByRole('radio', { name: 'Rich text', exact: true }).check();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await reply.hover(); await copy.click();
  await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.read())[0].types)).toContain('text/html');
  const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0].getType('text/html')).text());
  expect(html).toContain('<strong>this</strong>');
  expect(html).toMatch(/href="https:\/\/example\.com\/?"/);
  expect(html).not.toContain('href="#selection');
  expect(html).not.toContain('The passage.');
  await page.reload();
  await openSettings(page, 'Files');
  await expect(page.getByRole('radio', { name: 'Rich text', exact: true })).toBeChecked();
});

test('pin list condenses, tabs reorder, and single-window mode keeps the latest opened reference', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  for (const text of ['First question', 'Second question']) {
    await page.getByLabel('Message', { exact: true }).fill(text);
    await page.getByLabel('Message', { exact: true }).press('Enter');
    await expect(page.getByRole('log')).toContainText(text);
    await answer(text === 'First question' ? 'First answer' : 'Second answer');
  }
  const messages = page.locator('.messages .message');
  await expect(messages).toHaveCount(4);
  let releaseState!: () => void;
  const delayedState = new Promise<void>(resolve => { releaseState = resolve; });
  await page.route('**/api/state', async route => { await delayedState; await route.continue(); });
  try {
    for (const message of [messages.nth(0), messages.nth(1)]) {
      await message.hover(); await message.getByRole('button', { name: 'Pin message', exact: true }).click();
    }
  } finally { releaseState(); }
  await expect(page.getByRole('dialog', { name: 'Pinned message', exact: true })).toHaveCount(2);
  await page.unroute('**/api/state');
  while (await page.getByRole('button', { name: 'Close pinned window', exact: true }).count()) await page.getByRole('button', { name: 'Close pinned window', exact: true }).first().click();
  for (const message of [messages.nth(0), messages.nth(1)]) {
    await message.hover(); await message.getByRole('button', { name: 'Unpin message', exact: true }).click();
  }
  for (const message of await messages.all()) {
    await message.hover(); await message.getByRole('button', { name: 'Pin message', exact: true }).click();
    await page.getByRole('button', { name: 'Close pinned window', exact: true }).click();
  }
  const pins = page.getByRole('navigation', { name: 'Pinned messages' });
  await expect(pins.locator('.pinned-message-row')).toHaveCount(2);
  await pins.getByRole('button', { name: '2 more' }).click();
  for (const name of ['First question', 'First answer', 'Second question']) {
    await pins.getByRole('button', { name, exact: true }).click();
    await page.getByRole('dialog', { name: 'Pinned message', exact: true }).getByRole('button', { name: 'Dock window', exact: true }).click();
  }
  const dock = page.getByRole('region', { name: 'Window dock', exact: true });
  await expect(dock.getByRole('tab')).toHaveText(['First question', 'First answer', 'Second question']);
  const last = await dock.getByRole('tab', { name: 'Second question', exact: true }).boundingBox();
  const first = await dock.getByRole('tab').first().boundingBox();
  await page.mouse.move(last!.x + 20, last!.y + 15); await page.mouse.down();
  await page.mouse.move(first!.x + 2, first!.y + 15, { steps: 10 });
  await expect(page.locator('.dock-drag-preview')).toBeVisible();
  await page.mouse.up();
  await expect(dock.getByRole('tab')).toHaveText(['Second question', 'First question', 'First answer']);
  const reordered = dock.getByRole('tab', { name: 'Second question', exact: true });
  await reordered.focus(); await page.keyboard.press('Alt+ArrowRight');
  await expect(reordered).toBeFocused();
  await expect(dock.getByRole('tab')).toHaveText(['First question', 'Second question', 'First answer']);
  await dock.getByRole('tab', { name: 'First answer', exact: true }).click();
  await openSettings(page, 'Files');
  await page.getByRole('radio', { name: 'One at a time', exact: true }).check();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(dock.getByRole('tab')).toHaveText(['Second question']);
  await expect(pins.locator('.pinned-message-row')).toHaveCount(4);
  await pins.getByRole('button', { name: 'First question', exact: true }).click();
  await expect(dock).toBeHidden();
  const floating = page.getByRole('dialog', { name: 'Pinned message', exact: true });
  await expect(floating).toHaveCount(1);
  await expect(floating).toContainText('First question');
  await page.setViewportSize({ width: 360, height: 420 });
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await expect.poll(async () => {
    const rect = await floating.boundingBox();
    return !!rect && rect.x === 0 && rect.width === 360 && rect.y >= 0 && rect.y + rect.height <= 420;
  }).toBe(true);
});

test('collapsed dock accepts only its bar, previews insertion, and stays collapsed after a drop', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Question');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Question');
  await answer('Answer');
  await expect(page.locator('.messages .message')).toHaveCount(2);
  for (const message of await page.locator('.messages .message').all()) {
    await message.hover(); await message.getByRole('button', { name: 'Pin message', exact: true }).click();
    await page.getByRole('button', { name: 'Close pinned window', exact: true }).click();
  }
  const pins = page.getByRole('navigation', { name: 'Pinned messages' });
  await pins.getByRole('button', { name: 'Question', exact: true }).click();
  await page.getByRole('button', { name: 'Minimize window', exact: true }).click();
  const dock = page.getByRole('region', { name: 'Window dock', exact: true });
  await expect(dock.getByRole('button', { name: 'Expand dock', exact: true })).toHaveText('1 window');
  await pins.getByRole('button', { name: 'Answer', exact: true }).click();
  const floating = page.getByRole('dialog', { name: 'Pinned message', exact: true });
  await floating.getByRole('button', { name: 'Dock window', exact: true }).click();
  await expect(dock.getByRole('tabpanel')).toHaveText('Answer');
  await expect(dock.getByRole('tab', { name: 'Answer', exact: true })).toHaveAttribute('aria-selected', 'true');
  await dock.getByRole('button', { name: 'Move out of dock', exact: true }).last().click();
  await dock.getByRole('button', { name: 'Collapse dock', exact: true }).click();
  const dockBox = (await dock.boundingBox())!;
  async function startDrag() {
    const title = (await floating.locator('.reference-titlebar').boundingBox())!;
    await page.mouse.move(title.x + 60, title.y + 18); await page.mouse.down();
  }
  await startDrag();
  await page.mouse.move(dockBox.x + 10, dockBox.y - 60, { steps: 10 });
  await expect(dock.getByRole('tabpanel')).toHaveCount(0);
  await page.mouse.up(); await expect(floating).toBeVisible();
  await startDrag();
  await page.mouse.move(dockBox.x + 10, dockBox.y + 18, { steps: 10 });
  await expect(dock.getByRole('tabpanel')).toBeVisible();
  await expect(page.locator('.dock-insertion')).toBeVisible();
  await page.mouse.move(dockBox.x + 10, dockBox.y - 60, { steps: 10 });
  await expect(dock.getByRole('tabpanel')).toHaveCount(0);
  await page.mouse.move(dockBox.x + 10, dockBox.y + 18, { steps: 10 });
  await page.mouse.up();
  await expect(floating).toHaveCount(0);
  await expect(dock.getByRole('button', { name: 'Expand dock', exact: true })).toHaveText('2 windows');
  await dock.getByRole('button', { name: 'Expand dock', exact: true }).click();
  await expect(dock.getByRole('tab')).toHaveText(['Answer', 'Question']);
  const beforeResize = (await dock.boundingBox())!;
  const resize = (await dock.getByRole('separator').boundingBox())!;
  await page.mouse.move(resize.x + 80, resize.y + 3); await page.mouse.down();
  await page.mouse.move(resize.x + 80, resize.y - 77, { steps: 5 }); await page.mouse.up();
  expect((await dock.boundingBox())!.height).toBeGreaterThan(beforeResize.height + 60);
});
async function select(page: Page, exact: string, eventType = 'mouseup') {
  await page.evaluate(({ exact, eventType }) => {
    const article = document.getElementById('document')!;
    const start = article.textContent!.indexOf(exact), end = start + exact.length;
    if (start < 0) throw new Error('Selection text missing');
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let at = 0, hasStart = false, node;
    while ((node = walker.nextNode())) {
      const length = node.textContent!.length;
      if (!hasStart && at + length > start) { range.setStart(node, start - at); hasStart = true; }
      if (hasStart && at + length >= end) { range.setEnd(node, end - at); break; }
      at += length;
    }
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    if (eventType) article.dispatchEvent(new Event(eventType, { bubbles: true }));
  }, { exact, eventType });
}

test('each agent selection has a persistent eye, stable reply link, and independent historical view', async ({ page }) => {
  const doc = await f.register('highlights.md', '# Landmarks\n\nFirst **passage**. Second passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Please identify both passages.');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Please identify both passages.');
  await answer('[[sidecar-meta {"threadTitle":"Document landmarks","highlights":[{"exact":"First **passage**.","label":"First"},{"exact":"Second passage."}]}]]\nSee [first](#selection-1) and [second](#selection-2).');
  const badges = page.locator('.message-selection');
  await expect(badges).toHaveCount(2);
  await expect(badges.first()).toContainText('First');
  await expect.poll(() => page.locator('#document mark').allTextContents().then(t => t.join(''))).toBe('First passage.Second passage.');
  await badges.first().getByRole('button', { name: 'Hide selection', exact: true }).click();
  await expect(badges.first().getByRole('button', { name: 'Show selection', exact: true })).toBeVisible();
  await expect(page.locator('#document mark')).toHaveText('Second passage.');
  await pressSidecarShortcut(page, 'h');
  await expect(badges.getByRole('button', { name: 'Show selection', exact: true })).toHaveCount(2);
  await expect(page.locator('#document mark')).toHaveCount(0);
  await pressSidecarShortcut(page, 'h');
  await expect(badges.getByRole('button', { name: 'Hide selection', exact: true })).toHaveCount(2);
  await badges.first().getByRole('button', { name: 'Hide selection', exact: true }).click();
  await page.getByRole('log').getByRole('link', { name: 'first', exact: true }).click();
  await expect(badges.first()).toHaveAttribute('data-active', 'true');
  await expect(page.locator('#document mark')).toHaveText('Second passage.');
  await page.reload();
  await expect(badges.first().getByRole('button', { name: 'Show selection', exact: true })).toBeVisible();
  await expect(page.locator('#document mark')).toHaveText('Second passage.');
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator('[data-thread-id]').click();
  await page.getByRole('button', { name: 'Reopen thread', exact: true }).click();
  await expect(badges.getByRole('button', { name: 'Show selection', exact: true })).toHaveCount(2);
  await expect(page.locator('#document mark')).toHaveCount(0);
  await page.getByRole('button', { name: 'Thread actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Show all selections', exact: true }).click();
  await expect(badges.getByRole('button', { name: 'Hide selection', exact: true })).toHaveCount(2);
  await page.getByRole('log').getByRole('link', { name: 'second', exact: true }).click();
  await expect(badges.last()).toHaveAttribute('data-active', 'true');
  await expect(page.locator('#document mark[data-active]')).toHaveText('Second passage.');
  await page.getByRole('button', { name: 'Thread actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Hide all selections', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resolve thread', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Thread actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Show all selections', exact: true }).click();
  await expect(badges.getByRole('button', { name: 'Hide selection', exact: true })).toHaveCount(2);
  await badges.last().getByRole('button', { name: 'Hide selection', exact: true }).click();
  await writeFile(join(f.directory, 'highlights.md'), '# Landmarks\n\nFirst **passage**. Replacement passage.');
  await expect(badges.last()).toContainText('Passage changed');
  await badges.last().getByRole('button', { name: 'View original document' }).click();
  await expect(page.getByRole('region', { name: 'Original document', exact: true }).locator('mark')).toHaveText('Second passage.');
  await badges.last().getByRole('button', { name: 'Show selection', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Original document', exact: true }).locator('mark')).toHaveText('Second passage.');
  await page.getByRole('button', { name: 'Return to current' }).click();
  await expect(page.locator('#document')).toContainText('Replacement passage.');
  await expect(page.locator('#document mark').filter({ hasText: 'Second' })).toHaveCount(0);
});

test('ambiguous highlights can be clarified in their original revision without changing the document or draft', async ({ page }) => {
  const markdown = '# Review\n\n## Author Summary\n\nNew introduction.\n\nSee Author Summary.';
  const doc = await f.register('duplicate.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Where did you edit?'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Where did you edit?');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Author Summary"}]}]]\nUnder [Author Summary](#selection-1).');
  const badge = page.locator('.message-selection');
  await expect(badge).toContainText('Multiple matching passages');
  await expect(badge).not.toContainText('Passage changed');
  await input.fill('Keep this draft');
  await badge.getByRole('button', { name: 'Choose passage' }).click();
  const original = page.getByRole('region', { name: 'Original document', exact: true });
  await expect(original.getByRole('group', { name: 'Choose matching passage' }).getByRole('button')).toHaveCount(2);
  await expect(original.locator('mark')).toHaveCount(0);
  await original.getByRole('button', { name: 'Use passage 1', exact: true }).click();
  await expect(original.locator('h2 mark')).toHaveText('Author Summary');
  await expect(original.getByRole('group', { name: 'Choose matching passage' })).toHaveCount(0);
  await expect(badge).not.toContainText('Multiple matching passages');
  await page.getByRole('button', { name: 'Return to current' }).click();
  await expect(page.locator('#document h2 mark')).toHaveText('Author Summary');
  await expect(input).toHaveValue('Keep this draft');
  expect(await readFile(join(f.directory, 'duplicate.md'), 'utf8')).toBe(markdown);
  // Later edits above the passage must use context, not the original offset.
  await writeFile(join(f.directory, 'duplicate.md'), '# Inserted above\n\n' + markdown);
  await expect(page.locator('#document')).toContainText('Inserted above');
  await expect(page.locator('#document h2 mark')).toHaveText('Author Summary');
  await page.reload();
  await expect(page.locator('#document h2 mark')).toHaveText('Author Summary');
  await expect(input).toHaveValue('Keep this draft');
  // The same words elsewhere must not take over a deleted heading's annotation.
  await writeFile(join(f.directory, 'duplicate.md'), '# Review\n\nSee Author Summary.');
  await expect(badge).toContainText('Selection context changed');
  await expect(page.locator('#document mark')).toHaveCount(0);
  await badge.getByRole('button', { name: 'View original document' }).click();
  await expect(original.locator('h2 mark')).toHaveText('Author Summary');
});

test('agent prefix/suffix context disambiguates headings without a repair and missing originals explain the failure', async ({ page }) => {
  const doc = await f.register('context.md', '# Review\n\n## Author Summary\n\nNew introduction.\n\nSee Author Summary.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Point to it'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Point to it');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Author Summary","suffix":"\\n\\nNew introduction."},{"exact":"Never existed"}]}]]\nHere.');
  await expect(page.locator('#document h2 mark')).toHaveText('Author Summary');
  await expect(page.locator('.message-selection').first()).not.toContainText('Multiple matching passages');
  await page.locator('.message-selection').last().getByRole('button', { name: 'View original document' }).click();
  await expect(page.getByRole('region', { name: 'Original document', exact: true })).toContainText('The selection could not be found in this saved version.');
});

test('agent source apostrophes locate rendered smart quotes and retain genuine passage changes', async ({ page }) => {
  const first = "Before admission: the transfer chain must identify the same surviving party and referring CallSessions. The admission's recorded route and session destinations must also agree.";
  const second = "The graph compares the original requested extension or phone number with the admission's recorded dialed address.";
  const third = 'The requested destination can be a ring group or a location.';
  const doc = await f.register('smart-quotes.md', '# Checks\n\n' + first.replace('CallSessions', '`CallSession`s') + '\n\n' + second + '\n\n' + third);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Highlight these');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Highlight these');
  await answer('[[sidecar-meta ' + JSON.stringify({ highlights: [first.replace('CallSessions', '`CallSession`s'), second, third].map(exact => ({ exact })) }) + ']]\nHere are the three passages.');
  await expect(page.locator('.message-selection')).toHaveCount(3);
  await expect(page.getByText('Passage changed', { exact: true })).toHaveCount(0);
  await expect(page.locator('#document mark')).toHaveCount(5); // The code span splits the first passage into three marks.
  await writeFile(join(f.directory, 'smart-quotes.md'), '# Checks\n\nChanged content.');
  await expect(page.getByText('Passage changed', { exact: true })).toHaveCount(3);
  await page.getByRole('button', { name: 'View original document' }).first().click();
  await expect(page.getByRole('region', { name: 'Original document' }).locator('mark')).toHaveCount(3);
});

test('a message annotation toggle hides mixed selections and shows all hidden selections', async ({ page }) => {
  const doc = await f.register('message-annotations.md', '# Notes\n\nFirst passage. Second passage. Third passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Show me the first two.'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Show me the first two.');
  await answer('[[sidecar-meta {"highlights":[{"exact":"First passage."},{"exact":"Second passage."}]}]]\nThe first two.');
  await input.fill('And the third.'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('And the third.');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Third passage."}]}]]\nThe third.');
  const first = page.getByRole('log').locator('.message.agent').first();
  const second = page.getByRole('log').locator('.message.agent').last();
  await first.hover();
  await expect(first.getByRole('button', { name: 'Hide message annotations', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.message.user').getByRole('button', { name: /message annotations/ })).toHaveCount(0);
  await first.getByRole('button', { name: 'Hide selection', exact: true }).first().click();
  await expect(first.getByRole('button', { name: 'Show selection', exact: true })).toHaveCount(1);
  await first.getByRole('button', { name: 'Hide message annotations', exact: true }).click();
  await expect(first.getByRole('button', { name: 'Show selection', exact: true })).toHaveCount(2);
  await expect(page.locator('#document mark')).toHaveText('Third passage.');
  await page.reload();
  await expect(first.getByRole('button', { name: 'Show message annotations', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await first.getByRole('button', { name: 'Show message annotations', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#document mark')).toHaveText(['First passage.', 'Second passage.', 'Third passage.']);
  await expect(second.getByRole('button', { name: 'Hide message annotations', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('clicking a later agent highlight scrolls its own selection card into view', async ({ page }) => {
  const highlights = Array.from({ length: 20 }, (_, i) => ({ exact: `Passage ${i + 1}.` }));
  const doc = await f.register('many-highlights.md', '# Many highlights\n\n' + highlights.map(h => h.exact).join(' '));
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Highlight these passages.');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Highlight these passages.');
  await answer(`[[sidecar-meta ${JSON.stringify({ highlights })}]]\nDone.`);
  const target = page.locator('.message-selection').last();
  await expect(page.locator('.message-selection')).toHaveCount(20);
  await page.locator('#document mark').filter({ hasText: /^Passage 20\.$/ }).click();
  await expect(target).toHaveAttribute('data-active', 'true');
  await expect.poll(async () => {
    const card = await target.boundingBox(), log = await page.getByRole('log').boundingBox();
    return !!card && !!log && card.y >= log.y && card.y + card.height <= log.y + log.height + 1;
  }).toBe(true);
});

test('inline selection links move the document without scrolling the conversation', async ({ page }) => {
  const highlights = Array.from({ length: 20 }, (_, i) => ({ exact: `Passage ${i + 1}.` }));
  const doc = await f.register('inline-highlights.md', '# Landmarks\n\n' + highlights.map(h => `${h.exact}\n\nContext for this paragraph.`).join('\n\n'));
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Show me the landmarks.'); await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Show me the landmarks.');
  await answer(`[[sidecar-meta ${JSON.stringify({ highlights })}]]\nSee [tenth](#selection-10) and [first](#selection-1).`);
  const log = page.getByRole('log');
  const link = log.getByRole('link', { name: 'tenth', exact: true });
  await link.scrollIntoViewIfNeeded();
  const before = await log.evaluate(node => node.scrollTop);
  await link.click();
  await expect(page.locator('#document mark').filter({ hasText: /^Passage 10\.$/ })).toBeInViewport();
  expect(await page.locator('.canvas').evaluate(node => node.scrollTop)).toBeGreaterThan(100);
  expect(await log.evaluate(node => node.scrollTop)).toBe(before);
  await log.getByRole('link', { name: 'first', exact: true }).click();
  await expect(page.locator('#document mark').filter({ hasText: /^Passage 1\.$/ })).toBeInViewport();
  expect(await log.evaluate(node => node.scrollTop)).toBe(before);
  await writeFile(doc.path, '# Updated document\n\nThe old passages have changed.');
  await expect(page.getByText('Passage changed', { exact: true })).toHaveCount(20);
  await link.scrollIntoViewIfNeeded();
  const beforeOriginal = await log.evaluate(node => node.scrollTop);
  await link.click();
  await expect(page.getByRole('region', { name: 'Original document' })).toBeVisible();
  expect(await log.evaluate(node => node.scrollTop)).toBe(beforeOriginal);
});

test('general questions, follow-ups, late replies and independent document titles', async ({ page }) => {
  const a = await f.register(), b = await f.register('b.md', '# Other\n\nSecond document.');
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Explain this document');
  await page.getByLabel('Message', { exact: true }).press('Tab'); await page.keyboard.press('Enter');
  await expect(page.getByRole('log').getByText('Explain this document', { exact: true })).toBeVisible();
  expect((await lastRequest()).quote).toBeUndefined();
  await answer('Here is the answer');
  await expect(page.locator('#threads').getByText('Here is the answer', { exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Clarify further');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('#threads').getByText('Clarify further', { exact: true })).toBeVisible();
  const followUp = await lastRequest();
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await answer('A late clarification');
  await expect(page.getByRole('log')).toHaveCount(0);
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator(`[data-thread-id="${followUp.threadId}"]`).click();
  await expect(page.locator('#threads').getByText('A late clarification', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reopen thread', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit document name' }).click();
  await page.getByLabel('Document name', { exact: true }).fill('My review title');
  await page.getByLabel('Document name', { exact: true }).press('Enter');
  await expect(page).toHaveTitle('My review title');
  await page.getByLabel('Documents', { exact: true }).selectOption(b.id);
  await expect(page).toHaveTitle('Other');
  await page.getByRole('button', { name: 'Edit document name' }).click();
  await page.getByLabel('Document name', { exact: true }).fill('Second title');
  await page.getByLabel('Document name', { exact: true }).press('Enter');
  await expect(page).toHaveTitle('Second title');
  await page.getByLabel('Documents', { exact: true }).selectOption(a.id);
  await expect(page.getByRole('button', { name: 'Reopen thread', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Reopen thread', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resolve thread', exact: true })).toBeVisible();
  await page.reload(); await expect(page).toHaveTitle('My review title');
  await f.reopen(); await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page).toHaveTitle('My review title');
  await expect(page.locator('#threads').getByText('A late clarification', { exact: true })).toBeVisible();
  expect((await state()).documents[b.id].title).toBe('Second title');
});

test('selection spans inline formatting, code and emoji; outside and empty selections are general', async ({ page }) => {
  const a = await f.register('a.md', '# Selection\n\nAlpha **bold 😀** and `code` omega.\n\n<script>window.injected=true</script>');
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('bold 😀');
  await select(page, 'bold 😀 and code');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByTestId('selection-preview')).toHaveText('**bold 😀** and `code`');
  await page.getByLabel('Comment', { exact: true }).fill('Explain the selection');
  await page.getByRole('dialog').getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.locator('#threads').getByText('Explain the selection', { exact: true })).toBeVisible();
  const quote = (await lastRequest()).quote;
  expect(quote.exact).toBe('**bold 😀** and `code`'); expect(quote.end - quote.start).toBe(quote.exact.length);
  expect(quote.sentence).toBeUndefined();
  expect(await page.locator('#document script').count()).toBe(0);
  await page.evaluate(() => {
    const range = document.createRange(); range.selectNodeContents(document.querySelector('.brand')!);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.getByLabel('Message', { exact: true }).fill('General after outside selection');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('log').getByText('General after outside selection', { exact: true })).toBeVisible();
  expect((await lastRequest()).quote).toBeUndefined();
});

test('file replacement preserves draft and focus; ambiguous or missing passages preserve threads', async ({ page }) => {
  const repeated = 'prefix '.repeat(7) + 'repeat' + ' suffix'.repeat(7);
  const a = await f.register('a.md', '# Before\n\n' + repeated);
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('repeat');
  await select(page, 'repeat');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('What does this mean?');
  await page.getByRole('dialog').getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.locator('#threads').getByText('What does this mean?', { exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Unfinished draft');
  const replacement = join(f.directory, 'replace.md');
  await writeFile(replacement, '# After\n\n' + repeated + '\n\n' + repeated);
  await rename(replacement, join(f.directory, 'a.md'));
  await expect(page.locator('#document h1')).toHaveText('After');
  await expect(page.locator('#threads').getByText('Multiple matching passages', { exact: true })).toBeVisible();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Unfinished draft');
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused();
  await unlink(join(f.directory, 'a.md'));
  await expect(page.getByTestId('document-error')).toContainText('unavailable');
  await expect(page.locator('#threads').getByText('What does this mean?', { exact: true })).toBeVisible();
});


test('file refresh preserves the captured passage in an unsent question', async ({ page }) => {
  const a = await f.register('a.md', '# Before\n\nTarget passage.\n');
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('Target passage.');
  await select(page, 'Target passage.');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Please rewrite this selected passage');
  await writeFile(join(f.directory, 'a.md'), '# After\n\nReplacement passage.\n');
  await expect(page.locator('#document h1')).toHaveText('After');
  await expect(page.getByTestId('selection-preview')).toContainText('Target passage.');
  await expect(page.getByTestId('selection-preview')).toContainText('Passage changed');
  await expect(page.getByLabel('Comment', { exact: true })).toBeFocused();
  await page.getByRole('dialog').getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.locator('#threads').getByText('Please rewrite this selected passage', { exact: true })).toBeVisible();
  const request = await lastRequest();
  expect(request.quote.exact).toBe('Target passage.');
  expect(request.quote.sentence).toBeUndefined();
  expect((await state()).threads[request.threadId].messages[0].selections[0].quote).toEqual(request.quote);
});


test('a delayed title save preserves newer unsaved typing', async ({ page }) => {
  const a = await f.register();
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page).toHaveTitle('First heading');
  let release = () => {}, saved = () => {};
  const holdResponse = new Promise<void>(resolve => { release = resolve; });
  const serverSaved = new Promise<void>(resolve => { saved = resolve; });
  await page.route(`**/api/documents/${a.id}/title`, async route => {
    const response = await route.fetch();
    saved(); await holdResponse; await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'Edit document name' }).click();
    await page.getByLabel('Document name', { exact: true }).fill('First saved title');
    await page.getByLabel('Document name', { exact: true }).press('Enter');
    await serverSaved;
    await page.getByLabel('Document name', { exact: true }).fill('Second unsaved title');
    const response = page.waitForResponse(`**/api/documents/${a.id}/title`);
    release(); await (await response).finished();
    await expect(page.getByLabel('Document name', { exact: true })).toHaveValue('Second unsaved title');
    await page.getByLabel('Document name', { exact: true }).press('Enter');
    await expect(page).toHaveTitle('Second unsaved title');
  } finally { release(); }
});


test('partial replies render Markdown live without losing a follow-up draft or executing HTML', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Stream the answer');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  const request = await lastRequest();
  await f.agent(`/agent/requests/${request.id}/claim`, {});
  const route = { requestId: request.id, documentId: doc.id, threadId: request.threadId };
  const markers = await (await f.agent('/agent/streams', route)).json();
  const emit = (index: number, delta: string, final = false) => f.agent('/agent/stream-events', { ownerKey: `claude-${f.owner.sessionId}`, messageId: 'message', turnId: 'turn', index, delta, final });
  await page.getByLabel('Message', { exact: true }).fill('Keep this draft');
  await emit(0, markers.prefix + '**First** <img src=x onerror=alert(1)>');
  await expect(page.locator('#threads').getByText('First <img src=x onerror=alert(1)>', { exact: true })).toBeVisible();
  await expect(page.locator('#threads img')).toHaveCount(0);
  await expect(page.locator('#threads .message.agent strong')).toHaveText('First');
  expect((await state()).requests[request.id].status).toBe('claimed');
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator(`[data-thread-id="${request.threadId}"]`).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep this draft');
  await page.reload();
  await expect(page.locator('#threads').getByText('First <img src=x onerror=alert(1)>', { exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Keep this draft');
  await page.getByLabel('Message', { exact: true }).focus();
  await emit(1, ' second.' + markers.suffix, true);
  await expect(page.locator('#threads').getByText('First <img src=x onerror=alert(1)> second.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep this draft');
  await f.agent('/agent/replies', { ...route, stream: true });
  await expect(page.locator('#threads').getByText('First <img src=x onerror=alert(1)> second.', { exact: true })).toHaveCount(1);
  await expect(page.locator('#threads').getByText('Agent is responding.')).toHaveCount(0);
  expect((await state()).threads[request.threadId].isResolved).toBe(true);
});


test('conversation Markdown renders both roles, keeps heading links local and sanitizes HTML', async ({ page }) => {
  const doc = await f.register('markdown.md', '# Shared heading\n\nDocument stays here.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Please explain **bold** and `code`.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message.user strong')).toHaveText('bold');
  await answer(`# Shared heading

[Jump to reply heading](#shared-heading)

A **bold answer** with \`inline code\`.

- First item
- Second item

| Name | Result |
| --- | --- |
| Parser | Ready |

\`\`\`typescript
const answer = 42;
\`\`\`

<details><summary>Details</summary><p>Safe content.</p><img src="x" onerror="window.__sidecarReplyScriptRan=true"></details>

<script>window.__sidecarReplyScriptRan=true</script>
`);
  const reply = page.locator('.message.agent');
  await expect(page.locator('.message.user strong')).toHaveText('bold');
  await expect(page.locator('.message.user code')).toHaveText('code');
  await expect(reply.locator('strong')).toHaveText('bold answer');
  await expect(reply.locator('code.language-typescript')).toContainText('const answer = 42;');
  await expect(reply.locator('table')).toContainText('Parser');
  await expect(reply).toContainText('Second item');
  await expect(reply.locator('script, [onerror]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__sidecarReplyScriptRan)).toBeUndefined();
  const id = await reply.getByRole('heading', { name: 'Shared heading' }).getAttribute('id');
  expect(id).toMatch(/^message-.+-shared-heading$/);
  await page.evaluate(() => {
    (window as any).__lastScrollTarget = '';
    Element.prototype.scrollIntoView = function () { (window as any).__lastScrollTarget = this.id; };
  });
  await reply.getByRole('link', { name: 'Jump to reply heading' }).click();
  expect(await page.evaluate(() => (window as any).__lastScrollTarget)).toBe(id);
  await expect(page.locator('#document h1')).toHaveAttribute('id', 'shared-heading');
  await page.reload();
  await expect(reply.locator('strong')).toHaveText('bold answer');
  await expect(reply.locator('script, [onerror]')).toHaveCount(0);
});

// These catch losing the selected quote on focus, failed-send data loss, and broken thread navigation.
test('floating comments retain their highlight, retry safely, and reopen the saved thread', async ({ page }) => {
  const a = await f.register('a.md', '# Selection\n\nAlpha **bold 😀** and `code` omega.');
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('bold 😀');
  await select(page, 'bold 😀 and code');
  const comment = page.getByRole('button', { name: 'Comment', exact: true });
  await expect(comment).toBeVisible();
  await comment.click();
  const composer = page.getByRole('dialog', { name: 'Comment on selection' });
  await expect(composer).toBeVisible();
  await expect(composer.getByLabel('Comment', { exact: true })).toBeFocused();
  await composer.getByLabel('Comment', { exact: true }).fill('Explain this passage');
  expect((await page.locator('#document mark').allTextContents()).join('')).toBe('bold 😀 and code');
  await page.route('**/api/questions', route => route.fulfill({ status: 503, json: { error: 'Try again' } }), { times: 1 });
  await composer.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(composer.getByRole('alert')).toHaveText('Try again');
  await expect(composer.getByLabel('Comment', { exact: true })).toHaveValue('Explain this passage');
  await composer.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(composer).toHaveCount(0);
  await expect(page.locator('#threads').getByText('Explain this passage', { exact: true })).toBeVisible();
  const request = await lastRequest();
  expect(request.quote.exact).toBe('**bold 😀** and `code`');
  expect(Object.keys((await state()).requests)).toHaveLength(1);
  await answer('This stays in the original conversation.');
  await page.reload();
  const highlight = page.locator('#document mark').first();
  await expect(highlight).toHaveAttribute('role', 'button');
  await expect(page.locator('#document').getByRole('button', { name: 'bold 😀', exact: true })).toBeVisible();
  await highlight.click();
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', request.threadId);
  await expect(page.getByRole('button', { name: 'Threads', exact: true })).toBeFocused();
  await expect(page.locator('#threads').getByText('This stays in the original conversation.', { exact: true })).toBeVisible();
  await highlight.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', request.threadId);
  await expect(page.getByRole('button', { name: 'Threads', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await expect(page.locator(`[data-thread-id="${request.threadId}"]`)).toHaveCount(0);
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator(`[data-thread-id="${request.threadId}"]`).click();
  await expect(page.getByRole('button', { name: 'Reopen thread', exact: true })).toBeVisible();
});

test('composer stays in a narrow viewport and cancels without submitting', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 500 });
  const a = await f.register('a.md', '# Long document\n\n' + 'A paragraph with room to scroll.\n\n'.repeat(20) + 'Final selected passage.');
  await page.goto(`${f.url}/?document=${a.id}`);
  await page.locator('#document').getByText('Final selected passage.', { exact: true }).scrollIntoViewIfNeeded();
  await select(page, 'Final selected passage.');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const composer = page.getByRole('dialog', { name: 'Comment on selection' });
  await composer.getByLabel('Comment', { exact: true }).fill('Unsent comment');
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 500 });
    await expect(async () => {
      const box = (await composer.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y).toBeGreaterThanOrEqual(0); expect(box.y + box.height).toBeLessThanOrEqual(500);
    }).toPass();
  }
  await page.keyboard.press('Escape');
  await expect(composer).toHaveCount(0);
  expect(Object.keys((await state()).requests)).toHaveLength(0);
  await expect(page.locator('#document mark')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await page.getByLabel('Message', { exact: true }).fill('A general question');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('#threads').getByText('A general question', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  expect((await lastRequest()).quote).toBeUndefined();
});

// Clicking a link's annotation must open its thread, not follow the underlying URL.
for (const kind of ['External', 'Padded code', 'Markdown line']) test(`${kind} link highlights stay in the viewer and overlapping threads can each be opened`, async ({ page, context }) => {
  const root = await filesWorkspace({ 'source.ts': 'export const value = 1;\n', 'README.md': '# Reference\n' });
  const href = kind === 'Markdown line' ? `${root}/README.md:1` : kind === 'Padded code' ? ` ${root}/source.ts:1 ` : 'https://example.com';
  const a = await f.register('a.md', `# Links\n\nRead [the docs](${href}) carefully.`);
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('the docs');
  await select(page, 'the docs');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('First question');
  await page.getByRole('dialog').getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.locator('#threads').getByText('First question', { exact: true })).toBeVisible();
  const first = await lastRequest();
  await page.locator('#document mark').click();
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', first.threadId);
  expect(page.url()).toContain(f.url);
  const second = await (await f.view('/api/questions', { documentId: a.id, text: 'Second question', clientMessageId: 'second', quote: { ...first.quote, exact: 'docs', prefix: first.quote.prefix + '[the ', start: first.quote.start + 5, end: first.quote.start + 9, suffix: (first.quote.exact.slice(first.quote.exact.indexOf('docs') + 4) + first.quote.suffix).slice(0, 32) } })).json();
  await expect(page.locator('#document mark').filter({ hasText: /^docs$/ })).toBeVisible();
  for (const [text, id] of [['First question', first.threadId], ['Second question', second.threadId]]) {
    await page.locator('#document mark').filter({ hasText: /^docs$/ }).click();
    await page.getByRole('button', { name: `Unnamed ${text}`, exact: true }).click();
    await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', id);
  }
  await page.reload();
  await page.locator('#document mark').filter({ hasText: /^docs$/ }).click();
  await expect(page.getByRole('button', { name: 'Unnamed First question', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unnamed Second question', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: /^File:/ })).toHaveCount(0);
  expect(context.pages()).toHaveLength(1);
});

// Floating annotation controls must preserve reading position and the current conversation draft.
test('opening and closing a passage composer preserves page layout and the general draft', async ({ page }) => {
  const a = await f.register('a.md', '# Stable layout\n\n' + 'Surrounding paragraph.\n\n'.repeat(15) + 'Selected passage stays in place.');
  for (const width of [900, 375]) {
    await page.setViewportSize({ width, height: 600 });
    await page.goto(`${f.url}/?document=${a.id}`);
    if (width < 850) await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
    const general = page.locator('#threads');
    await general.getByLabel('Message', { exact: true }).fill('Keep this general draft');
    if (width < 850) await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
    await page.locator('#document p').last().scrollIntoViewIfNeeded();
    const layout = () => page.evaluate(() => ({
      scrollY: document.querySelector('.canvas')!.scrollTop,
      height: document.documentElement.scrollHeight,
      passage: document.querySelector('#document p:last-child')!.getBoundingClientRect().top,
      threads: document.querySelector('#threads')!.getBoundingClientRect().top,
    }));
    const before = await layout();
    await select(page, 'Selected passage stays in place.');
    await expect.poll(layout).toEqual(before);
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    const popup = page.getByRole('dialog', { name: 'Comment on selection' });
    await expect(popup).toBeVisible();
    await expect.poll(layout).toEqual(before);
    await popup.getByRole('textbox').fill('Separate passage draft');
    await popup.getByRole('textbox').press('Escape');
    await expect(popup).toHaveCount(0);
    await expect.poll(layout).toEqual(before);
    await expect(general.getByLabel('Message', { exact: true })).toHaveValue('Keep this general draft');
    expect(Object.keys((await state()).requests)).toHaveLength(0);
  }
});

test('selecting another passage preserves separate drafts and a failed-send retry', async ({ page }) => {
  const a = await f.register('a.md', '# Switch passages\n\nFirst passage.\n\nSecond passage.');
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('First passage.');
  const popup = page.getByRole('dialog', { name: 'Comment on selection' });
  const compose = async (quote: string) => {
    await select(page, quote);
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(popup.getByTestId('selection-preview')).toHaveText(quote);
  };
  await compose('First passage.');
  await popup.getByRole('textbox').fill('First draft');
  await compose('Second passage.');
  await expect(popup.getByRole('textbox')).toHaveValue('');
  await popup.getByRole('textbox').fill('Second draft');
  await compose('First passage.');
  await expect(popup.getByRole('textbox')).toHaveValue('First draft');
  // The server saved the request, but its response was lost. Switching passages
  // must preserve the idempotency key as well as the text when the user retries.
  await page.route('**/api/questions', async route => {
    await route.fetch();
    await route.fulfill({ status: 503, json: { error: 'Response lost; retry' } });
  }, { times: 1 });
  await popup.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(popup.getByRole('alert')).toHaveText('Response lost; retry');
  await compose('Second passage.');
  await expect(popup.getByRole('textbox')).toHaveValue('Second draft');
  await compose('First passage.');
  await expect(popup.getByRole('textbox')).toHaveValue('First draft');
  await popup.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(popup).toHaveCount(0);
  expect(Object.keys((await state()).requests)).toHaveLength(1);
  expect((await lastRequest()).quote.exact).toBe('First passage.');
});


test('outside clicks dismiss only empty comments and preserve the clicked focus target', async ({ page }) => {
  const a = await f.register('a.md', '# Outside clicks\n\nSelected passage.');
  await page.goto(`${f.url}/?document=${a.id}`);
  await expect(page.locator('#document')).toContainText('Selected passage.');
  const popup = page.getByRole('dialog', { name: 'Comment on selection' });
  const title = page.getByRole('button', { name: 'Edit document name' });
  const compose = async () => {
    await select(page, 'Selected passage.');
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(popup).toBeVisible();
  };
  await compose();
  await popup.getByTestId('selection-preview').click();
  await expect(popup).toBeVisible();
  await title.click();
  await expect(popup).toHaveCount(0);
  await expect(page.getByLabel('Document name', { exact: true })).toBeFocused();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await compose();
  await popup.getByRole('textbox').fill('Keep my draft');
  await title.click();
  await expect(popup).toBeVisible();
  await expect(popup.getByRole('textbox')).toHaveValue('Keep my draft');
  await expect(page.getByLabel('Document name', { exact: true })).toBeFocused();
  await popup.getByRole('textbox').fill(' \n\t ');
  await title.click();
  await expect(popup).toHaveCount(0);
  await expect(page.getByLabel('Document name', { exact: true })).toBeFocused();
  await compose();
  await expect(popup.getByRole('textbox')).toHaveValue('');
  expect(Object.keys((await state()).requests)).toHaveLength(0);
});


test('C opens the selected comment without intercepting typing, copy shortcuts, or composition', async ({ page }) => {
  const a = await f.register('a.md', '# Comment shortcut\n\nSelected passage.');
  await page.goto(`${f.url}/?document=${a.id}`);
  const article = page.locator('#document');
  const popup = page.getByRole('dialog', { name: 'Comment on selection' });
  await expect(article).toContainText('Selected passage.');
  await article.focus();
  await page.keyboard.press('c');
  await expect(popup).toHaveCount(0);
  await select(page, 'Selected passage.');
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true });
    document.getElementById('document')!.dispatchEvent(event);
    return { text: data.getData('text/plain'), handled: event.defaultPrevented };
  });
  expect(copied).toEqual({ text: 'Selected passage.', handled: true });
  for (const key of ['Control+c', 'Meta+c', 'Alt+c']) await page.keyboard.press(key);
  await article.dispatchEvent('keydown', { key: 'c', isComposing: true });
  await expect(popup).toHaveCount(0);
  const title = page.getByRole('button', { name: 'Edit document name' });
  await title.click();
  await page.getByLabel('Document name', { exact: true }).fill(''); await page.getByLabel('Document name', { exact: true }).press('c');
  await expect(page.getByLabel('Document name', { exact: true })).toHaveValue('c');
  const question = page.getByLabel('Message', { exact: true });
  await question.fill(''); await question.press('c');
  await expect(question).toHaveValue('c');
  await expect(popup).toHaveCount(0);
  await article.focus();
  await select(page, 'Selected passage.');
  await page.keyboard.press('c');
  await expect(popup).toBeVisible();
  await expect(popup.getByTestId('selection-preview')).toHaveText('Selected passage.');
  await expect(popup.getByRole('textbox')).toBeFocused();
  await expect(popup.getByRole('textbox')).toHaveValue('');
  await page.keyboard.press('c');
  await expect(popup.getByRole('textbox')).toHaveValue('c');
  await page.keyboard.press('Escape');
  expect(Object.keys((await state()).requests)).toHaveLength(0);
});


test('sidebar filters, preserves per-thread drafts, and keeps background replies in their own thread', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(page.getByRole('heading', { name: 'Unnamed', exact: true })).toBeVisible();
  await message.fill('Explain the document'); await message.press('Enter'); await expect(message).toHaveValue('');
  const first = await lastRequest();
  await answer('First reply');
  await f.agent(`/agent/threads/${first.threadId}/title`, { title: 'Document overview' });
  await expect(page.getByRole('heading', { name: 'Document overview' })).toBeVisible();
  await message.fill('Draft in the first conversation');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await message.fill('Question in a different thread'); await message.press('Enter'); await expect(message).toHaveValue('');
  const second = await lastRequest(); expect(second.threadId).not.toBe(first.threadId);
  await message.fill('Keep second draft');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.locator(`[data-thread-id="${first.threadId}"]`).click();
  await expect(message).toHaveValue('Draft in the first conversation');
  await answer('Background reply to the second thread');
  await expect(page.getByRole('heading', { name: 'Document overview' })).toBeVisible();
  await expect(message).toHaveValue('Draft in the first conversation');
  await expect(page.locator('#threads')).not.toContainText('Background reply');
  await page.getByRole('button', { name: 'Resolve thread' }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await expect(page.getByLabel('Thread status')).toBeFocused();
  await expect(page.locator(`[data-thread-id="${first.threadId}"]`)).toHaveCount(0);
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator(`[data-thread-id="${first.threadId}"]`).click();
  await page.getByRole('button', { name: 'Reopen thread' }).click();
  await expect(message).toHaveValue('Draft in the first conversation');
  await page.getByRole('button', { name: 'Resolve thread' }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator(`[data-thread-id="${first.threadId}"]`).click();
  await page.getByRole('button', { name: 'Reopen thread' }).click();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.getByText('No resolved threads.', { exact: true })).toBeVisible();
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Unresolved', exact: true }).click();
  await expect(page.locator('[data-thread-id]').first()).toHaveAttribute('data-thread-id', second.threadId);
  await page.locator(`[data-thread-id="${second.threadId}"]`).click();
  await expect(message).toHaveValue('Keep second draft');
  await expect(page.locator('#threads')).toContainText('Background reply to the second thread');
});

test('composers grow, preserve Shift+Enter and IME, and submit with Enter', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(message).toBeVisible();
  const height = (await message.boundingBox())!.height;
  await message.fill('One'); await message.press('Shift+Enter'); await message.pressSequentially('Two');
  await expect(message).toHaveValue('One\nTwo');
  await message.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  expect(Object.keys((await state()).requests)).toHaveLength(0);
  await message.fill(Array.from({length: 16}, (_, i) => `Line ${i}`).join('\n'));
  const grown = (await message.boundingBox())!.height;
  expect(grown).toBeGreaterThan(height); expect(grown).toBeLessThanOrEqual(240);
  await message.press('Enter'); await expect(message).toHaveValue('');
  expect(Object.keys((await state()).requests)).toHaveLength(1);
  expect((await message.boundingBox())!.height).toBe(height);
  await select(page, 'Hello world.'); await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const comment = page.getByRole('dialog').getByLabel('Comment', { exact: true });
  await comment.fill('Explain'); await comment.press('Shift+Enter'); await comment.pressSequentially('this');
  await expect(comment).toHaveValue('Explain\nthis'); await comment.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await lastRequest()).quote.exact).toBe('Hello **world**.');
});


test('inline title cancellation, blur saving and failed-save recovery preserve user input', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const pencil = page.getByRole('button', { name: 'Edit document name', exact: true });
  const title = page.getByLabel('Document name', { exact: true });
  await pencil.click(); await title.fill('Cancel this'); await title.press('Escape');
  await expect(page).toHaveTitle('First heading'); await expect(pencil).toBeFocused();
  await pencil.click(); await title.fill('Saved on blur');
  await page.getByLabel('Message', { exact: true }).click();
  await expect(page).toHaveTitle('Saved on blur');
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused();
  await page.route('**/api/documents/*/title', route => route.fulfill({ status: 503, json: { error: 'Save failed' } }), { times: 1 });
  await pencil.click(); await title.fill('Retry this name'); await title.press('Enter');
  await expect(title).toHaveValue('Retry this name'); await expect(page.getByRole('alert')).toHaveText('Save failed');
  await title.press('Enter'); await expect(page).toHaveTitle('Retry this name'); await expect(pencil).toBeFocused();
});

test('thread list restores reading positions and follows latest replies only from the bottom', async ({ page }) => {
  const doc = await f.register();
  const addReply = async (text: string, threadId?: string) => {
    const request = await (await f.view('/api/questions', { documentId: doc.id, threadId, text, clientMessageId: randomUUID() })).json();
    await answer(`${text}\n\n` + 'A detailed explanation.\n\n'.repeat(40));
    return request.threadId;
  };
  const first = await addReply('First discussion'), second = await addReply('Second discussion');
  await page.addInitScript(id => sessionStorage.setItem(`sidecar-thread:${id}`, 'list'), doc.id);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const log = page.getByRole('log');
  const open = (id: string) => page.locator(`[data-thread-id="${id}"]`).click();
  const back = () => page.getByRole('button', { name: 'Threads', exact: true }).click();
  const expectBottom = async () => {
    await expect.poll(() => log.evaluate(node => node.scrollTop)).toBeGreaterThan(100);
    await expect.poll(() => log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThan(2);
  };
  await open(first); await expectBottom();
  await log.evaluate(node => { node.scrollTop = 230; node.dispatchEvent(new Event('scroll')); });
  await back(); await open(second); await expectBottom();
  await log.evaluate(node => { node.scrollTop = 410; node.dispatchEvent(new Event('scroll')); });
  await back();
  await addReply('New reply while reading older messages', first);
  await open(first);
  await expect.poll(() => log.evaluate(node => node.scrollTop)).toBe(230);
  await log.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await back();
  await addReply('New reply while following the bottom', first);
  await open(first); await expectBottom();
  await back(); await open(second);
  await expect.poll(() => log.evaluate(node => node.scrollTop)).toBe(410);
});

test('thread creation retry and conversation scroll survive switching', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Long answer please'); await message.press('Enter'); await expect(message).toHaveValue('');
  const first = await lastRequest(); await answer('A detailed explanation.\n'.repeat(100));
  const log = page.getByRole('log');
  await expect(log).toContainText('A detailed explanation.');
  await log.evaluate(el => { el.scrollTop = 230; el.dispatchEvent(new Event('scroll')); });
  const position = await log.evaluate(el => el.scrollTop);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  const before = Object.keys((await state()).threads).length;
  await page.route('**/api/threads', async route => { await route.fetch(); await route.fulfill({ status: 503, json: { error: 'Response lost' } }); }, { times: 1 });
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Response lost');
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(message).toBeVisible();
  expect(Object.keys((await state()).threads)).toHaveLength(before + 1);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.locator(`[data-thread-id="${first.threadId}"]`).click();
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBe(position);
});

test('a delayed send preserves a newer draft after leaving and reopening its thread', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  let release = () => {}, accepted = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const saved = new Promise<void>(resolve => { accepted = resolve; });
  await page.route('**/api/questions', async route => {
    const response = await route.fetch(); accepted(); await held; await route.fulfill({ response });
  }, { times: 1 });
  try {
    await expect(page.locator('#document')).toContainText('Hello world.');
    await select(page, 'Hello');
    await message.fill('First question'); await message.press('Enter'); await saved;
    const request = await lastRequest();
    await page.getByRole('button', { name: 'Threads', exact: true }).click();
    await page.locator(`[data-thread-id="${request.threadId}"]`).click();
    await select(page, 'world.');
    await message.fill('Keep this newer draft');
    const response = page.waitForResponse('**/api/questions'); release(); await (await response).finished();
    await page.getByRole('button', { name: 'Threads', exact: true }).click();
    await page.locator(`[data-thread-id="${request.threadId}"]`).click();
    await expect(message).toHaveValue('Keep this newer draft');
    await expect(page.locator('.draft-selection')).toContainText('**world**.');
    expect((await state()).requests[request.id].quote.exact).toBe('Hello');
    expect(Object.keys((await state()).requests)).toHaveLength(1);
  } finally { release(); }
});

test('a delayed title save leaves focus in the message composer', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  const title = page.getByLabel('Document name', { exact: true });
  let release = () => {}, accepted = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const saved = new Promise<void>(resolve => { accepted = resolve; });
  await page.route('**/api/documents/*/title', async route => {
    const response = await route.fetch(); accepted(); await held; await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'Edit document name' }).click();
    await title.fill('Saved title'); await title.press('Enter'); await saved;
    await message.fill('Continue this message');
    const response = page.waitForResponse('**/api/documents/*/title'); release(); await (await response).finished();
    await expect(title).toHaveCount(0);
    await expect(message).toBeFocused(); await expect(message).toHaveValue('Continue this message');
  } finally { release(); }
});

test('a newer title committed on blur is saved after the pending title request', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const title = page.getByLabel('Document name', { exact: true });
  let release = () => {}, accepted = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const saved = new Promise<void>(resolve => { accepted = resolve; });
  await page.route('**/api/documents/*/title', async route => {
    const response = await route.fetch(); accepted(); await held; await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'Edit document name' }).click();
    await title.fill('First title'); await title.press('Enter'); await saved;
    await title.fill('Latest title'); await page.getByLabel('Message', { exact: true }).click();
    const response = page.waitForResponse('**/api/documents/*/title'); release(); await (await response).finished();
    await expect(page).toHaveTitle('Latest title');
    await expect(title).toHaveCount(0); await expect(page.getByLabel('Message', { exact: true })).toBeFocused();
    expect((await state()).documents[doc.id].title).toBe('Latest title');
  } finally { release(); }
});

test('a delayed create response preserves messages already received through live updates', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  let release = () => {}, accepted = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const saved = new Promise<void>(resolve => { accepted = resolve; });
  let threadId = '';
  await page.route('**/api/threads', async route => {
    const response = await route.fetch(); threadId = (await response.json()).id;
    accepted(); await held; await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'New conversation' }).click(); await saved;
    await page.locator(`[data-thread-id="${threadId}"]`).click();
    const message = page.getByLabel('Message', { exact: true });
    await message.fill('Sent before create response'); await message.press('Enter'); await expect(message).toHaveValue('');
    await expect(page.getByRole('log')).toContainText('Sent before create response');
    const response = page.waitForResponse('**/api/threads'); release(); await (await response).finished();
    await expect(page.getByRole('log')).toContainText('Sent before create response');
  } finally { release(); }
});

test('one header status follows native activity across documents without repeating queue messages', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register(), other = await f.register('other.md');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const status = page.getByRole('status', { name: 'Agent status', exact: true });
  const signal = (event: string) => f.agent('/agent/lifecycle', { ownerKey: `claude-${f.owner.sessionId}`, event });
  await expect(status).toHaveText('Claude · Unknown');
  const dot = status.locator('.agent-dot');
  const indicator = status.locator('.agent-indicator');
  await indicator.hover();
  await expect(page.getByText('Status: Unknown', { exact: true })).toBeVisible();
  await expect(page.getByText('Status: Unknown', { exact: true })).toHaveText('Status: Unknown');
  await page.mouse.move(0, 0);
  await expect(page.getByText('Status: Unknown', { exact: true })).toBeHidden();
  await indicator.focus();
  await expect(page.getByText('Status: Unknown', { exact: true })).toBeVisible();
  await indicator.press('Escape');
  await expect(page.getByText('Status: Unknown', { exact: true })).toBeHidden();
  await indicator.press('Tab');
  await expect(dot).toHaveAttribute('data-activity', 'unknown');
  await signal('agent-busy'); await expect(status).toHaveText('Claude · Busy');
  await expect(dot).toHaveAttribute('data-activity', 'busy');
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('First question'); await message.press('Enter'); await expect(message).toHaveValue('');
  const first = await lastRequest();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await message.fill('Second question'); await message.press('Enter'); await expect(message).toHaveValue('');
  await expect(status).toHaveText('Claude · Busy · 2 queued');
  await expect(page.locator('#threads')).not.toContainText('Queued; waiting for agent.');
  await f.agent(`/agent/requests/${first.id}/claim`, {});
  await expect(status).toHaveText('Claude · Busy · 1 queued');
  await signal('compaction-started'); await expect(status).toHaveText('Claude · Compacting · 1 queued');
  await expect(dot).toHaveAttribute('data-activity', 'compacting');
  await expect(dot).not.toHaveCSS('box-shadow', 'none');
  await signal('compaction-completed'); await expect(status).toHaveText('Claude · Busy · 1 queued');
  await page.getByLabel('Documents', { exact: true }).selectOption(other.id);
  await expect(status).toHaveText('Claude · Busy · 1 queued');
  await f.agent('/agent/replies', { requestId: first.id, documentId: doc.id, threadId: first.threadId, text: 'First answer' });
  await answer('Second answer');
  await expect(status).toHaveText('Claude · Busy');
  await signal('agent-idle'); await expect(status).toHaveText('Claude · Idle');
  await expect(dot).toHaveAttribute('data-activity', 'idle');
  await signal('agent-waiting'); await expect(status).toHaveText('Claude · Waiting for input');
  await expect(dot).toHaveAttribute('data-activity', 'waiting');
  await signal('agent-disconnected'); await expect(status).toHaveText('Claude · Disconnected');
  await expect(dot).toHaveAttribute('data-activity', 'disconnected');
});

test('delivered messages show Working while later inputs stay in the queue', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('First question'); await message.press('Enter'); await expect(message).toHaveValue('');
  const first = await lastRequest();
  const firstStatus = page.locator('.message.user').filter({ hasText: 'First question' }).getByRole('status');
  const queue = page.getByRole('region', { name: 'Queued messages', exact: true });
  await expect(queue).toContainText('First question');
  await expect(firstStatus).toHaveCount(0);
  await f.agent(`/agent/requests/${first.id}/claim`, {});
  await message.fill('Follow-up question'); await message.press('Enter'); await expect(message).toHaveValue('');
  const second = await lastRequest();
  const secondStatus = page.locator('.message.user').filter({ hasText: 'Follow-up question' }).getByRole('status');
  await expect(firstStatus).toHaveText('Working…');
  await expect(queue).toContainText('Follow-up question');
  await expect(secondStatus).toHaveCount(0);
  await f.agent('/agent/lifecycle', { ownerKey: `claude-${f.owner.sessionId}`, event: 'compaction-started' });
  await expect(firstStatus).toHaveText('Compacting…');
  await expect(queue).toContainText('Follow-up question');
  await expect(secondStatus).toHaveCount(0);
  await page.reload();
  await expect(firstStatus).toHaveText('Compacting…');
  await f.agent('/agent/lifecycle', { ownerKey: `claude-${f.owner.sessionId}`, event: 'compaction-completed' });
  await expect(firstStatus).toHaveText('Working…');
  await page.reload();
  await expect(firstStatus).toHaveText('Working…');
  await expect(queue).toContainText('Follow-up question');
  const markers = await (await f.agent('/agent/streams', { requestId: first.id, documentId: doc.id, threadId: first.threadId })).json();
  await f.agent('/agent/stream-events', { ownerKey: `claude-${f.owner.sessionId}`, messageId: 'status-reply', turnId: 'status-turn', index: 0, delta: markers.prefix + 'First answer', final: false });
  await expect(page.getByRole('log')).toContainText('First answer');
  await expect(firstStatus).toHaveCount(0);
  await expect(queue).toContainText('Follow-up question');
  await page.reload();
  await expect(firstStatus).toHaveCount(0);
  await expect(queue).toContainText('Follow-up question');
  await f.agent('/agent/replies', { requestId: first.id, documentId: doc.id, threadId: first.threadId, text: 'First answer' });
  await expect(page.getByRole('log')).toContainText('First answer');
  await expect(firstStatus).toHaveCount(0);
  await expect(queue).toContainText('Follow-up question');
  await f.agent(`/agent/requests/${second.id}/claim`, {});
  await expect(secondStatus).toHaveText('Working…');
  await f.agent('/agent/replies', { requestId: second.id, documentId: doc.id, threadId: second.threadId, text: 'Second answer' });
  await expect(page.getByRole('log')).toContainText('Second answer');
  await expect(page.getByRole('log').getByRole('status')).toHaveCount(0);
});

test('thread previews show unread dots and active-request spinners independently', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('First question'); await message.press('Enter'); await expect(message).toHaveValue('');
  const first = await lastRequest();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  const row = page.locator(`[data-thread-id="${first.threadId}"]`);
  const unread = row.getByLabel('Unread reply', { exact: true });
  const progress = row.getByLabel('In progress', { exact: true });
  const queued = row.getByLabel('Queued', { exact: true });
  await expect(progress).toHaveCount(0); await expect(unread).toHaveCount(0); await expect(queued).toBeVisible();
  await f.agent(`/agent/requests/${first.id}/claim`, {});
  const second = await (await f.view('/api/questions', { documentId: doc.id, threadId: first.threadId, text: 'Follow-up question', clientMessageId: 'after-delivery' })).json();
  await expect(progress).toBeVisible(); await expect(unread).toHaveCount(0); await expect(queued).toHaveCount(0);
  await f.agent('/agent/replies', { requestId: first.id, documentId: doc.id, threadId: first.threadId, text: 'First answer' });
  await expect(unread).toBeVisible(); await expect(progress).toHaveCount(0); await expect(queued).toBeVisible();
  await f.agent(`/agent/requests/${second.id}/claim`, {});
  await expect(progress).toBeVisible(); await expect(unread).toBeVisible();
  await expect(row.locator('.preview-line').getByLabel('Unread reply')).toBeVisible();
  await expect(row.locator('.preview-line').getByLabel('In progress')).toBeVisible();
  await page.reload(); await expect(unread).toBeVisible(); await expect(progress).toBeVisible();
  await row.click(); await expect(page.getByRole('log')).toContainText('First answer');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(unread).toHaveCount(0); await expect(progress).toBeVisible();
  await page.reload(); await expect(unread).toHaveCount(0);
  await f.agent('/agent/replies', { requestId: second.id, documentId: doc.id, threadId: second.threadId, text: 'Second answer' });
  await expect(unread).toBeVisible(); await expect(progress).toHaveCount(0);
  await row.click(); await expect(page.getByRole('log')).toContainText('Second answer');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(unread).toHaveCount(0);
});

test('document tab title counts unread threads rather than messages and clears when read', async ({ page }) => {
  const doc = await f.register('unread.md', '# Unread count'), other = await f.register('other.md', '# Other document');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  const ids: string[] = [];
  for (const index of [1, 2, 3]) {
    const request = await (await f.view('/api/questions', { documentId: doc.id, clientMessageId: randomUUID(), text: `Question ${index}` })).json();
    ids.push(request.threadId);
    await answer(`Answer ${index}`);
    await expect(page).toHaveTitle(`(${index}) Unread count`);
  }
  await f.view('/api/questions', { documentId: doc.id, threadId: ids[0], clientMessageId: randomUUID(), text: 'Another question in the same thread' });
  await answer('Another answer');
  await expect(page).toHaveTitle('(3) Unread count');
  await f.view('/api/questions', { documentId: other.id, clientMessageId: randomUUID(), text: 'Another document' });
  await answer('An unrelated reply');
  await expect(page).toHaveTitle('(3) Unread count');
  await page.reload(); await expect(page).toHaveTitle('(3) Unread count');
  await page.getByRole('button', { name: 'Edit document name' }).click();
  await page.getByLabel('Document name', { exact: true }).fill('Renamed review');
  await page.getByLabel('Document name', { exact: true }).press('Enter');
  await expect(page).toHaveTitle('(3) Renamed review');
  for (const [index, id] of ids.entries()) {
    await page.locator(`[data-thread-id="${id}"]`).click();
    await expect(page.getByRole('log')).toContainText('Answer');
    await expect(page).toHaveTitle(index === 2 ? 'Renamed review' : `(${2 - index}) Renamed review`);
    if (index !== 2) await page.getByRole('button', { name: 'Threads', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await f.view('/api/questions', { documentId: doc.id, threadId: ids[2], clientMessageId: randomUUID(), text: 'While hidden' });
  await answer('A hidden-panel reply');
  await expect(page).toHaveTitle('(1) Renamed review');
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect(page.getByRole('log')).toContainText('A hidden-panel reply');
  await expect(page).toHaveTitle('Renamed review');
});

test('read replies persist independently across document tabs', async ({ page, context }) => {
  const a = await f.register(), b = await f.register('b.md', '# Second document');
  const other = await context.newPage();
  await page.goto(`${f.url}/?document=${a.id}`);
  await other.goto(`${f.url}/?document=${b.id}`);
  for (const tab of [page, other]) {
    await tab.bringToFront();
    const message = tab.getByLabel('Message', { exact: true });
    await message.fill('Question'); await message.press('Enter'); await expect(message).toHaveValue('');
    await answer('Read this reply');
    await expect(tab.getByRole('log')).toContainText('Read this reply');
    await tab.getByRole('button', { name: 'Threads', exact: true }).click();
    await expect(tab.getByLabel('Unread reply', { exact: true })).toHaveCount(0);
  }
  for (const tab of [page, other]) {
    await tab.reload();
    await expect(tab.locator('.thread-row')).toHaveCount(1);
    await expect(tab.getByLabel('Unread reply', { exact: true })).toHaveCount(0);
  }
  await other.close();
});

test('clicking away from the quick menu clears its temporary selection', async ({ page }) => {
  const doc = await f.register('a.md', '# Click away\n\nFirst passage.\n\nRoom between passages.\n\nSecond passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('First passage.');
  const comment = page.getByRole('button', { name: 'Comment', exact: true });
  await select(page, 'First passage.');
  await expect(comment).toBeVisible();
  await page.locator('#document').dispatchEvent('mousedown', { detail: 2 });
  await expect(comment).toBeVisible();
  await page.getByRole('button', { name: 'Edit document name' }).click();
  await expect(comment).toHaveCount(0);
  await expect(page.locator('#document mark[data-pending]')).toHaveCount(0);
  await expect(page.getByLabel('Document name', { exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.getElementById('document')!.contains(window.getSelection()?.anchorNode ?? null))).toBe(false);
  await select(page, 'First passage.');
  await expect(comment).toBeVisible();
  await page.locator('#document h1').click();
  await expect(comment).toHaveCount(0);
  await select(page, 'Second passage.');
  await comment.click();
  await expect(page.getByTestId('selection-preview')).toHaveText('Second passage.');
  await page.getByLabel('Comment', { exact: true }).fill('Saved passage question');
  await page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.getByRole('log')).toContainText('Saved passage question');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await select(page, 'First passage.');
  await expect(comment).toBeVisible();
  await page.locator('#document mark[role=button]').click();
  await expect(page.getByRole('log')).toContainText('Saved passage question');
});

test('real drags can partially overlap the previous pending selection', async ({ page }) => {
  const doc = await f.register('a.md', '# Drag selection\n\nAlpha bravo charlie delta echo foxtrot golf.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Alpha bravo');
  async function drag(exact: string, reverse = false) {
    const points = await page.evaluate(exact => {
      const article = document.getElementById('document')!;
      const start = article.textContent!.indexOf(exact), end = start + exact.length;
      function point(offset: number) {
        const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
        let at = 0, node;
        while ((node = walker.nextNode())) {
          const length = node.textContent!.length;
          if (at + length > offset) {
            const range = document.createRange();
            range.setStart(node, offset - at); range.setEnd(node, offset - at + 1);
            const rect = range.getBoundingClientRect();
            return { x: rect.left, y: rect.top + rect.height / 2 };
          }
          at += length;
        }
        throw new Error('Missing offset');
      }
      return [point(start), point(end)];
    }, exact);
    if (reverse) points.reverse();
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    await page.mouse.move(points[1].x, points[1].y, { steps: 8 });
    await page.mouse.up();
    await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
    await expect(page.locator('#document mark[data-pending]')).toHaveText(exact);
  }
  await drag('bravo charlie delta');
  await drag('charlie delta echo');
  await drag('bravo charlie', true);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByTestId('selection-preview')).toHaveText('bravo charlie');
  await page.getByLabel('Comment', { exact: true }).fill('Keep this overlapping draft');
  await drag('charlie delta echo');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveValue('');
  await drag('bravo charlie', true);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveValue('Keep this overlapping draft');
});

test('phone documents fill the reading background while desktop keeps its card', async ({ page }, testInfo) => {
  const doc = await f.register('phone-card.md', '# Room to read\n\nThe document uses the available phone width, with comfortable padding around the text.');
  await f.agent('/agent/documents', { path: doc.path, workspace: f.directory, repoInfo: { display: 'sidecar', branch: 'fix/phone-layout' } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  await expect(article).toContainText('Room to read');
  for (const width of [390, 850]) {
    await page.setViewportSize({ width, height: 844 });
    const layout = await article.evaluate(element => {
      const rect = element.getBoundingClientRect(), canvas = element.closest('.canvas')!;
      const style = getComputedStyle(element), background = getComputedStyle(canvas);
      return { left: rect.left, right: rect.right, top: rect.top, canvasTop: canvas.getBoundingClientRect().top,
        border: style.borderTopWidth, radius: style.borderTopLeftRadius, padding: parseFloat(style.paddingLeft),
        background: background.backgroundColor, cardBackground: style.backgroundColor, grid: background.backgroundImage };
    });
    expect(layout.left).toBe(0); expect(layout.right).toBe(width);
    expect(layout.top).toBe(layout.canvasTop);
    expect(layout.border).toBe('0px'); expect(layout.radius).toBe('0px');
    expect(layout.padding).toBeGreaterThanOrEqual(16);
    expect(layout.background).toBe(layout.cardBackground); expect(layout.grid).toBe('none');
    const badge = (await article.getByText('sidecar', { exact: true }).boundingBox())!;
    const files = (await page.getByRole('button', { name: 'Show files', exact: true }).boundingBox())!;
    expect(badge.x).toBeGreaterThanOrEqual(files.x + files.width);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('phone-document.png') });
  await page.setViewportSize({ width: 1440, height: 900 });
  const desktop = await article.evaluate(element => ({ left: element.getBoundingClientRect().left,
    border: getComputedStyle(element).borderTopWidth, radius: getComputedStyle(element).borderTopLeftRadius }));
  expect(desktop.left).toBeGreaterThan(0); expect(desktop.border).toBe('1px'); expect(desktop.radius).toBe('12px');
});

test('Markdown tables keep readable columns and scroll within documents, chat and file windows', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const markdown = `| Case | Before | After |
| --- | --- | --- |
| Earlier decision prefix | Expanding a summary before adding later summaries could return over 4,000 records. | Count the complete selected result, independent of row order. |
| A cold maintenance pass | Its error stops attempts for the other discovered call IDs. | Roll back that pass, count the attempt, and continue within the same 32-attempt budget. |`;
  const root = await filesWorkspace({ 'table.md': markdown });
  const doc = await f.register('table-review.md', `# Comparison\n\n${markdown}\n\n[Open table](${root}/table.md)`);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  const assertReadable = async (table: import('@playwright/test').Locator, scrolls: boolean) => {
    await expect(table).toBeVisible();
    const layout = await table.evaluate(element => {
      const container = element.parentElement!;
      container.scrollLeft = 60;
      return { minColumn: Math.min(...Array.from(element.querySelectorAll('th')).map(cell => cell.getBoundingClientRect().width)),
        canScroll: container.scrollWidth > container.clientWidth, scrollLeft: container.scrollLeft,
        contained: container.getBoundingClientRect().right <= window.innerWidth };
    });
    expect(layout.minColumn).toBeGreaterThanOrEqual(160);
    expect(layout.contained).toBe(true);
    expect(layout.canScroll).toBe(scrolls);
    if (scrolls) expect(layout.scrollLeft).toBeGreaterThan(0);
    await table.evaluate(element => { element.parentElement!.scrollLeft = 0; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  };
  const documentTable = page.locator('#document table');
  await expect(documentTable).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('phone-table.png') });
  await assertReadable(documentTable, true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await assertReadable(documentTable, false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Show the comparison'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer(markdown);
  await assertReadable(page.locator('.message.agent table'), true);
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await page.getByRole('link', { name: 'Open table', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'File: table.md', exact: true });
  await assertReadable(file.locator('table'), true);
});

test('rich Markdown renders Plannotator code, callouts, tables, math and diagrams safely', async ({ page }) => {
  test.setTimeout(60000);
  const doc = await f.register('rich.md', `# Rich document

> [!NOTE]
> Keep this **important** detail.

:::warning
Check the result.
:::

| Name | Result |
| --- | --- |
| Parser | Ready |

- [x] Checked task
- [ ] Pending task

Inline math $x^2$ and a display formula:

$$
\\frac{a}{b}
$$

\`\`\`typescript
const answer = 42;
\`\`\`

\`\`\`mermaid
flowchart LR
  A[Read] --> B[Ask]
\`\`\`

\`\`\`dot
digraph G { Read -> Ask }
\`\`\`

<details><summary>More detail</summary><p>Safe HTML text.</p><img src="x" onerror="window.__sidecarDocumentScriptRan=true"></details>

<script>window.__sidecarDocumentScriptRan=true</script>
`);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document');
  await expect(article.locator('[data-alert-kind="note"]')).toContainText('Keep this important detail.');
  await expect(article.locator('[data-directive-kind="warning"]')).toContainText('Check the result.');
  await expect(article.locator('table')).toContainText('Parser');
  await expect(article.locator('.katex')).toHaveCount(2);
  await expect(article.locator('code.language-typescript span').first()).toBeVisible();
  await expect(article.locator('[data-diagram-block="mermaid"] [data-diagram-svg] svg').first()).toBeVisible({ timeout: 30000 });
  await expect(article.locator('[data-diagram-block="graphviz"] [data-diagram-svg] svg').first()).toBeVisible({ timeout: 30000 });
  await article.locator('[data-diagram-block="mermaid"]').getByRole('button', { name: 'Expand diagram' }).click();
  const diagram = page.getByRole('dialog', { name: 'Mermaid diagram', exact: true });
  await expect(diagram).toBeVisible();
  const closeBounds = await diagram.getByRole('button', { name: 'Close', exact: true }).boundingBox();
  const headerBounds = await diagram.locator('[data-diagram-popout-chrome]').boundingBox();
  expect(Math.abs(closeBounds!.y + closeBounds!.height / 2 - headerBounds!.y - headerBounds!.height / 2)).toBeLessThan(1);
  await diagram.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(diagram).toHaveCount(0);
  await expect(article.locator('script, [onerror]')).toHaveCount(0);
  expect(await page.evaluate(() => '__sidecarDocumentScriptRan' in window)).toBe(false);
  await select(page, 'important');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByTestId('selection-preview')).toHaveText('> [!NOTE]\n> Keep this **important** detail.'); // alerts are unmappable: whole source lines
});

test('renderer fonts, spacing, images and highlighted code survive reload and file edits', async ({ page }) => {
  const markdown = '# Renderer checks\n\nParagraph with **formatting**.\n\n[Go to code](#code)\n\n## Code\n\n```typescript\nconst selectedValue = 42;\n```\n\n| Key | Value |\n| --- | --- |\n| Cell | Ready |\n\n![Local sample](sample.svg?revision=2#view)\n\n<picture><source srcset="missing.svg" type="image/svg+xml"><img src="sample.svg" alt="Responsive fallback"></picture>\n';
  await writeFile(join(f.directory, 'sample.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="purple"/></svg>');
  const doc = await f.register('styles.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.evaluate(() => document.fonts.ready);
  const heading = page.locator('#document h1');
  await expect(heading).toHaveCSS('font-size', '22px');
  await expect(heading).toHaveCSS('margin-bottom', '16px');
  await expect(heading).toHaveCSS('margin-top', '0px');
  await expect(heading).toHaveCSS('font-family', /Inter Variable/);
  await expect(page.locator('#document p').filter({ hasText: /^Paragraph with formatting\.$/ })).toHaveCSS('line-height', '24.375px');
  await expect(page.locator('#document code')).toHaveCSS('font-family', /Geist Mono Variable/);
  await expect(page.locator('#document code')).toHaveCSS('padding', '16px');
  const emptyIcon = page.locator('.empty-conversation svg');
  await expect(emptyIcon).toHaveCSS('display', 'inline-block');
  const iconBounds = await emptyIcon.boundingBox(), emptyBounds = await page.locator('.empty-conversation').boundingBox();
  expect(Math.abs(iconBounds!.x + iconBounds!.width / 2 - emptyBounds!.x - emptyBounds!.width / 2)).toBeLessThan(1);
  expect(await page.evaluate(() => document.fonts.check('15px "Inter Variable"') && document.fonts.check('13px "Geist Mono Variable"'))).toBe(true);
  const img = page.getByRole('img', { name: 'Local sample', exact: true });
  await img.scrollIntoViewIfNeeded();
  await expect.poll(() => img.evaluate(image => image instanceof HTMLImageElement && image.naturalWidth)).toBe(100);
  const responsive = page.getByRole('img', { name: 'Responsive fallback', exact: true });
  await responsive.scrollIntoViewIfNeeded();
  await expect.poll(() => responsive.evaluate(image => image instanceof HTMLImageElement && image.naturalWidth)).toBe(100);
  await img.click(); await expect(page.getByRole('dialog', { name: 'Local sample' })).toBeVisible();
  await page.keyboard.press('Escape'); await expect(page.getByRole('dialog', { name: 'Local sample' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Go to code' }).click();
  await expect(page.locator('#code')).toBeInViewport();
  await select(page, 'selectedValue');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Explain this value');
  await page.getByLabel('Comment', { exact: true }).press('Enter');
  await expect(page.locator('code .annotation-highlight')).toHaveText('selectedValue');
  await page.reload();
  await expect(page.locator('code.language-typescript span').first()).toBeVisible();
  await expect(page.locator('code .annotation-highlight')).toHaveText('selectedValue');
  await writeFile(join(f.directory, 'styles.md'), markdown.replace('Renderer checks', 'Updated renderer checks'));
  await expect(heading).toHaveText('Updated renderer checks');
  await expect(page.locator('code .annotation-highlight')).toHaveText('selectedValue');
  await select(page, 'Ready');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByTestId('selection-preview')).toHaveText('Ready');
});

test('sidebar toggle preserves drafts and saved annotations reopen their conversation', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const sidebar = page.getByRole('complementary', { name: 'Conversations' });
  await expect(sidebar).toBeVisible();
  await expect(page.locator('#document')).toContainText('world');
  await select(page, 'world');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('What does this mean?');
  await page.getByLabel('Comment', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('What does this mean?');
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Keep my follow-up draft');
  const before = await page.locator('.canvas').boundingBox();
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await expect(sidebar).toBeHidden();
  await expect(page.getByRole('button', { name: 'Show conversations', exact: true })).toHaveAttribute('aria-expanded', 'false');
  expect((await page.locator('.canvas').boundingBox())!.width).toBeGreaterThan(before!.width);
  await answer('Reply while the pane is hidden');
  const request = await lastRequest();
  expect(await page.evaluate(id => localStorage.getItem(`sidecar-read-reply:${id}`), request.threadId)).toBeNull();
  await page.locator('#document mark').click();
  await expect(sidebar).toBeVisible();
  await expect(message).toHaveValue('Keep my follow-up draft');
  await expect(page.getByRole('log')).toContainText('Reply while the pane is hidden');
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect(message).toHaveValue('Keep my follow-up draft');
});

test('Plannotator resize handle saves width and restores it after collapse', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const panel = page.getByRole('complementary', { name: 'Conversations' });
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Keep draft while resizing');
  await select(page, 'world');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Keep the comment beside this passage');
  const before = (await panel.boundingBox())!;
  await page.mouse.move(before.x + 3, before.y + 100);
  await page.mouse.down();
  await page.mouse.move(before.x - 117, before.y + 100, { steps: 12 });
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(before.width + 120);
  await page.mouse.up();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep draft while resizing');
  await expect(page.getByLabel('Comment', { exact: true })).toHaveValue('Keep the comment beside this passage');
  await expect.poll(async () => {
    // Position follows the text range; the painted mark also has padding.
    const quote = await page.locator('#document mark[data-pending]').evaluate(mark => {
      const range = document.createRange();
      range.selectNodeContents(mark);
      return range.getBoundingClientRect().toJSON();
    });
    const popup = (await page.getByRole('dialog', { name: 'Comment on selection' }).boundingBox())!;
    return Math.abs(popup.y - quote.y - quote.height - 8);
  }).toBeLessThan(2);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const resized = (await panel.boundingBox())!;
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(resized.width);
  await page.reload();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(resized.width);
  const restored = (await panel.boundingBox())!;
  await page.mouse.move(restored.x + 3, restored.y + 100);
  await page.mouse.down();
  await page.mouse.move(restored.x + restored.width - 60, restored.y + 100, { steps: 15 });
  await expect(panel).toBeHidden();
  await page.mouse.up();
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(restored.width);
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await expect(panel).toBeHidden();
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  const reopened = (await panel.boundingBox())!;
  await page.mouse.click(reopened.x + 3, reopened.y + 100);
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect(page.locator('.sidebar-resize')).toBeHidden();
  expect((await panel.boundingBox())!.width).toBeLessThanOrEqual(390);
});


test('hidden streaming replies preserve a reader’s scroll position', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Long answer please'); await message.press('Enter');
  await expect(message).toHaveValue('');
  await answer('A detailed explanation.\n'.repeat(100));
  const log = page.locator('.messages');
  await expect(log).toContainText('A detailed explanation.');
  await message.fill('Continue'); await message.press('Enter');
  await expect(message).toHaveValue('');
  const request = await lastRequest();
  await f.agent(`/agent/requests/${request.id}/claim`, {});
  const markers = await (await f.agent('/agent/streams', {
    requestId: request.id, documentId: doc.id, threadId: request.threadId,
  })).json();
  const emit = (index: number, delta: string) => f.agent('/agent/stream-events', {
    ownerKey: `claude-${f.owner.sessionId}`, messageId: 'message', turnId: 'turn', index, delta, final: false,
  });
  await log.evaluate(el => { el.scrollTop = 230; el.dispatchEvent(new Event('scroll')); });
  const position = await log.evaluate(el => el.scrollTop);
  expect(position).toBe(230);
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await emit(0, markers.prefix + 'First chunk');
  await expect(log).toContainText('First chunk');
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBe(position);
  await emit(1, ' and second chunk');
  await expect(log).toContainText('First chunk and second chunk');
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBe(position);
});

test('resolved annotations disappear, preserve overlapping open threads, and stay hidden when a new message is sent', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('world');
  const annotate = async (question: string) => {
    await select(page, 'world');
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByLabel('Comment', { exact: true }).fill(question);
    await page.getByLabel('Comment', { exact: true }).press('Enter');
    await expect(page.getByRole('log')).toContainText(question);
    return lastRequest();
  };
  const first = await annotate('First passage question');
  await annotate('Second passage question');
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  const marks = page.locator('#document mark');
  await expect(marks).toHaveText('world');
  await marks.click();
  await expect(page.getByRole('log')).toContainText('First passage question');
  await expect(page.getByRole('log')).not.toContainText('Second passage question');
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await expect(marks).toHaveCount(0);
  await expect(page.locator('#document')).toContainText('Hello world.');
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await page.reload();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await expect(marks).toHaveCount(0);
  await page.getByLabel('Thread status').click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await expect(page.locator('[data-thread-id]')).toHaveCount(2);
  await page.locator(`[data-thread-id="${first.threadId}"]`).click();
  await expect(page.getByRole('log')).toContainText('First passage question');
  await expect(page.getByRole('button', { name: 'Reopen thread', exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Another passage question');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('button', { name: 'Resolve thread', exact: true })).toBeVisible();
  await expect(page.getByRole('log')).toContainText('Another passage question');
  expect((await lastRequest()).threadId).toBe(first.threadId);
  await expect(marks).toHaveCount(0);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.getByLabel('Thread status')).toHaveText('Unresolved');
  await expect(page.locator(`[data-thread-id="${first.threadId}"]`)).toBeVisible();
  await page.reload();
  await expect(marks).toHaveCount(0);
});

test('text sizes adjust each pane independently and persist across sessions', async ({ page, context }) => {
  const doc = await f.register('sizes.md', '# Reading sizes\n\nSelected text with `code`.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Selected text');
  await select(page, 'Selected text');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Explain **this**');
  await page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
  await answer('A **readable reply** with `code`.');
  await expect(page.locator('.message.agent strong')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const headingHeight = (await page.locator('#document h1').boundingBox())!.height;
  const replyHeight = (await page.locator('.message.agent strong').boundingBox())!.height;
  const toolbarHeight = (await page.locator('.topbar').boundingBox())!.height;
  await openSettings(page, 'About');
  await expect(page.locator('.settings-version')).toHaveText((await state()).appVersion);
  await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Reading', exact: true }).click();
  const documentSize = page.getByRole('slider', { name: 'Document text size' });
  const conversationSize = page.getByRole('slider', { name: 'Conversation text size' });
  await expect(documentSize).toHaveValue('100');
  await documentSize.fill('150');
  expect((await page.locator('#document h1').boundingBox())!.height / headingHeight).toBeCloseTo(1.5, 1);
  expect((await page.locator('.message.agent strong').boundingBox())!.height).toBeCloseTo(replyHeight, 1);
  await conversationSize.fill('125');
  expect((await page.locator('.message.agent strong').boundingBox())!.height / replyHeight).toBeCloseTo(1.25, 1);
  await expect(page.getByLabel('Message', { exact: true })).toHaveCSS('font-size', '15px');
  expect((await page.locator('.topbar').boundingBox())!.height).toBe(toolbarHeight);
  await conversationSize.press('Escape');
  await expect(documentSize).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeFocused();
  await page.locator('#document mark').first().click();
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', (await lastRequest()).threadId);
  await page.reload();
  await openSettings(page);
  await expect(documentSize).toHaveValue('150');
  await expect(conversationSize).toHaveValue('125');
  const second = await fixture({ after: fn => cleanup.push(fn) });
  const secondDoc = await second.register();
  await page.goto(`${second.url}/?document=${secondDoc.id}`);
  await openSettings(page);
  await expect(documentSize).toHaveValue('150');
  await expect(conversationSize).toHaveValue('125');
  await page.getByRole('button', { name: 'Reset text sizes' }).click();
  await expect(documentSize).toHaveValue('100');
  await expect(conversationSize).toHaveValue('100');
  await context.addCookies([
    { name: 'sidecar-document-text-size', value: '9999', url: second.url },
    { name: 'sidecar-conversation-text-size', value: 'not-a-number', url: second.url },
  ]);
  await page.reload();
  await openSettings(page);
  await expect(documentSize).toHaveValue('100');
  await expect(conversationSize).toHaveValue('100');
});

test('Back discards empty conversations but retains drafts and in-flight messages', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
  const firstId = await page.locator('#threads').getAttribute('data-active-thread');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.getByLabel('Thread status')).toBeVisible();
  await expect.poll(async () => (await state()).threads[firstId!]).toBeUndefined();
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
  const draftId = await page.locator('#threads').getAttribute('data-active-thread');
  await page.getByLabel('Message', { exact: true }).fill('Keep this draft');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.locator(`[data-thread-id="${draftId}"]`).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep this draft');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/questions', async route => { await gate; await route.continue(); }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Threads', exact: true }).click();
    await expect(page.locator(`[data-thread-id="${draftId}"]`)).toBeVisible();
    release();
    await expect.poll(async () => (await state()).threads[draftId!].messages.length).toBe(1);
    await page.reload();
    await expect(page.locator(`[data-thread-id="${draftId}"]`)).toBeVisible();
    expect((await state()).threads[firstId!]).toBeUndefined();
  } finally { release(); }
});

test('changed passages open the saved document while preserving the conversation and latest source', async ({ page }) => {
  const doc = await f.register('original.md', '# Original heading\n\nBefore the change.\n\n```typescript\nconst original = 1;\n```');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('const original = 1;');
  await select(page, 'const original = 1;');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Explain the original');
  await page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
  await page.getByLabel('Message', { exact: true }).fill('Keep my draft');
  await writeFile(join(f.directory, 'original.md'), '# Revised heading\n\nA replacement.');
  await expect(page.locator('#threads').getByText('Passage changed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'View original document' }).click();
  const original = page.getByRole('region', { name: 'Original document', exact: true });
  await expect(original.getByRole('heading', { name: 'Original heading' })).toBeVisible();
  await expect.poll(() => original.locator('mark[data-active]').allTextContents().then(parts => parts.join(''))).toBe('const original = 1;');
  await expect(page.locator('#document')).toBeHidden();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my draft');
  await expect(original.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0);
  await answer('The **original** sets the value to one.');
  await expect(page.locator('.message.agent strong')).toHaveText('original');
  await expect(original.getByRole('heading', { name: 'Original heading' })).toBeVisible();
  await writeFile(join(f.directory, 'original.md'), '# Latest heading\n\nAnother replacement.');
  await expect(page.locator('#document h1')).toHaveText('Latest heading');
  await page.getByRole('button', { name: 'Return to current' }).click();
  await expect(page.locator('#document h1')).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my draft');
  await page.reload();
  await page.getByRole('button', { name: 'View original document' }).click();
  await expect(original.getByRole('heading', { name: 'Original heading' })).toBeVisible();
  await page.getByRole('button', { name: 'Return to current' }).click();
  const request = await lastRequest();
  await unlink(join(f.directory, 'versions', doc.id, `${request.quote.version}.md`));
  await page.getByRole('button', { name: 'View original document' }).click();
  await expect(original.getByRole('alert')).toContainText('This version was not saved');
  await page.getByRole('button', { name: 'Return to current' }).click();
  await expect(page.locator('#document h1')).toHaveText('Latest heading');
  // An older installation can have persisted threads with no archived Markdown.
  await page.reload();
  await expect(page.locator('#threads').getByText('Passage changed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'View original document' })).toHaveCount(0);
  await expect(page.getByRole('log')).toContainText('sets the value to one');
  await expect(page.locator('#document h1')).toBeVisible();
});

test('the active thread has a distinct passage highlight, including overlapping annotations', async ({ page }) => {
  const doc = await f.register('active.md', '# Highlight context\n\nAlpha bravo charlie delta.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Alpha bravo');
  async function annotate(text: string) {
    await select(page, text);
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByLabel('Comment', { exact: true }).fill(`Explain ${text}`);
    await page.getByRole('button', { name: 'Send comment', exact: true }).click();
    await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
    return lastRequest();
  }
  const first = await annotate('Alpha bravo');
  const second = await annotate('bravo charlie');
  const activeText = () => page.locator('#document mark[data-active]').allTextContents().then(parts => parts.join(''));
  await expect.poll(activeText).toBe('bravo charlie');
  const activeColor = await page.locator('#document mark[data-active]').first().evaluate(node => getComputedStyle(node).backgroundColor);
  const otherColor = await page.locator('#document mark:not([data-active])').first().evaluate(node => getComputedStyle(node).backgroundColor);
  expect(activeColor).not.toBe(otherColor);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.locator('#document mark[data-active]')).toHaveCount(0);
  await page.locator(`[data-thread-id="${first.threadId}"]`).click();
  await expect.poll(activeText).toBe('Alpha bravo');
  await page.getByRole('button', { name: 'Show passage: Alpha bravo', exact: true }).click();
  await expect(page.locator('#document mark[data-active]').first()).toBeFocused();
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', first.threadId);
  await page.getByRole('button', { name: 'Resolve thread', exact: true }).click();
  await page.locator(`[data-thread-id="${second.threadId}"]`).click();
  await expect.poll(activeText).toBe('bravo charlie');
});

test('thread drafts debounce browser writes and survive reloads, thread switches and reopened pages', async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('sidecar-draft:')) document.documentElement.dataset.draftWrites = String(Number(document.documentElement.dataset.draftWrites ?? 0) + 1);
      return setItem.call(this, key, value);
    };
  });
  const doc = await f.register();
  const url = `${f.url}/?document=${doc.id}`;
  await page.goto(url);
  const message = page.getByLabel('Message', { exact: true });
  await expect(message).toBeVisible();
  const first = await page.locator('#threads').getAttribute('data-active-thread');
  const draft = 'An unsent question that should survive reloading.';
  await message.pressSequentially(draft);
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.draftWrites ?? 0))).toBeGreaterThan(0);
  expect(await page.evaluate(() => Number(document.documentElement.dataset.draftWrites))).toBeLessThan(draft.length / 2);
  await page.reload();
  await expect(message).toHaveValue(draft);
  await message.fill('Latest characters before reload');
  await page.reload();
  await expect(message).toHaveValue('Latest characters before reload');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.locator(`[data-thread-id="${first}"]`)).toBeVisible();
  await page.getByRole('button', { name: 'New conversation' }).click();
  await message.fill('A different thread draft');
  const second = await page.locator('#threads').getAttribute('data-active-thread');
  await page.goto('about:blank');
  await page.goto(url);
  await expect(message).toHaveValue('A different thread draft');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.locator(`[data-thread-id="${first}"]`).click();
  await expect(message).toHaveValue('Latest characters before reload');
  await message.fill('');
  await page.reload();
  await expect(message).toHaveValue('');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect.poll(async () => (await state()).threads[first!]).toBeUndefined();
  await page.locator(`[data-thread-id="${second}"]`).click();
  await expect(message).toHaveValue('A different thread draft');
  expect(Object.keys((await state()).requests)).toHaveLength(0);
});

test('saved drafts retain retry IDs after a lost response and clear only after success', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(page.locator('#document')).toContainText('Hello world.');
  await select(page, 'Hello world.');
  await message.fill('Send this exactly once');
  await page.route('**/api/questions', async route => {
    await route.fetch();
    await route.fulfill({ status: 503, json: { error: 'Response lost' } });
  }, { times: 1 });
  await message.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('Response lost');
  const original = await lastRequest();
  await page.reload();
  await expect(message).toHaveValue('Send this exactly once');
  await expect(page.locator('.draft-selection')).toContainText('Hello **world**.');
  await message.press('Enter');
  await expect(message).toHaveValue('');
  expect(Object.keys((await state()).requests)).toEqual([original.id]);
  await page.reload();
  await expect(message).toHaveValue('');
  await select(page, 'Hello world.');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('A passage question');
  await page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
  await message.fill('Unsent annotated-thread follow-up');
  await page.reload();
  await expect(message).toHaveValue('Unsent annotated-thread follow-up');
});

test('unavailable browser draft storage preserves typing and does not block a successful send', async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('sidecar-draft:')) throw new DOMException('Storage full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
  });
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('My question is still usable');
  await expect(page.getByRole('alert')).toHaveText('Draft could not be saved in this browser. Keep this tab open.');
  await expect(message).toHaveValue('My question is still usable');
  await message.press('Enter');
  await expect(message).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await expect(message).toHaveValue('');
  expect(Object.keys((await state()).requests)).toHaveLength(1);
});


test('Settings opens the all-agent library and session popovers copy original IDs', async ({ page, context }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sidecar-library-browser-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  f = await fixture({ after: fn => cleanup.unshift(fn) }, 20, root);
  const doc = await f.register('current.md', '# Current document');
  const old = createState({ agent: 'codex', sessionId: randomUUID() }), key = ownerKey(old.owner);
  const directory = join(root, key); await mkdir(directory);
  const path = join(directory, 'saved.md'); await writeFile(path, '# Saved document\n\nOld **content**.\n\n![local](image.svg)');
  await writeFile(join(directory, 'image.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  registerDocument(old, { path, generated: false });
  await writeFile(join(directory, 'state.json'), JSON.stringify(old));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Keep my draft');
  await page.getByRole('button', { name: 'Claude session details', exact: true }).click();
  await expect(page.getByText(f.owner.sessionId, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(f.owner.sessionId);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const [library] = await Promise.all([context.waitForEvent('page'), page.getByRole('menuitem', { name: 'View all documents', exact: true }).click()]);
  await expect(library.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
  await expect(library.getByRole('link', { name: /Current document/ })).toHaveAttribute('href', `${f.url}/?document=${doc.id}`);
  const opened = library.getByRole('link', { name: /Current document/ }).locator('time');
  await expect(opened).toHaveText('now');
  const openedAt = Date.parse((await opened.getAttribute('datetime'))!);
  await expect(opened).toHaveAttribute('title', /\d/);
  for (const [minutes, label] of [[5, '5m ago'], [120, '2h ago'], [4320, '3d ago'], [20160, '2w ago'], [86400, '2mo ago'], [1051200, '2y ago']] as const) {
    await library.clock.setFixedTime(new Date(openedAt + minutes * 60000 + 1000));
    await library.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(opened).toHaveText(label);
  }
  await library.clock.setFixedTime(new Date());
  await library.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(library.getByRole('link', { name: /Saved document/ })).toContainText('Last opened —');
  await library.getByRole('button', { name: 'Codex session details', exact: true }).click();
  await expect(library.getByText(old.owner.sessionId, { exact: true })).toBeVisible();
  await library.getByRole('button', { name: 'Copy', exact: true }).click();
  expect(await library.evaluate(() => navigator.clipboard.readText())).toBe(old.owner.sessionId);
  await library.keyboard.press('Escape');
  await library.getByRole('link', { name: /Saved document/ }).click();
  await expect(library.getByRole('article', { name: 'Document' })).toContainText('Old content.');
  await expect(library.getByText(/Read-only preview/)).toBeVisible();
  await expect(library.getByRole('textbox')).toHaveCount(0);
  await expect.poll(() => library.getByAltText('local', { exact: true }).evaluate(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0)).toBe(true);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my draft');
  await library.getByRole('link', { name: 'All documents', exact: true }).click();
  await expect(library.locator('.library-session').first()).toHaveAttribute('aria-label', `codex ${old.owner.sessionId}`);
  await expect(library.getByRole('link', { name: /Saved document/ }).locator('time')).toHaveCount(1);
});

test('library close confirms before removing live or stopped documents and preserves other documents', async ({ page, context }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sidecar-library-close-browser-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  f = await fixture({ after: fn => cleanup.unshift(fn) }, 20, root);
  const original = await fixture({ after: fn => cleanup.unshift(fn) }, 20, root);
  const doc = await original.register('live.md', '# Live review\n\nLive body.'), keep = await f.register('keep.md', '# Keep this review');
  const old = createState({ agent: 'codex', sessionId: randomUUID() }), directory = join(root, ownerKey(old.owner));
  await mkdir(directory);
  const path = join(directory, 'stopped.md'); await writeFile(path, '# Stopped review');
  const saved = registerDocument(old, { path, generated: true });
  await writeFile(join(directory, 'state.json'), JSON.stringify(old));
  const viewer = await context.newPage(); await viewer.goto(`${original.url}/?document=${doc.id}`);
  await viewer.locator('#document summary').click();
  await expect(viewer.getByText('Live body.', { exact: true })).toBeHidden();
  expect(await viewer.evaluate(id => localStorage.getItem(`sidecar-folds:${id}`), doc.id)).not.toBeNull();
  await viewer.getByLabel('Message', { exact: true }).fill('Unsent draft');
  await page.goto(`${f.url}/?library=1`);
  const closeLive = page.getByRole('button', { name: 'Close “Live review”', exact: true });
  await expect(closeLive).toBeVisible();
  page.once('dialog', async dialog => {
    expect(dialog.type()).toBe('confirm');
    expect(dialog.message()).toContain('Live review');
    expect(dialog.message()).toContain('permanently deletes all threads');
    expect(dialog.message()).toContain('Markdown file stays untouched');
    await dialog.dismiss();
  });
  await closeLive.click();
  await expect(page.getByRole('link', { name: /Live review/ })).toBeVisible();
  await expect(viewer.getByLabel('Message', { exact: true })).toHaveValue('Unsent draft');
  page.once('dialog', dialog => dialog.accept());
  await closeLive.focus(); await closeLive.press('Enter');
  await expect(page.getByRole('link', { name: /Live review/ })).toHaveCount(0);
  await expect(viewer.getByRole('heading', { name: 'Document closed', exact: true })).toBeVisible();
  expect(await viewer.evaluate(id => Object.keys(localStorage).filter(key => key.startsWith(`sidecar-draft:${id}:`)), doc.id)).toEqual([]);
  expect(await viewer.evaluate(id => localStorage.getItem(`sidecar-folds:${id}`), doc.id)).toBeNull();
  expect(await readFile(doc.path, 'utf8')).toBe('# Live review\n\nLive body.');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Close “Stopped review”', exact: true }).click();
  await expect(page.getByRole('link', { name: /Stopped review/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
  expect(JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).documents[saved.id]).toBeUndefined();
  expect(await readFile(path, 'utf8')).toBe('# Stopped review');
  await page.reload();
  await expect(page.locator('.library-session')).toHaveCount(1);
  await expect(page.getByRole('link', { name: /Keep this review/ })).toBeVisible();
  const pending = await (await f.view('/api/questions', { documentId: keep.id, text: 'Wait for me', clientMessageId: randomUUID() })).json();
  expect(pending.id).toBeTruthy();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Close “Keep this review”', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('pending agent requests');
  await expect(page.getByRole('link', { name: /Keep this review/ })).toBeVisible();
});

test('close confirmation preserves cancel, blocks pending work, and clears drafts in every open tab', async ({ page, context }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Keep this question'); await message.press('Enter');
  await expect(message).toHaveValue('');
  const request = await lastRequest();
  await page.getByRole('button', { name: 'Close document', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('pending agent requests');
  await answer('Done');
  await expect(page.getByRole('log')).toContainText('Done');
  await message.fill('Unsent draft');
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('permanently deletes all threads');
    expect(dialog.message()).toContain('Markdown file stays untouched');
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Close document', exact: true }).click();
  await expect(message).toHaveValue('Unsent draft');
  expect((await state()).documents[doc.id]).toBeDefined();
  const otherTab = await context.newPage();
  await otherTab.goto(`${f.url}/?document=${doc.id}`);
  await expect(otherTab.getByLabel('Message', { exact: true })).toHaveValue('Unsent draft');
  await otherTab.getByLabel('Message', { exact: true }).fill('Draft from another tab');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Close document', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Document closed', exact: true })).toBeVisible();
  await expect(otherTab.getByRole('heading', { name: 'Document closed', exact: true })).toBeVisible();
  for (const tab of [page, otherTab]) {
    expect(await tab.evaluate(({ documentId, threadId }) => ({
      drafts: Object.keys(localStorage).filter(key => key.startsWith(`sidecar-draft:${documentId}:`)),
      read: localStorage.getItem(`sidecar-read-reply:${threadId}`),
      selected: sessionStorage.getItem(`sidecar-thread:${documentId}`),
    }), { documentId: doc.id, threadId: request.threadId })).toEqual({ drafts: [], read: null, selected: null });
  }
  await page.getByRole('link', { name: 'Browse all documents', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
  expect((await state()).documents).toEqual({});
});

test('closing one document offers the library and keeps the remaining document draft', async ({ page }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sidecar-close-library-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  f = await fixture({ after: fn => cleanup.unshift(fn) }, 20, root);
  const doc = await f.register(), other = await f.register('other.md', '# Keep me');
  await page.goto(`${f.url}/?document=${other.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Keep the other draft');
  await page.getByLabel('Documents', { exact: true }).selectOption(doc.id);
  await expect(page).toHaveTitle('First heading');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Close document', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Document closed', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Browse all documents', exact: true }).click();
  await page.getByRole('link', { name: /Keep me/ }).click();
  await expect(page).toHaveTitle('Keep me');
  await expect(message).toHaveValue('Keep the other draft');
  const saved = await state();
  expect(Object.keys(saved.documents)).toEqual([other.id]);
});

test('thread titles edit inline and persist without letting the agent overwrite them', async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Keep this conversation'); await message.press('Enter'); await expect(message).toHaveValue('');
  const request = await lastRequest(); await answer('Saved answer');
  const pencil = page.getByRole('button', { name: 'Edit thread title', exact: true });
  const title = page.getByLabel('Thread title', { exact: true });
  await pencil.click(); await title.fill('Discard me'); await title.press('Escape');
  await expect(page.getByRole('heading', { name: 'Unnamed', exact: true })).toBeVisible();
  await expect(pencil).toBeFocused();
  await pencil.click(); await title.fill('Retry behavior'); await title.press('Enter');
  await expect(page.getByRole('heading', { name: 'Retry behavior', exact: true })).toBeVisible();
  await expect(pencil).toBeFocused();
  expect((await f.agent(`/agent/threads/${request.threadId}/title`, { title: 'Agent overwrite' })).status).toBe(409);
  await page.route('**/api/threads/*/title', route => route.fulfill({ status: 503, json: { error: 'Save failed' } }), { times: 1 });
  await pencil.click(); await title.fill('My thread title'); await title.press('Enter');
  await expect(title).toHaveValue('My thread title'); await expect(page.getByRole('alert')).toHaveText('Save failed');
  await title.press('Enter'); await expect(page.getByRole('heading', { name: 'My thread title', exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByRole('heading', { name: 'My thread title', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.locator(`[data-thread-id="${request.threadId}"]`)).toContainText('My thread title');
});

test('thread search highlights the first match with bounded context and supports all statuses', async ({ page }) => {
  const doc = await f.register('search.md', '## Search review\n\nOpening paragraph.\n\n## Retry policy\n\nMore details.');
  const create = async (text: string, key: string, isResolved = false) => {
    const request = await (await f.view('/api/questions', { documentId: doc.id, text, clientMessageId: key })).json();
    await f.agent(`/agent/requests/${request.id}/claim`, {});
    await f.agent('/agent/replies', { requestId: request.id, documentId: doc.id, threadId: request.threadId, text: 'The newest answer has no search term.' });
    if (isResolved) await f.view(`/api/threads/${request.threadId}/resolution`, { isResolved });
    return request;
  };
  const first = await create('Before context. '.repeat(12) + 'Retry? the first occurrence. ' + 'After context. '.repeat(20) + 'Retry? the second occurrence.', 'first');
  const second = await create('Resolved Retry? discussion.', 'second', true);
  await create('Different subject.', 'third');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document h2').first()).toHaveCSS('margin-top', '32px');
  const h2 = page.locator('#document h2').nth(1);
  await expect(h2).toHaveCSS('margin-top', '32px'); await expect(h2).toHaveCSS('margin-bottom', '12px');
  await expect(h2).toHaveCSS('padding-top', '0px'); await expect(h2).toHaveCSS('padding-bottom', '0px');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/favicon.svg');
  expect((await f.view('/favicon.svg')).headers.get('content-type')).toBe('image/svg+xml');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  const filter = page.getByLabel('Thread status');
  await expect(filter).toHaveText('Unresolved');
  const search = page.getByRole('searchbox', { name: 'Search threads' });
  await search.fill('retry?');
  await expect(page.locator('.thread-row')).toHaveCount(1);
  const row = page.locator(`[data-thread-id="${first.threadId}"]`), preview = row.locator('.thread-preview');
  await expect(preview.locator('mark')).toHaveText('Retry?');
  await expect(preview).toContainText('the first occurrence'); await expect(preview).not.toContainText('second occurrence');
  await expect(preview).toHaveCSS('-webkit-line-clamp', '2');
  const bounds = await preview.boundingBox();
  const lineHeight = await preview.evaluate(element => parseFloat(getComputedStyle(element).lineHeight));
  expect(bounds!.height).toBeLessThanOrEqual(lineHeight * 2 + 1);
  await filter.click(); await expect(page.getByRole('menuitemradio', { name: 'Unresolved', exact: true })).toBeChecked();
  await page.getByRole('menuitemradio', { name: 'All', exact: true }).click();
  await expect(page.locator('.thread-row')).toHaveCount(2);
  await filter.focus(); await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemradio', { name: 'All', exact: true })).toBeVisible();
  await page.keyboard.press('Escape'); await expect(filter).toBeFocused();
  await filter.click(); await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await expect(page.locator('.thread-row')).toHaveCount(1);
  await expect(page.locator(`[data-thread-id="${second.threadId}"]`)).toBeVisible();
  await search.fill('no such phrase'); await expect(page.getByText('No matching threads.')).toBeVisible();
  await search.fill('retry?'); await filter.click(); await page.getByRole('menuitemradio', { name: 'All', exact: true }).click();
  await row.click(); await expect(page.getByRole('log')).toContainText('the first occurrence');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(search).toHaveValue('retry?');
  await page.screenshot({ path: '/private/tmp/sidecar-thread-search.png', fullPage: true });
  await filter.click(); await page.screenshot({ path: '/private/tmp/sidecar-thread-filter.png', fullPage: true });
});


test('document badges, copy and brightness preserve text anchors and controls', async ({ page, context }) => {
  const markdown = '## Repository review\n\nText with **emphasis** and `code`.\n\n```js\nconst answer = 42;\n```\n';
  const doc = await f.register('header.md', markdown);
  await f.agent('/agent/documents', { path: doc.path, repoInfo: { display: 'sidecar', branch: 'feature/sidebar' } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('.document-tools').getByTitle('sidecar', { exact: true })).toBeVisible();
  await expect(page.locator('.document-tools').getByTitle('feature/sidebar', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Open with/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy file', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copied!', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
  await select(page, 'Text with emphasis');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Explain this text');
  await page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.getByRole('log').getByText('Explain this text', { exact: true })).toBeVisible();
  await answer('A **clear** reply.');
  expect((await lastRequest()).quote.prefix).not.toContain('Copy');
  expect((await lastRequest()).quote.prefix).not.toContain('feature/sidebar');
  await expect(page.locator('#document h2')).toHaveCSS('margin-top', '32px');
  const glyphColor = () => page.locator('#document h2').evaluate(el => getComputedStyle(el).webkitTextFillColor);
  const original = await glyphColor();
  const background = await page.locator('#document').evaluate(el => getComputedStyle(el).backgroundColor);
  await openSettings(page);
  const brightness = page.getByRole('slider', { name: 'Text brightness', exact: true });
  await expect(brightness).toHaveValue('100');
  await expect(brightness).toHaveAttribute('max', '100');
  await brightness.fill('60');
  expect(await glyphColor()).not.toBe(original);
  expect(await glyphColor()).toContain('/ 0.54'); // H2 starts at 90% foreground opacity.
  expect(await page.locator('.message.agent strong').evaluate(el => getComputedStyle(el).webkitTextFillColor)).toContain('/ 0.54');
  expect(await page.locator('#document').evaluate(el => getComputedStyle(el).backgroundColor)).toBe(background);
  expect(await page.locator('.document-copy').evaluate(el => getComputedStyle(el).webkitTextFillColor)).not.toContain('/ 0.6');
  await page.reload();
  await openSettings(page);
  await expect(brightness).toHaveValue('60');
  await page.getByRole('button', { name: 'Reset text brightness' }).click();
  await expect(brightness).toHaveValue('100');
  expect(await glyphColor()).toBe(original);
  await brightness.press('Escape');
  await page.setViewportSize({ width: 600, height: 800 });
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  const badgeBox = (await page.locator('.document-tools').boundingBox())!;
  expect((await page.locator('#document h2').boundingBox())!.y).toBeGreaterThan(badgeBox.y + badgeBox.height);
});

test('progress updates remain in history and Working moves below the latest update', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Inspect this document');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('#threads').getByRole('status').filter({ hasText: 'Queued' })).toBeVisible();
  const request = await lastRequest();
  const event = await (await f.agent(`/agent/requests/${request.id}/prepare`, {})).json();
  await f.agent(`/agent/requests/${request.id}/accepted`, {});
  await expect(page.locator('#threads').getByRole('status').filter({ hasText: 'Working' })).toBeVisible();
  const emit = (messageId: string, delta: string) => f.agent('/agent/stream-events', { ownerKey: ownerKey(f.owner), turnId: 'test', messageId, index: 0, delta, final: true });
  await emit('progress', event.stream.progress.prefix + 'I’ll inspect the file.' + event.stream.progress.suffix);
  await expect(page.locator('.message.agent').getByText('I’ll inspect the file.', { exact: true })).toBeVisible();
  await expect(page.locator('.message.agent').getByRole('status')).toHaveText('Working…');
  await expect(page.locator('.message.user').getByRole('status')).toHaveCount(0);
  await emit('final', event.stream.prefix + 'The file looks good.' + event.stream.suffix);
  await expect(page.locator('.message.agent')).toHaveCount(2);
  await expect(page.locator('#threads').getByRole('status').filter({ hasText: 'Working' })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.message.agent')).toHaveCount(2);
  await expect(page.getByRole('log')).toContainText('I’ll inspect the file.');
  await expect(page.getByRole('log')).toContainText('The file looks good.');
});

test('highlight intensity dims selections without dimming text and persists across reload', async ({ page }) => {
  const doc = await f.register('a.md', '# Highlight settings\n\nSelect this passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Select this passage.');
  await select(page, 'Select this passage.');
  const original = await page.locator('mark[data-pending]').evaluate(e => getComputedStyle(e).backgroundColor);
  await openSettings(page);
  const slider = page.getByRole('slider', { name: 'Highlight intensity', exact: true });
  await slider.fill('30');
  await slider.press('Escape');
  await select(page, 'Select this passage.');
  const dimmed = page.locator('mark[data-pending]');
  await expect(dimmed).toHaveText('Select this passage.');
  expect(await dimmed.evaluate(e => getComputedStyle(e).backgroundColor)).not.toBe(original);
  expect(await dimmed.evaluate(e => getComputedStyle(e).color)).toBe('rgb(255, 255, 255)');
  await page.reload();
  await openSettings(page);
  await expect(slider).toHaveValue('30');
  await page.getByRole('button', { name: 'Reset highlight intensity' }).click();
  await expect(slider).toHaveValue('100');
  await slider.press('Escape');
  await select(page, 'Select this passage.');
  expect(await page.locator('mark[data-pending]').evaluate(e => getComputedStyle(e).backgroundColor)).toBe(original);
});

test('message selection attaches to the next input, replaces, dismisses and moves to a new comment', async ({ page }) => {
  const doc = await f.register('selections.md', '# Selections\n\nFirst passage. Second passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await message.fill('Keep this text');
  await select(page, 'First passage.');
  const badge = page.locator('.sidebar .draft-selection');
  await expect(badge).toContainText('First passage.');
  await message.click();
  await expect(badge).toBeVisible();
  await select(page, 'Second passage.');
  await expect(badge).toContainText('Second passage.');
  await page.locator('.brand').click();
  await expect(badge).toHaveCount(0);
  await expect(page.locator('mark[data-pending]')).toHaveCount(0);
  await expect(message).toHaveValue('Keep this text');
  await select(page, 'First passage.');
  await page.getByRole('button', { name: 'Remove selection', exact: true }).click();
  await expect(badge).toHaveCount(0);
  const initialId = await page.locator('#threads').getAttribute('data-active-thread');
  await select(page, 'Second passage.');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(badge).toHaveCount(0);
  await page.getByLabel('Comment', { exact: true }).fill('New selected conversation');
  await page.getByLabel('Send comment', { exact: true }).click();
  await expect(page.getByRole('log')).toContainText('New selected conversation');
  const request = await lastRequest();
  expect(request.threadId).not.toBe(initialId);
  expect(request.quote.exact).toBe('Second passage.');
  await page.getByLabel('Threads', { exact: true }).click();
  await page.locator(`[data-thread-id="${initialId}"]`).click();
  await expect(message).toHaveValue('Keep this text');
  await expect(badge).toHaveCount(0);
});

test('selection draft survives thread switches and reload, then each message owns its passage', async ({ page }) => {
  const doc = await f.register('selections.md', '# Selections\n\nFirst passage. Second passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(message).toBeVisible();
  const id = await page.locator('#threads').getAttribute('data-active-thread');
  await select(page, 'First passage.');
  await page.getByLabel('Threads', { exact: true }).click();
  await expect(page.locator(`[data-thread-id="${id}"]`)).toContainText('Draft');
  await page.locator(`[data-thread-id="${id}"]`).click();
  await page.reload();
  await expect(page.locator('.draft-selection')).toContainText('First passage.');
  await message.fill('First question'); await message.press('Enter');
  await expect(page.locator('.message-selection')).toHaveCount(1);
  await expect(page.locator('.draft-selection')).toHaveCount(0);
  await message.fill('General follow-up'); await message.press('Enter');
  await expect(page.getByRole('log')).toContainText('General follow-up');
  await select(page, 'Second passage.');
  await message.fill('Second question'); await message.press('Enter');
  await expect(page.locator('.message-selection')).toHaveCount(2);
  expect((await state()).threads[id!].messages.filter((m: any) => m.role === 'user').map((m: any) => m.selections?.[0].quote.exact)).toEqual(['First passage.', undefined, 'Second passage.']);
  await expect.poll(() => page.locator('#document mark[data-active]').allTextContents().then(t => t.join(''))).toBe('Second passage.');
  await page.getByRole('button', { name: 'Show passage: First passage.', exact: true }).click();
  await expect.poll(() => page.locator('#document mark[data-active]').allTextContents().then(t => t.join(''))).toBe('First passage.');
  await page.getByRole('button', { name: 'Show passage: Second passage.', exact: true }).click();
  await expect.poll(() => page.locator('#document mark[data-active]').allTextContents().then(t => t.join(''))).toBe('Second passage.');
});

test('overlapping highlight choices identify their threads and bound long message previews', async ({ page }) => {
  const doc = await f.register('overlap.md', '# Shared passage\n\nAlpha bravo charlie.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(page.locator('#document')).toContainText('Alpha bravo charlie.');
  const ids: string[] = [];
  for (const title of ['First discussion', 'Second discussion']) {
    if (ids.length) {
      await page.getByRole('button', { name: 'Threads', exact: true }).click();
      await page.getByRole('button', { name: 'New conversation', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Unnamed', exact: true })).toBeVisible();
    }
    await select(page, 'Alpha bravo');
    await expect(page.locator('.sidebar .draft-selection')).toContainText('Alpha bravo');
    await message.fill(`Question for **${title}**. ` + 'Long detail about this passage. '.repeat(80));
    await message.press('Enter'); await expect(message).toHaveValue('');
    const request = await lastRequest(); ids.push(request.threadId);
    await f.agent(`/agent/threads/${request.threadId}/title`, { title });
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  }
  await page.locator('#document mark').filter({ hasText: 'Alpha bravo' }).click();
  const choices = page.locator('.selection-actions');
  await expect(choices.getByRole('button')).toHaveCount(2);
  expect((await choices.locator('.highlight-choice-thread').allTextContents()).sort()).toEqual(['First discussion', 'Second discussion']);
  for (const preview of await choices.locator('.highlight-choice-preview').all()) {
    const text = await preview.textContent();
    expect(text!.length).toBeLessThanOrEqual(241);
    expect(text).not.toContain('**');
    expect(text).toContain('…');
    const size = await preview.evaluate(el => ({ height: el.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(el).lineHeight) }));
    expect(size.height).toBeLessThanOrEqual(size.lineHeight * 2 + 1);
  }
  await page.screenshot({ path: '/private/tmp/sidecar-highlight-choices.png' });
  await choices.getByRole('button', { name: /^First discussion / }).click();
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', ids[0]);
  await page.locator('#document mark').filter({ hasText: 'Alpha bravo' }).click();
  await choices.getByRole('button', { name: /^Second discussion / }).click();
  await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', ids[1]);
});

test('message history navigates identical selections within one thread and preserves per-message old versions', async ({ page }) => {
  const doc = await f.register('history.md', '# History\n\nAlpha bravo charlie.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const message = page.getByLabel('Message', { exact: true });
  await expect(message).toBeVisible();
  const id = await page.locator('#threads').getAttribute('data-active-thread');
  for (const question of ['First reference', 'Second reference']) {
    await select(page, 'Alpha bravo');
    await message.fill(question); await message.press('Enter');
    await expect(page.getByRole('log')).toContainText(question);
  }
  const saved = (await state()).threads[id!].messages;
  await page.locator('#document mark').filter({ hasText: 'Alpha bravo' }).click();
  await expect(page.locator('.selection-actions').getByRole('button', { name: 'Unnamed First reference', exact: true })).toBeVisible();
  await page.locator('.selection-actions').getByRole('button', { name: 'Unnamed First reference', exact: true }).click();
  await expect(page.locator(`[data-message-id="${saved[0].id}"]`)).toHaveAttribute('data-active', 'true');
  await page.locator('#document mark').filter({ hasText: 'Alpha bravo' }).click();
  await page.locator('.selection-actions').getByRole('button', { name: 'Unnamed Second reference', exact: true }).click();
  await expect(page.locator(`[data-message-id="${saved[1].id}"]`)).toHaveAttribute('data-active', 'true');
  await writeFile(join(f.directory, 'history.md'), '# Changed\n\nDifferent passage.');
  await expect(page.locator('#document h1')).toHaveText('Changed');
  await expect(page.getByText('Passage changed', { exact: true })).toHaveCount(2);
  await page.locator(`[data-message-id="${saved[0].id}"]`).getByRole('button', { name: 'View original document' }).click();
  await expect(page.getByRole('region', { name: 'Original document', exact: true })).toContainText('Alpha bravo charlie.');
  await expect(page.getByRole('log')).toBeVisible();
  await page.getByRole('button', { name: 'Return to current' }).click();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.getByLabel('Search threads').fill('Alpha bravo');
  await expect(page.locator('.thread-preview mark')).toHaveText('Alpha bravo');
});

async function filesWorkspace(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sidecar-files-ui-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

test('selected code attaches its file and lines, survives drafts, and can be quoted from the dock', async ({ page }) => {
  const code = 'export function check() {\n  return true;\n}\n';
  const root = await filesWorkspace({ 'app.ts': code });
  const doc = await f.register('main.md', `# Main\n\nHello world.\n\n[Code](${root}/app.ts:2)`);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.locator('#document').getByRole('link', { name: 'Code', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'File: app.ts', exact: true });
  await expect(file.locator('pre code')).toContainText('return true;');
  await expect(file.locator('[data-line-number-content]')).toHaveText(['1', '2', '3', '4']);
  const capture = async (keyboard = false) => page.locator('.code-file-view').evaluate((root, keyboard) => {
    const text = root.querySelector('diffs-container')!.shadowRoot!.querySelector('pre code')!;
    const nodes = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    const start = text.textContent!.indexOf('  return true;'), end = start + '  return true;'.length;
    let at = 0, started = false, node;
    const range = document.createRange();
    while ((node = nodes.nextNode())) {
      const length = node.textContent!.length;
      if (!started && at + length > start) { range.setStart(node, start - at); started = true; }
      if (started && at + length >= end) { range.setEnd(node, end - at); break; }
      at += length;
    }
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    root.dispatchEvent(keyboard ? new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }) : new MouseEvent('mouseup', { bubbles: true }));
  }, keyboard);
  await capture();
  await expect(page.locator('.draft-selection')).toContainText('app.ts:2');
  await expect(page.locator('.draft-selection')).toContainText('return true;');
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Explain this line');
  await page.reload();
  await expect(input).toHaveValue('Explain this line');
  await expect(page.locator('.draft-selection')).toContainText('app.ts:2');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Explain this line');
  const request = await lastRequest();
  expect(request.fileQuote).toEqual({ path: `${root}/app.ts`, kind: 'code', exact: '  return true;', startLine: 2, endLine: 2 });
  expect(request.quote).toBeUndefined();
  await expect(page.locator('#document mark')).toHaveCount(0);
  await page.getByRole('button', { name: 'Open quoted file: app.ts:2', exact: true }).click();
  await expect(file.locator('pre code')).toContainText('return true;');
  await file.getByRole('button', { name: 'Dock window', exact: true }).click();
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await capture(true);
  await expect(page.locator('.draft-selection')).toContainText('app.ts:2');
  await expect(page.locator('#threads')).not.toHaveAttribute('data-active-thread', request.threadId);
  await page.getByRole('button', { name: 'Remove selection', exact: true }).click();
  await expect(page.locator('.draft-selection')).toHaveCount(0);
  await select(page, 'Hello world.');
  await expect(page.locator('.draft-selection')).toContainText('Hello world.');
  await capture();
  await expect(page.locator('.draft-selection')).toContainText('app.ts:2');
  await expect(page.locator('.draft-selection')).not.toContainText('Hello world.');
  await page.getByRole('button', { name: 'Remove selection', exact: true }).click();
  await page.locator('.code-file-view [data-column-number="2"]').click();
  await expect(page.locator('.draft-selection')).toContainText('app.ts:2');
  await expect(page.locator('.draft-selection')).toContainText('return true;');
  await page.locator('.code-file-view [data-column-number="4"]').click();
  await expect(page.locator('.draft-selection')).toContainText('return true;');
  await page.locator('.code-file-view').evaluate(root => {
    const shadow = root.querySelector('diffs-container')!.shadowRoot!;
    const first = shadow.querySelector('[data-line="2"]')!, last = shadow.querySelector('[data-line="3"]')!;
    const range = document.createRange(); range.setStart(first, 0); range.setEnd(last, last.childNodes.length);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await expect(page.locator('.draft-selection')).toContainText('app.ts:2–3');
  await page.getByLabel('Message', { exact: true }).fill('Explain these lines');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect.poll(async () => (await lastRequest()).fileQuote?.exact).toBe('  return true;\n}');
  expect(await readFile(join(root, 'app.ts'), 'utf8')).toBe(code);
});

test('dragging code text repeatedly attaches the exact snippet in floating and docked windows', async ({ page }) => {
  const root = await filesWorkspace({ 'app.ts': 'export function check() {\n  return true;\n}\n' });
  const doc = await f.register('main.md', `# Main\n\n[Code](${root}/app.ts:2)`);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.locator('#document').getByRole('link', { name: 'Code', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'File: app.ts', exact: true });
  await expect(file.locator('[data-line="2"]')).toContainText('return true;');
  await file.locator('[data-column-number="1"]').click();
  await file.locator('[data-column-number="4"]').click();
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('export function check() {');
  async function drag(line: number, from: number, to: number) {
    const points = await page.locator(`.code-file-view [data-line="${line}"]`).evaluate((element, offsets) => offsets.map(offset => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && offset > node.textContent!.length) { offset -= node.textContent!.length; node = walker.nextNode(); }
      const range = document.createRange(); range.setStart(node!, offset); range.collapse(true);
      const rect = range.getBoundingClientRect();
      return { x: rect.x, y: rect.y + rect.height / 2 };
    }), [from, to]);
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    await page.mouse.move(points[1].x, points[1].y, { steps: 12 });
    await page.mouse.up();
  }
  await drag(2, 2, 8);
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('return');
  await drag(1, 7, 15);
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('function');
  await file.getByRole('button', { name: 'Dock window', exact: true }).click();
  await drag(2, 13, 9);
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('true');
  await page.locator('.code-file-view [data-column-number="1"]').click();
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('export function check() {');
  await page.locator('.code-file-view [data-column-number="4"]').click();
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('export function check() {');
  await page.getByLabel('Message', { exact: true }).fill('Explain this');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Explain this');
  expect((await lastRequest()).fileQuote.exact).toBe('export function check() {');
});

test('file roots navigate, reset, and reveal a nested file without losing drafts or changing workspace', async ({ page }) => {
  const code = 'export const answer = 42;\n';
  const base = await filesWorkspace({ 'project/src/deep/target.ts': code, 'outside.md': '# Outside' });
  for (let i = 0; i < 45; i++) await writeFile(join(base, 'project', 'src', 'deep', `a${i}.ts`), code);
  const root = `${base}/project`;
  const doc = await f.register('main.md', `# Main\n\n[Target](${root}/src/deep/target.ts:1)`);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Keep my draft');
  const toggle = page.getByRole('button', { name: 'Show files' });
  const box = await toggle.boundingBox();
  expect(box!.x).toBe(0); expect(box!.y).toBeGreaterThanOrEqual(49);
  await expect(page.locator('.topbar').getByRole('button', { name: 'Show files' })).toHaveCount(0);
  await page.locator('#document').getByRole('link', { name: 'Target' }).click();
  const file = page.getByRole('dialog', { name: 'File: src/deep/target.ts', exact: true });
  await expect(file.locator('pre code')).toContainText(code.trim());
  await file.getByRole('button', { name: 'Show in file browser' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  const selected = panel.getByTitle('src/deep/target.ts', { exact: true });
  await expect(selected).toBeFocused();
  await expect(selected).toHaveClass(/active/);
  await expect(selected).toBeInViewport();
  await expect(panel.getByRole('button', { name: 'Go to parent folder' })).toBeVisible();
  await panel.getByRole('searchbox', { name: 'Filter files' }).fill('no match');
  await expect(panel).toContainText('Folders that are not expanded are not searched');
  await file.getByRole('button', { name: 'Show in file browser' }).click();
  await expect(selected).toBeFocused();
  await panel.getByRole('button', { name: 'Go to parent folder' }).click();
  await expect(panel.getByRole('button', { name: 'Change visible root' })).toHaveText(base);
  await expect(panel.getByTitle('outside.md', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Change visible root' }).click();
  await panel.getByRole('textbox', { name: 'Visible root' }).fill(`${root}/src`);
  await panel.getByRole('textbox', { name: 'Visible root' }).press('Enter');
  await expect(panel.getByRole('button', { name: 'Change visible root' })).toHaveText(`${root}/src`);
  await expect(panel.getByRole('button', { name: 'Up' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Change visible root' }).click();
  await panel.getByRole('button', { name: 'Reset to workspace root', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Change visible root' })).toHaveText(root);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my draft');
  expect((await state()).documents[doc.id].workspace).toBe(root);
  expect(Object.keys((await state()).documents)).toEqual([doc.id]);
  await page.screenshot({ path: '/private/tmp/sidecar-file-navigation.png' });
});

test('file windows share the dock with pinned replies and reopen without duplicates', async ({ page }) => {
  const root = await filesWorkspace({ 'a.md': '# First file\n', 'b.yml': 'enabled: true\n' });
  const doc = await f.register('main.md', '# Main document\n\nKeep this visible.');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('A useful reply');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('log').getByText('A useful reply', { exact: true })).toBeVisible();
  await answer('Keep this reply handy.');
  const reply = page.locator('.messages .message.agent');
  await reply.hover();
  await reply.getByRole('button', { name: 'Pin message', exact: true }).click();
  await page.getByRole('dialog', { name: 'Pinned message', exact: true }).getByRole('button', { name: 'Dock window', exact: true }).click();
  await page.getByLabel('Message', { exact: true }).fill('Unsent draft');
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await panel.getByTitle('a.md', { exact: true }).click();
  const first = page.getByRole('dialog', { name: 'File: a.md', exact: true });
  await expect(first.getByRole('heading', { name: 'First file' })).toBeVisible();
  await expect(page.locator('#document')).toBeVisible();
  await first.getByRole('button', { name: 'Dock window', exact: true }).click();
  await panel.getByTitle('b.yml', { exact: true }).click();
  const second = page.getByRole('dialog', { name: 'File: b.yml', exact: true });
  await expect(second.locator('pre code')).toContainText('enabled: true');
  await expect(page.getByRole('tab', { name: 'a.md', exact: true })).toHaveAttribute('aria-selected', 'true');
  await second.getByRole('button', { name: 'Minimize window', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Expand dock' })).toHaveText('3 windows');
  // Reopening a docked file expands and selects its existing tab.
  await panel.getByTitle('a.md', { exact: true }).click();
  const dock = page.getByRole('region', { name: 'Window dock', exact: true });
  await expect(dock.getByRole('tab')).toHaveCount(3);
  await expect(dock.getByRole('tab', { name: 'a.md', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(dock.getByRole('tab', { name: 'a.md', exact: true })).toBeFocused();
  await expect(dock.getByRole('heading', { name: 'First file' })).toBeVisible();
  await expect(first).toHaveCount(0);
  const fileTab = dock.locator('.dock-tab-shell').filter({ has: page.getByRole('tab', { name: 'a.md', exact: true }) });
  await fileTab.getByRole('button', { name: 'Move out of dock' }).click();
  await expect(first).toBeVisible();
  await panel.getByTitle('a.md', { exact: true }).click();
  await expect(first).toHaveCount(1);
  await expect(first).toBeFocused();
  const before = await first.boundingBox();
  await first.getByRole('group', { name: 'Move file window' }).press('Shift+ArrowRight');
  await expect.poll(async () => (await first.boundingBox())!.width).toBe(before!.width + 10);
  await first.getByRole('button', { name: 'Close file window' }).click();
  await expect(first).toHaveCount(0);
  await expect(dock.getByRole('tab')).toHaveCount(2);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Unsent draft');
  expect(Object.keys((await state()).documents)).toEqual([doc.id]);
  expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('# First file\n');
  // The existing one-window setting applies across files and pinned replies.
  await openSettings(page, 'Files');
  await page.getByRole('radio', { name: 'One at a time', exact: true }).check();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(dock.getByRole('tab')).toHaveText(['b.yml']);
  await panel.getByTitle('a.md', { exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect(first).toBeVisible();
  await page.setViewportSize({ width: 360, height: 420 });
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await expect.poll(async () => {
    const rect = await first.boundingBox();
    return !!rect && rect.x >= 0 && rect.x + rect.width <= 360 && rect.y >= 0 && rect.y + rect.height <= 420;
  }).toBe(true);
});

test('typing a draft does not traverse an unchanged file tree', async ({ page }) => {
  // Count real tree-data reads rather than timing the machine or depending on React internals.
  await page.addInitScript(() => {
    const json = Response.prototype.json;
    let reads = 0;
    Object.defineProperty(window, 'fileTreeReads', { get: () => reads });
    Response.prototype.json = async function () {
      const data = await json.call(this);
      if (new URL(this.url).pathname === '/api/files' && Array.isArray(data.entries)) {
        for (const node of data.entries as { name: string }[]) {
          const name = node.name;
          Object.defineProperty(node, 'name', { get: () => { reads++; return name; }, enumerable: true });
        }
      }
      return data;
    };
  });
  const root = await filesWorkspace(Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`file-${i}.md`, `# File ${i}\n`])));
  const doc = await f.register();
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.pressSequentially('closed tree ');
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await expect(panel.locator('.file-tree-item')).toHaveCount(201); // first page plus the parent-folder row
  const reads = await page.evaluate(() => Reflect.get(window, 'fileTreeReads'));
  expect(reads).toBeGreaterThan(0);
  await input.pressSequentially('opened tree ');
  const after = await page.evaluate(() => Reflect.get(window, 'fileTreeReads'));
  expect(after).toBe(reads);
  await expect(input).toHaveValue('closed tree opened tree ');
  await expect.poll(() => page.evaluate(id => {
    const draft = Object.keys(localStorage).find(key => key.startsWith(`sidecar-draft:${id}:`));
    return draft && JSON.parse(localStorage.getItem(draft)!).text;
  }, doc.id)).toBe('closed tree opened tree ');
  await panel.getByTitle('file-0.md', { exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'File: file-0.md', exact: true })).toBeVisible();
  await expect(panel.getByTitle('file-0.md', { exact: true })).toHaveClass(/active/);
});

test('files panel previews workspace files read-only and keeps drafts', async ({ page }) => {
  const root = await filesWorkspace({
    'docs/plan.md': '# Plan heading\n\nPlan body text.\n\n![chart](a.png)\n',
    'page.html': '<p id="static">Static HTML</p><script>document.getElementById("static").textContent = "ran"</script>',
    'flow.mmd': 'graph TD\n  Start --> Finish\n',
    'src.ts': 'export {};\n',
  });
  const doc = await f.register('main.md', '# Main document\n\nMain body passage for comments.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Main body passage');
  await expect(page.getByRole('button', { name: 'Show files' })).toHaveCount(0);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await expect(panel.getByTitle('docs/plan.md', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'docs', exact: true }).click();
  await expect(panel.getByTitle('docs/plan.md', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('page.html', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('src.ts', { exact: true })).toBeVisible();

  await select(page, 'Main body passage');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Draft survives preview');
  await panel.getByTitle('docs/plan.md', { exact: true }).click();
  const preview = page.getByRole('region', { name: 'File preview' });
  await expect(preview.getByRole('heading', { name: 'Plan heading' })).toBeVisible();
  await expect(preview).toContainText('docs/plan.md');
  await expect(page.locator('#document')).toBeVisible();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
  await expect(preview.locator('img').first()).toHaveAttribute('src', /[?&]document=&/);
  await page.evaluate(() => {
    const text = [...document.querySelectorAll('.file-preview p')].find(p => p.textContent === 'Plan body text.')!.firstChild!;
    const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 4);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
  });
  await page.keyboard.press('c');
  await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
  await page.getByRole('dialog', { name: 'File: docs/plan.md', exact: true }).getByRole('button', { name: 'Close file window' }).click();

  await panel.getByTitle('page.html', { exact: true }).click();
  const frame = page.frameLocator('iframe[title="Preview of page.html"]');
  await expect(frame.locator('#static')).toHaveText('Static HTML');
  // Only the nonced shortcut helper may run; the response CSP still blocks the page's own scripts.
  await expect(page.locator('iframe[title="Preview of page.html"]')).toHaveAttribute('sandbox', 'allow-scripts');
  // That block is reported once on the console; every other page error still fails the test.
  const blocked = pageErrors.filter(message => /^Executing inline script violates the following Content Security Policy directive 'script-src 'nonce-[^']+''/.test(message));
  expect(blocked).toHaveLength(1);
  pageErrors = pageErrors.filter(message => !blocked.includes(message));
  await page.getByRole('dialog', { name: 'File: page.html', exact: true }).getByRole('button', { name: 'Close file window' }).click();
  await panel.getByTitle('flow.mmd', { exact: true }).click();
  await expect(preview.locator('svg').first()).toBeVisible();

  await page.getByRole('dialog', { name: 'File: flow.mmd', exact: true }).getByRole('button', { name: 'Close file window' }).click();
  await expect(page.locator('#document')).toBeVisible();
  await select(page, 'Main body passage');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByLabel('Comment', { exact: true })).toHaveValue('Draft survives preview');
  expect(Object.keys((await state()).documents)).toEqual([doc.id]);
  await page.reload();
  await expect(page.getByRole('complementary', { name: 'Files' })).toBeVisible();
});

test('JSON and YAML file previews preserve literal content and indentation as highlighted code', async ({ page }) => {
  const json = '{\n  "label": "**literal** <b>text</b>",\n  "fence": "```",\n  "nested": {\n    "enabled": true\n  }\n}';
  const yaml = '# Keep this comment\nnested:\n  label: "**literal** <b>text</b>"\n  items:\n    - first\n    - second';
  const files = { 'data.JSON': json, 'config.YML': yaml, 'config.yaml': yaml };
  const root = await filesWorkspace(files);
  const doc = await f.register();
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const preview = page.getByRole('region', { name: 'File preview' });
  for (const [path, source, language] of [['data.JSON', json, 'json'], ['config.YML', yaml, 'yaml'], ['config.yaml', yaml, 'yaml']]) {
    await page.getByRole('complementary', { name: 'Files' }).getByTitle(path, { exact: true }).click();
    const code = preview.locator('pre code');
    await expect(code).toBeVisible();
    await expect.poll(async () => (await code.locator('[data-line]').allTextContents()).join('\n')).toBe(source);
    await expect(code.locator('span[style]').first()).toBeVisible();
    await expect(preview.locator('strong, b, h1, ul')).toHaveCount(0);
    await page.getByRole('dialog', { name: `File: ${path}`, exact: true }).getByRole('button', { name: 'Close file window' }).click();
  }
});

test('files panel handles empty workspaces, its own document and conversation navigation', async ({ page }) => {
  const empty = await filesWorkspace({});
  const root = await filesWorkspace({ 'nav.md': '# Navigation\n\nQuoted passage text.\n', 'a.md': '# A file\n' });
  const doc = await (await f.agent('/agent/documents', { path: join(root, 'nav.md'), workspace: empty })).json();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await expect(panel).toContainText('No files in this folder.');
  await expect(panel).not.toContainText('Settings');

  // A new declaration re-roots the open panel through the live state update.
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await expect(panel.getByTitle('nav.md', { exact: true })).toBeVisible();
  await writeFile(join(root, 'b.md'), '# B file\n');
  await panel.getByRole('button', { name: 'Refresh files' }).click();
  await expect(panel.getByTitle('b.md', { exact: true })).toBeVisible();

  await select(page, 'Quoted passage text');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('About this passage');
  await page.getByRole('button', { name: 'Send comment', exact: true }).click();
  await expect(page.getByRole('log').getByText('About this passage', { exact: true })).toBeVisible();
  await answer('Noted.');
  await panel.getByTitle('a.md', { exact: true }).click();
  const preview = page.getByRole('region', { name: 'File preview' });
  await expect(preview.getByRole('heading', { name: 'A file' })).toBeVisible();
  await page.getByRole('log').getByText('Quoted passage text').first().click();
  await expect(preview).toBeVisible();
  await expect(page.locator('#document')).toBeVisible();
  await panel.getByTitle('a.md', { exact: true }).click();
  await expect(preview).toBeVisible();
  // The backing file can also be read in its own window without registering another document.
  await panel.getByTitle('nav.md', { exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'File: nav.md', exact: true }).getByRole('heading', { name: 'Navigation' })).toBeVisible();
  await expect(page.locator('#document')).toBeVisible();
});

test('file previews attach a file quote after the conversation pane toggles', async ({ page }) => {
  const root = await filesWorkspace({ 'other.md': '# Other\n\nOther text.\n' });
  const doc = await f.register('main.md', '# Main\n\nAttach this passage please.\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Attach this passage');
  await page.getByRole('button', { name: 'Show files' }).click();
  await page.getByRole('complementary', { name: 'Files' }).getByTitle('other.md', { exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'File preview' })).toBeVisible();
  await page.getByRole('button', { name: 'Hide conversations' }).click();
  await page.getByRole('button', { name: 'Show conversations' }).click();
  await page.getByRole('dialog', { name: 'File: other.md', exact: true }).focus();
  await page.evaluate(() => {
    const text = document.querySelector('.file-preview p')!.firstChild!;
    const range = document.createRange(); range.selectNodeContents(text);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    document.querySelector('.file-preview article')!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }));
  });
  await expect(page.locator('.annotation-toolbar')).toHaveCount(0);
  await page.keyboard.press('c');
  await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
  await expect(page.locator('.draft-selection')).toContainText('other.md');
  await expect(page.locator('.draft-selection')).toContainText('Other text.');
});

test('File window line quote: a Markdown file selection is a source slice with lines and goes stale when the text is removed', async ({ page }) => {
  const root = await filesWorkspace({ 'note.md': '# Note\n\nHello **world** again.\n' });
  const doc = await f.register('main.md', '# Main\n\nBody.\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  await page.getByRole('complementary', { name: 'Files' }).getByTitle('note.md', { exact: true }).click();
  const preview = page.getByRole('region', { name: 'File preview' });
  await expect(preview.getByRole('heading', { name: 'Note' })).toBeVisible();
  // No hidden rendered-text probe is mounted for docked files.
  await expect(page.locator('[inert]')).toHaveCount(0);
  await page.evaluate(() => {
    const p = document.querySelector('.file-preview p')!;
    const range = document.createRange(); range.setStart(p.firstChild!, 0); range.setEnd(p.querySelector('strong')!.firstChild!, 3);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    document.querySelector('.file-preview article')!.dispatchEvent(new Event('mouseup', { bubbles: true }));
  });
  const input = page.getByLabel('Message', { exact: true });
  await expect(page.locator('.draft-selection')).toContainText('note.md:3');
  await input.fill('About this'); await input.press('Enter'); await expect(input).toHaveValue('');
  expect((await lastRequest()).fileQuote).toEqual({ path: `${root}/note.md`, kind: 'doc', exact: 'Hello **wor', startLine: 3, endLine: 3 });
  await answer('Noted.');
  await expect(page.locator('.sidebar .passage-context .changed')).toHaveCount(0);
  await writeFile(join(root, 'note.md'), '# Note\n\nEntirely different.\n');
  await expect(page.locator('.sidebar .passage-context .changed')).toHaveText('Selection changed', { timeout: 10000 });
});

test('Original view source: a quote saved before a file change still shows and paints on Show original', async ({ page }) => {
  const markdown = '# Review\n\nKeep **this bold** passage.\n';
  const doc = await f.register('orig-source.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Where?'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"**this bold** passage"}]}]]\nSee [it](#selection-1).');
  await page.locator('.sidebar').getByRole('link', { name: 'it', exact: true }).click();
  await expect(page.locator('#document mark')).toHaveText(['this bold', ' passage']);
  await writeFile(doc.path, '# Review\n\nKeep something else.\n');
  await expect(page.getByText('Passage changed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'View original document', exact: true }).click();
  await expect(page.locator('.original-document mark')).toHaveText(['this bold', ' passage']);
});

test('opened files retain their own roots when the document workspace changes', async ({ page }) => {
  const first = await filesWorkspace({ 'a.md': '# From first root\n' });
  const second = await filesWorkspace({ 'a.md': '# From second root\n' });
  const doc = await f.register('main.md', '# Main\n\nBody.\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: first });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' }), preview = page.getByRole('region', { name: 'File preview' });
  await panel.getByTitle('a.md', { exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'From first root' })).toBeVisible();
  await f.agent('/agent/documents', { path: doc.path, workspace: second });
  await expect(panel.getByRole('button', { name: 'Change visible root' })).toHaveText(second);
  await expect(preview.getByRole('heading', { name: 'From first root' })).toBeVisible();
  await page.getByRole('dialog', { name: 'File: a.md', exact: true }).getByRole('button', { name: 'Close file window' }).click();
  await panel.getByTitle('a.md', { exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'From second root' })).toBeVisible();
  await writeFile(join(second, 'a.md'), '# Edited on disk\n');
  await panel.getByTitle('a.md', { exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'Edited on disk' })).toBeVisible();
});

test('files panel never shows Plannotator settings hint while loading', async ({ page }) => {
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.body?.textContent?.includes('No directories configured')) (window as unknown as { sawHint: boolean }).sawHint = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  const root = await filesWorkspace({ 'a.md': '# A\n' });
  const doc = await f.register('main.md', '# Main\n\nBody.\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  await expect(page.getByRole('complementary', { name: 'Files' }).getByTitle('a.md', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sawHint?: boolean }).sawHint ?? false)).toBe(false);
});

test('whitespace-padded code links in replies open a file window and preserve the draft', async ({ page, context }) => {
  const root = await filesWorkspace({ 'src/evidence.ts': 'export function readQueueAdmissionIdentity() {\n  return true;\n}\n' });
  const doc = await f.register();
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Where is the reader?'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer(`See [readQueueAdmissionIdentity]( ${root}/src/evidence.ts:2 ).`);
  const link = page.getByRole('log').getByRole('link', { name: 'readQueueAdmissionIdentity', exact: true });
  await expect(link).toBeVisible();
  await input.fill('Keep this question');
  await link.click();
  const file = page.getByRole('dialog', { name: 'File: src/evidence.ts', exact: true });
  await expect(file.locator('pre code')).toContainText('return true;');
  await expect(input).toHaveValue('Keep this question');
  expect(page.url()).toContain(`document=${doc.id}`);
  expect(context.pages()).toHaveLength(1);
});

test('Markdown line links in documents and replies show source lines and preserve drafts', async ({ page, context }) => {
  const root = await filesWorkspace({
    'docs/main.md': '# Main\n\nRead [the relative README](README.md:3-4#target).\n',
    'docs/README.md': '# Reference heading\n\nReference body.\n',
  });
  const doc = await (await f.agent('/agent/documents', { path: join(root, 'docs/main.md'), workspace: root })).json();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Keep this draft');
  const file = page.getByRole('dialog', { name: 'File: docs/README.md', exact: true });
  await page.locator('#document').getByRole('link', { name: 'the relative README', exact: true }).click();
  await expect(file.locator('pre code')).toContainText('# Reference heading');
  await expect(file.getByRole('button', { name: 'Hide referenced lines' })).toBeVisible();
  await expect(input).toHaveValue('Keep this draft');
  await file.getByRole('button', { name: 'Close file window' }).click();
  await input.fill('Where is the rule?'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer(`It is [recorded in the semantic graph README](${root}/docs/README.md:11). Also [padded path]( ${root}/docs/README.md:3-4 ) and [external README](https://example.com/README.md:11).`);
  await input.fill('Keep my follow-up');
  for (const name of ['recorded in the semantic graph README', 'padded path']) {
    await page.getByRole('log').getByRole('link', { name, exact: true }).click();
    await expect(file.locator('pre code')).toContainText('# Reference heading');
    if (name === 'recorded in the semantic graph README') await expect(file.getByRole('status')).toContainText('outside this file');
    else await expect(file.locator('[data-file-reference]')).toHaveCount(2);
    await expect(input).toHaveValue('Keep my follow-up');
    await file.getByRole('button', { name: 'Close file window' }).click();
  }
  const external = page.getByRole('link', { name: 'external README', exact: true });
  await context.route('https://example.com/README.md:11', route => route.fulfill({ contentType: 'text/plain', body: 'External destination' }));
  const opened = context.waitForEvent('page');
  await external.click();
  const externalPage = await opened;
  await expect(externalPage).toHaveURL('https://example.com/README.md:11');
  await expect(file).toHaveCount(0);
  await externalPage.close();
  expect(page.url()).toContain(`document=${doc.id}`);
  expect(context.pages()).toHaveLength(1);
});

test('file links in documents and replies open explicitly chosen files beyond the workspace too', async ({ page, context }) => {
  const outside = await filesWorkspace({ 'far.md': '# Far\n' });
  const root = await filesWorkspace({
    'docs/main.md': `# Main\n\nRead [the sibling](sibling.md), [the app](../src/app.ts:1), and \`src/app.ts:1\`.\n\nAlso [far doc](${outside}/far.md).\n`,
    'docs/sibling.md': '# Sibling heading\n',
    'docs/guide.md': '# Guide heading\n',
    'src/app.ts': 'export const answer = 42;\n',
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const doc = await (await f.agent('/agent/documents', { path: join(root, 'docs', 'main.md'), workspace: root })).json();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const article = page.locator('#document'), preview = page.getByRole('region', { name: 'File preview' });
  await article.getByRole('link', { name: 'the sibling' }).click();
  await expect(preview.getByRole('heading', { name: 'Sibling heading' })).toBeVisible();
  expect(page.url()).toContain(`document=${doc.id}`);
  await page.getByRole('dialog', { name: 'File: docs/sibling.md', exact: true }).getByRole('button', { name: 'Close file window' }).click();

  await article.getByRole('link', { name: 'the app' }).click();
  await expect(page.getByText('export const answer = 42;')).toBeVisible();
  await page.getByRole('dialog', { name: 'File: src/app.ts', exact: true }).getByRole('button', { name: 'Close file window' }).click();
  await expect(page.getByText('export const answer = 42;')).toHaveCount(0);
  await article.getByText('src/app.ts:1', { exact: true }).click();
  await expect(page.getByText('export const answer = 42;')).toBeVisible();
  await page.getByRole('dialog', { name: 'File: src/app.ts', exact: true }).getByRole('button', { name: 'Close file window' }).click();

  await article.getByRole('link', { name: 'far doc' }).click();
  await expect(preview.getByRole('heading', { name: 'Far', exact: true })).toBeVisible();
  await preview.getByRole('button', { name: 'Show in file browser' }).click();
  await expect(page.getByRole('button', { name: 'Change visible root' })).toHaveText(outside);
  await expect(page.locator('.file-tree-item.active')).toHaveAttribute('title', 'far.md');
  await page.getByRole('dialog', { name: 'File: far.md', exact: true }).getByRole('button', { name: 'Close file window' }).click();

  await page.getByLabel('Message', { exact: true }).fill('Where is the guide?');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('log').getByText('Where is the guide?', { exact: true })).toBeVisible();
  await answer(`See [the guide](${root}/docs/guide.md).`);
  await page.getByRole('log').getByRole('link', { name: 'the guide' }).click();
  await expect(preview.getByRole('heading', { name: 'Guide heading' })).toBeVisible();

  const bare = await f.register('bare.md', '# Bare\n\nSee [a file](/tmp/elsewhere.md).\n');
  await page.goto(`${f.url}/?document=${bare.id}`);
  await page.locator('#document').getByRole('link', { name: 'a file' }).click();
  await expect(preview).toContainText('This document has no recorded workspace');
});


test('streaming and control heartbeats do not redownload history; delayed refreshes cannot rewind a reply', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Stream efficiently'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  await f.agent(`/agent/requests/${request.id}/claim`, {});
  const route = { requestId: request.id, documentId: doc.id, threadId: request.threadId };
  const markers = await (await f.agent('/agent/streams', route)).json();
  const emit = (index: number, delta: string, final = false) => f.agent('/agent/stream-events', {
    ownerKey: ownerKey(f.owner), messageId: 'efficient-reply', turnId: 'efficient-turn', index, delta, final,
  });
  await emit(0, markers.prefix + 'Start');
  await expect(page.locator('.message.agent').getByText('Start', { exact: true })).toBeVisible();
  // Let initial document registration/selection settle before counting stream traffic.
  await page.waitForTimeout(150);
  let downloads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/state') downloads++; });
  for (let i = 1; i <= 5; i++) {
    await emit(i, ` chunk${i}`);
    await f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event: 'poll', turnId: 'efficient-turn', activity: 'busy' });
    await expect(page.locator('.message.agent')).toContainText(`chunk${i}`);
  }
  expect(downloads).toBe(0);

  let release!: () => void, captured!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { captured = resolve; });
  await page.route('**/api/state', async route => {
    const response = await route.fetch(); captured(); await hold; await route.fulfill({ response });
  }, { times: 1 });
  try {
    await f.view(`/api/documents/${doc.id}/title`, { title: 'Renamed during stream' }, 'PATCH');
    await ready;
    await emit(6, ' newest');
    await expect(page.locator('.message.agent')).toContainText('newest');
    release();
    await expect(page).toHaveTitle('Renamed during stream');
    await expect(page.locator('.message.agent')).toContainText('newest');
  } finally { release(); }
  await input.fill('Keep this draft across reconnect');
  await page.context().setOffline(true);
  await emit(7, ' offline');
  await page.context().setOffline(false);
  await expect(page.locator('.message.agent')).toContainText('newest offline');
  await expect(input).toHaveValue('Keep this draft across reconnect');
  await emit(8, ' complete' + markers.suffix, true);
  await expect(page.locator('.message.agent')).toContainText('newest offline complete');
  await expect.poll(async () => (await state()).requests[request.id].status).toBe('completed');
  await expect(page.locator('.message.agent')).toHaveCount(1);
});


test('streamed progress and final text remain visible until their saved messages arrive', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Keep the reply visible'); await input.press('Enter');
  await expect(input).toHaveValue('');
  const request = await lastRequest();
  await f.agent(`/agent/requests/${request.id}/claim`, {});
  const markers = await (await f.agent('/agent/streams', { requestId: request.id, documentId: doc.id, threadId: request.threadId })).json();
  const emit = (messageId: string, index: number, delta: string, final = false) => f.agent('/agent/stream-events', {
    ownerKey: ownerKey(f.owner), messageId, turnId: 'slow-history', index, delta, final,
  });
  for (const [messageId, text, boundaries] of [['progress', 'Checking the document', markers.progress], ['final', 'Here is the answer', markers]] as const) {
    await emit(messageId, 0, boundaries.prefix + text);
    await expect(page.locator('.message.agent').getByText(text, { exact: true })).toHaveCount(1);
    let release!: () => void, captured!: () => void, applied!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { captured = resolve; });
    const delivered = new Promise<void>(resolve => { applied = resolve; });
    const url = '**/api/state';
    const handler = async (route: import('@playwright/test').Route) => {
      const response = await route.fetch(); captured(); await hold; await route.fulfill({ response }); applied();
    };
    await page.route(url, handler);
    try {
      await emit(messageId, 1, boundaries.suffix, true);
      await ready;
      // Deliberately leave the saved replacement in flight while the runtime event renders.
      await page.waitForTimeout(150);
      await expect(page.locator('.message.agent').getByText(text, { exact: true })).toHaveCount(1);
      release();
    } finally { release(); await delivered; await page.unroute(url, handler); }
    await expect(page.locator('.message.agent').getByText(text, { exact: true })).toHaveCount(1);
  }
  await expect(page.locator('.message.agent')).toHaveCount(2);
});


test('Cloudflare settings show configured provider without publishing it, and malformed config leaves local controls usable', async ({ page }) => {
  const path = join(f.directory, 'config.json'), previous = process.env.SIDECAR_CONFIG;
  process.env.SIDECAR_CONFIG = path;
  cleanup.push(async () => { if (previous === undefined) delete process.env.SIDECAR_CONFIG; else process.env.SIDECAR_CONFIG = previous; });
  await writeFile(path, JSON.stringify({ tunnel: { provider: 'cloudflare', publicUrl: 'https://sidecar.example.com', configPath: '/private/example/tunnel.yml' } }));
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Access');
  await expect(page.getByRole('heading', { name: 'Internet (Cloudflare)' })).toBeVisible();
  await expect(page.getByText('Configured address: https://sidecar.example.com', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Allow access on local network' })).not.toBeChecked();
  await expect(page.getByRole('link', { name: /^https:\/\/sidecar\.example/ })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Allow access on local network' }).click();
  await expect(page.getByLabel('Public HTTPS URL', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('ngrok command')).toHaveCount(0);
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await writeFile(path, '{broken');
  await openSettings(page, 'Access');
  await expect(page.getByRole('alert')).toContainText('Sidecar config');
  await page.getByRole('checkbox', { name: 'Allow access on local network' }).click();
  await expect(page.getByRole('checkbox', { name: 'Allow access on local network' })).not.toBeChecked();
});

async function prepareCompact(requestId: string) {
  await f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event: 'poll', turnId: 'compact-turn', activity: 'busy', protocol: 'sc1' });
  const response = await fetch(`${f.url}/agent/requests/${requestId}/prepare`, { method: 'POST', headers: { 'X-Sidecar-Token': f.token, 'Content-Type': 'application/json', 'X-Sidecar-Protocol': 'sc1' }, body: '{}' });
  expect(response.status).toBe(200);
  const event = await response.json(); expect(event.type).toBe('sc.request'); expect(event.stream).toBeUndefined();
  await f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event: 'received', turnId: 'compact-turn', requestIds: [event.requestId], protocol: 'sc1' });
  return (messageId: string, text: string) => f.agent('/agent/stream-events', { ownerKey: ownerKey(f.owner), turnId: 'compact-turn', messageId, index: 0, delta: text.replaceAll('REQUEST', event.requestId), final: true });
}
test('compact replies preserve message UI and hide protocol metadata', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register('compact.md', '# Review\n\nThe client retries three times.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Propose a change'); await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  const request = await lastRequest(), emit = await prepareCompact(request.id);
  await emit('progress', '[[scp:REQUEST]]\nChecking the passage.\n[[/scp:REQUEST]]');
  await expect(page.getByRole('log')).toContainText('Checking the passage.');
  await emit('final', '[[sc:REQUEST]]\n[[sc-meta {"threadTitle":"Retry review","highlights":[{"exact":"The client retries three times.","proposal":{"before":"The client retries three times.","after":"The client retries twice."}}]}]]\nReview [this change](#selection-1).\n[[/sc:REQUEST]]');
  await expect(page.locator('.sidebar .proposal-card')).toBeVisible();
  await expect(page.getByRole('log')).toContainText('Review this change.');
  await expect(page.locator('.sidebar')).toContainText('Retry review');
  await expect(page.locator('#document mark')).toContainText('The client retries three times.');
  await expect(page.getByRole('log')).not.toContainText('sc-meta');
  expect((await state()).requests[request.id].status).toBe('completed');
  await page.reload(); await expect(page.getByRole('log')).toContainText('Checking the passage.');
  await expect(page.locator('.sidebar .proposal-card')).toBeVisible();
});
test('compact interrupted replies retain progress and Stop state', { tag: '@manual-delivery' }, async ({ page }) => {
  const doc = await f.register(); await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Explain'); await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  const request = await lastRequest(), emit = await prepareCompact(request.id);
  await expect(page.getByRole('button', { name: 'Stop agent', exact: true })).toBeEnabled();
  await emit('progress', '[[scp:REQUEST]]\nInspecting now.\n[[/scp:REQUEST]]');
  await emit('partial', '[[sc:REQUEST]]\nPartial **answer**');
  await f.agent('/agent/control', { ownerKey: ownerKey(f.owner), event: 'interrupted', turnId: 'compact-turn' });
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(page.getByRole('log')).toContainText('Inspecting now.'); await expect(page.getByRole('log')).toContainText('Partial answer');
  expect((await state()).requests[request.id].status).toBe('stopped');
  await page.reload(); await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(page.getByRole('log')).not.toContainText('[[sc');
});

async function gitWorkspace() {
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util');
  const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd });
  const paragraphs = (word: string) => Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1} about ${word} stays the same.`).join('\n\n');
  const spec = `# Spec\n\n${paragraphs('specs')}\n`;
  const root = await filesWorkspace({
    'docs/spec.md': spec, 'src/a.ts': 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n',
    'src/sub/b.ts': 'export const b = 1;\n', 'other/x.md': '# Other\n',
  });
  await git(root, 'init', '-b', 'main'); await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'initial');
  await writeFile(join(root, 'docs/spec.md'), spec.replace('Paragraph 5 about specs stays the same.', 'Paragraph 5 about **requirements** changed here.').replace('Paragraph 11 about specs stays the same.', 'Paragraph 11 was rewritten.'));
  await writeFile(join(root, 'src/a.ts'), 'export const one = 1;\nexport const two = 20;\nexport const three = 3;\nexport const four = 4;\n');
  await writeFile(join(root, 'docs/new.md'), '# New file\n\nFresh content.\n');
  return { root, git };
}

test('explorer loads folders lazily, keeps expansion across roots, and lists changed files in one window', async ({ page }) => {
  const { root } = await gitWorkspace();
  const doc = await f.register('main.md', '# Main\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  const listed: string[] = [];
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname === '/api/files') listed.push(url.searchParams.get('dir')!); });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  // Folders with changes open themselves; the rest stay unloaded until asked.
  await expect(panel.getByTitle('docs/spec.md', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('src/a.ts', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('other/x.md', { exact: true })).toHaveCount(0);
  expect(listed).not.toContain(`${root}/other`);
  await expect(panel.getByRole('button', { name: '3 changed +' })).toBeVisible();
  await expect(panel.getByRole('button', { name: '2 changed files in docs' })).toBeVisible();
  // An explicit choice wins over auto-expansion and survives a change of root.
  await panel.getByRole('button', { name: 'docs', exact: true }).click();
  await expect(panel.getByTitle('docs/spec.md', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'other', exact: true }).click();
  await expect(panel.getByTitle('other/x.md', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Go to parent folder' }).click();
  await expect(panel.getByRole('button', { name: 'Change visible root' })).not.toHaveText(root);
  await panel.getByRole('button', { name: 'Change visible root' }).click();
  await panel.getByRole('button', { name: 'Reset to workspace root' }).click();
  await expect(panel.getByRole('button', { name: 'Change visible root' })).toHaveText(root);
  await expect(panel.getByTitle('other/x.md', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('docs/spec.md', { exact: true })).toHaveCount(0);
  expect(listed.filter(dir => dir === `${root}/other`)).toHaveLength(1);

  const changes = page.getByRole('dialog', { name: 'Changed files', exact: true });
  await panel.getByRole('button', { name: '3 changed +' }).click();
  await expect(changes.getByRole('button', { name: /docs\/spec\.md/ })).toBeVisible();
  await expect(changes.getByRole('button', { name: /docs\/new\.md/ })).toBeVisible();
  await expect(changes.getByRole('button', { name: /src\/a\.ts/ })).toBeVisible();
  // Another scope retargets the same window.
  await panel.getByRole('button', { name: '1 changed file in src' }).click();
  await expect(page.getByRole('dialog', { name: 'Changed files', exact: true })).toHaveCount(1);
  await expect(changes.getByRole('button', { name: /a\.ts/ })).toBeVisible();
  await expect(changes.getByRole('button', { name: /spec\.md/ })).toHaveCount(0);
  // Opening a listed file opens it, reveals it in the explorer, and leaves the list open.
  await changes.getByRole('button', { name: /a\.ts/ }).click();
  await expect(page.getByRole('dialog', { name: 'File: src/a.ts', exact: true })).toBeVisible();
  await expect(panel.getByTitle('src/a.ts', { exact: true })).toBeFocused();
  await expect(changes).toBeVisible();
  await page.getByRole('button', { name: 'Close changed files window' }).click();
  await expect(changes).toHaveCount(0);
});

test('Show diff defaults on for changed files and line quotes only come from the current file', async ({ page }) => {
  const { root } = await gitWorkspace();
  const doc = await f.register('main.md', '# Main\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await panel.getByTitle('src/a.ts', { exact: true }).click();
  const file = page.getByRole('dialog', { name: 'File: src/a.ts', exact: true });
  await expect(file.getByRole('checkbox', { name: 'Show diff' })).toBeChecked();
  await expect(file.locator('[data-line-type="change-deletion"][data-line]')).toContainText('two = 2;');
  await file.locator('[data-line-type="change-deletion"][data-column-number="2"]').click();
  await expect(page.locator('.draft-selection')).toHaveCount(0);
  await file.locator('[data-line-type="change-addition"][data-column-number="2"]').click();
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('export const two = 20;');
  // Dragging across deleted and current lines keeps only current-file lines.
  await file.locator('[data-line-type="context"][data-column-number="1"]').click();
  await expect(page.locator('.draft-selection .quote-excerpt')).toHaveText('export const one = 1;');
  await file.getByRole('checkbox', { name: 'Show diff' }).uncheck();
  await expect(file.locator('pre code')).toContainText('two = 20;');
  await panel.getByRole('button', { name: 'sub', exact: true }).click();
  await panel.getByTitle('src/sub/b.ts', { exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'File: src/sub/b.ts', exact: true }).getByRole('checkbox', { name: 'Show diff' })).not.toBeChecked();
});

test('Markdown diff marks words, folds unchanged blocks, navigates changes, and quotes only current text', async ({ page }) => {
  const { root } = await gitWorkspace();
  const doc = await f.register('main.md', '# Main\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  await page.getByRole('complementary', { name: 'Files' }).getByTitle('docs/spec.md', { exact: true }).click();
  const file = page.getByRole('dialog', { name: 'File: docs/spec.md', exact: true });
  await expect(file.locator('del.plan-diff-word-removed').first()).toContainText('specs');
  await expect(file.locator('ins.plan-diff-word-added').first()).toContainText('requirements');
  await expect(file.locator('.plan-diff-added, .plan-diff-modified')).toHaveCount(2);
  const folds = file.getByRole('button', { name: /unchanged blocks/ });
  await expect(folds).toHaveCount(2);
  await expect(file).not.toContainText('Paragraph 2 about specs');
  await folds.first().click();
  await expect(file).toContainText('Paragraph 2 about specs');
  await expect(folds).toHaveCount(1);
  // Navigation by buttons and by n / p while the window has focus.
  await expect(file.getByRole('status', { name: 'Change position' })).toHaveText('0/2');
  await file.getByRole('button', { name: 'Next change' }).click();
  await expect(file.getByRole('status', { name: 'Change position' })).toHaveText('1/2');
  await expect(file.locator('.md-diff-unit.is-current')).toContainText('requirements');
  await file.focus();
  await page.keyboard.press('n');
  await expect(file.getByRole('status', { name: 'Change position' })).toHaveText('2/2');
  await expect(file.locator('.md-diff-unit.is-current')).toContainText('rewritten');
  await page.keyboard.press('p');
  await expect(file.getByRole('status', { name: 'Change position' })).toHaveText('1/2');
  // A selection across removed words quotes only the current text.
  await file.locator('.md-diff-unit.is-current').evaluate(unit => {
    const range = document.createRange(), article = unit.closest('article')!;
    range.selectNodeContents(unit);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    article.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const quote = page.locator('.draft-selection .quote-excerpt');
  await expect(quote).toContainText('requirements');
  await expect(quote).not.toContainText('specs');
  await file.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(file.locator('diffs-container')).toBeVisible();
});

test('base comparison excludes base-only commits, persists on the document, and reports freshness', async ({ page }) => {
  const { root, git } = await gitWorkspace();
  await git(root, 'checkout', '-b', 'feature'); await git(root, 'add', '-A'); await git(root, 'commit', '-m', 'feature work');
  await git(root, 'checkout', 'main'); await writeFile(join(root, 'other/x.md'), '# Other changed on main\n');
  await git(root, 'commit', '-am', 'main moves'); await git(root, 'checkout', 'feature');
  const doc = await f.register('main.md', '# Main\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await expect(panel.getByRole('button', { name: /^Uncommitted/ })).toBeVisible();
  await expect(panel.getByRole('button', { name: /changed \+/ })).toHaveCount(0);
  await panel.getByRole('button', { name: /^Uncommitted/ }).click();
  const popover = panel.getByRole('dialog', { name: 'Comparison' });
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await panel.getByRole('button', { name: /^Uncommitted/ }).click();
  await popover.getByRole('radio', { name: 'Base branch' }).check();
  await expect(panel).toContainText('Choose a base branch');
  await popover.getByRole('combobox', { name: 'Base branch' }).fill('main');
  await popover.getByRole('button', { name: 'Set', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'vs main ▾' })).toBeVisible();
  await expect(panel.getByRole('button', { name: '3 changed +' })).toBeVisible();
  await expect(popover).toContainText('1 base commit not incorporated');
  await expect(popover).toContainText('Compared with main at');
  await expect.poll(async () => (await state()).documents[doc.id].baseBranch).toBe('main');
  await page.mouse.click(700, 400);
  await expect(popover).toHaveCount(0);
  await panel.getByRole('button', { name: '3 changed +' }).click();
  const changes = page.getByRole('dialog', { name: 'Changed files', exact: true });
  await expect(changes.getByRole('button', { name: /docs\/spec\.md/ })).toBeVisible();
  await expect(changes).not.toContainText('x.md');
  await page.reload();
  // The panel stays open across reloads; the document's base branch selects the comparison again.
  await expect(page.getByRole('complementary', { name: 'Files' }).getByRole('button', { name: 'vs main ▾' })).toBeVisible();
});

test('window zoom scales HTML independently, keeps chrome fixed, and follows docked tabs', async ({ page }) => {
  const root = await filesWorkspace({ 'diagram.html': '<div id="box" style="width:100px;height:20px;background:red">Diagram</div>', 'other.md': '# Other file' });
  const doc = await f.register('zoom.md', `# Zoom review\n\n[Diagram](${root}/diagram.html) · [Other](${root}/other.md)`);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('link', { name: 'Diagram', exact: true }).click();
  const first = page.getByRole('dialog', { name: 'File: diagram.html', exact: true });
  const box = first.frameLocator('iframe').locator('#box');
  await expect(box).toBeVisible();
  const geometry = await first.boundingBox(), header = await first.locator('header').boundingBox();
  await first.getByRole('button', { name: 'Zoom out', exact: true }).click({ clickCount: 2 });
  await expect(first.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('50%');
  // Playwright reports iframe-child bounds in the child viewport's CSS pixels.
  // Map those pixels to the displayed frame; a 100px diagram should occupy 50 screen pixels.
  const frameWidth = (await first.locator('iframe').boundingBox())!.width;
  const viewportWidth = await box.evaluate(() => innerWidth);
  expect((await box.boundingBox())!.width * frameWidth / viewportWidth).toBeCloseTo(50, 0);
  expect(await first.boundingBox()).toEqual(geometry);
  expect(await first.locator('header').boundingBox()).toEqual(header);
  await first.getByRole('button', { name: 'Adjust content zoom', exact: true }).click();
  const popover = page.getByRole('dialog', { name: 'Content zoom', exact: true });
  const slider = popover.getByRole('slider', { name: 'Zoom level' });
  const track = (await slider.boundingBox())!;
  await page.mouse.move(track.x + track.width / 4, track.y + track.height / 2); await page.mouse.down();
  await page.mouse.move(track.x + track.width * 0.8, track.y + track.height / 2, { steps: 4 }); await page.mouse.up();
  // Dragging the slider in a floating titlebar must not drag or resize its window.
  expect(await first.boundingBox()).toEqual(geometry);
  await slider.fill('137');
  await expect(first.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('137%');
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue('138');
  await popover.getByRole('button', { name: 'Reset content zoom' }).click();
  await expect(slider).toHaveValue('100');
  await expect(popover.getByRole('button', { name: 'Reset content zoom' })).toBeDisabled();
  await slider.fill('50');
  await slider.press('Escape');
  await expect(popover).toBeHidden();
  await expect(first.getByRole('button', { name: 'Adjust content zoom', exact: true })).toBeFocused();
  await first.getByRole('button', { name: 'Dock window', exact: true }).click();
  const dock = page.getByRole('region', { name: 'Window dock', exact: true });
  await expect(dock.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('50%');
  await page.getByRole('link', { name: 'Other', exact: true }).click();
  const second = page.getByRole('dialog', { name: 'File: other.md', exact: true });
  await expect(second.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('100%');
  await second.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await second.getByRole('button', { name: 'Dock window', exact: true }).click();
  await expect(dock.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('125%');
  await dock.getByRole('tab', { name: 'diagram.html', exact: true }).click();
  await expect(dock.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('50%');
  await dock.getByRole('button', { name: 'Adjust content zoom', exact: true }).click();
  await page.getByRole('dialog', { name: 'Content zoom', exact: true }).getByRole('button', { name: 'Reset content zoom' }).click();
  await page.getByRole('dialog', { name: 'Content zoom', exact: true }).press('Escape');
  await expect(dock.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('100%');
  await dock.getByRole('button', { name: 'Zoom out', exact: true }).click({ clickCount: 3 });
  await expect(dock.getByRole('button', { name: 'Zoom out', exact: true })).toBeDisabled();
  await dock.getByRole('button', { name: 'Adjust content zoom', exact: true }).click();
  await page.getByRole('dialog', { name: 'Content zoom', exact: true }).getByRole('button', { name: 'Reset content zoom' }).click();
  await page.getByRole('dialog', { name: 'Content zoom', exact: true }).press('Escape');
  await dock.getByRole('button', { name: 'Zoom in', exact: true }).click({ clickCount: 4 });
  await expect(dock.getByRole('button', { name: 'Zoom in', exact: true })).toBeDisabled();
  await dock.getByRole('button', { name: 'Close file window', exact: true }).first().click();
  await page.getByRole('link', { name: 'Diagram', exact: true }).click();
  await expect(first.getByRole('button', { name: 'Adjust content zoom', exact: true })).toHaveText('100%');
});

test('pinned reply zoom does not resize the conversation or main document', async ({ page }) => {
  const doc = await f.register('pin-zoom.md', '# Original document\n\nOriginal passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Reply to pin');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log').getByText('Reply to pin', { exact: true })).toBeVisible();
  await answer('A pinned reply.');
  const reply = page.locator('.messages .message.agent');
  await reply.hover(); await reply.getByRole('button', { name: 'Pin message', exact: true }).click();
  const floating = page.getByRole('dialog', { name: 'Pinned message', exact: true });
  const original = await reply.getByText('A pinned reply.', { exact: true }).boundingBox();
  const document = await page.locator('#document').boundingBox();
  const before = await floating.locator('.reference-body').getByText('A pinned reply.', { exact: true }).boundingBox();
  await floating.getByRole('button', { name: 'Zoom in', exact: true }).click();
  expect((await floating.locator('.reference-body').getByText('A pinned reply.', { exact: true }).boundingBox())!.height).toBeGreaterThan(before!.height);
  expect((await reply.getByText('A pinned reply.', { exact: true }).boundingBox())!.height).toBe(original!.height);
  expect((await reply.getByText('A pinned reply.', { exact: true }).boundingBox())!.width).toBe(original!.width);
  expect(await page.locator('#document').boundingBox()).toEqual(document);
});

test('Changed files groups tests and edits local include/exclude rules', async ({ page }) => {
  const { root } = await gitWorkspace();
  await writeFile(join(root, 'src/auth.spec.ts'), 'test("auth", () => {});\n');
  await writeFile(join(root, 'src/auth_test.go'), 'package auth\n');
  await writeFile(join(root, 'src/custom.check.ts'), 'check();\n');
  const config = await mkdtemp(join(tmpdir(), 'sidecar-rules-ui-'));
  const previous = process.env.SIDECAR_CONFIG; process.env.SIDECAR_CONFIG = join(config, 'config.json');
  cleanup.push(async () => { if (previous === undefined) delete process.env.SIDECAR_CONFIG; else process.env.SIDECAR_CONFIG = previous; await rm(config, { recursive: true, force: true }); });
  const doc = await f.register('main.md', '# Changed files grouping\n\nReview source and test changes separately.\n');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  await page.getByRole('complementary', { name: 'Files' }).getByRole('button', { name: '6 changed +' }).click();
  const changes = page.getByRole('dialog', { name: 'Changed files', exact: true });
  await changes.getByRole('button', { name: 'Group changed files' }).click();
  await page.getByRole('menuitemradio', { name: 'Tests', exact: true }).click();
  const tests = changes.getByRole('list', { name: 'Tests', exact: true });
  const source = changes.getByRole('list', { name: 'Source & other files', exact: true });
  await expect(tests.getByRole('button')).toHaveCount(2);
  await expect(source.getByRole('button')).toHaveCount(4);
  await changes.locator('summary').filter({ hasText: 'Tests' }).click();
  await expect(tests).not.toBeVisible();
  await changes.locator('summary').filter({ hasText: 'Tests' }).click();
  await changes.getByRole('button', { name: 'Test file settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Test file settings', exact: true });
  await settings.getByLabel('Exclude from tests').fill('**/*.spec.*');
  await settings.getByLabel('Include as tests').fill('**/*.check.*');
  await page.screenshot({ path: '/private/tmp/sidecar-test-file-settings.png' });
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(settings).not.toBeVisible();
  await expect(source.getByRole('button', { name: /auth.spec.ts/ })).toBeVisible();
  await expect(tests.getByRole('button', { name: /custom.check.ts/ })).toBeVisible();
  await changes.getByRole('button', { name: 'Test file settings', exact: true }).click();
  await expect(settings.getByLabel('Exclude from tests')).toHaveValue('**/*.spec.*');
  await settings.getByLabel('Exclude from tests').fill('**/*');
  await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(tests.getByRole('button')).toHaveCount(2);
  const explorer = page.getByRole('complementary', { name: 'Files' });
  await explorer.getByRole('button', { name: 'Filter changed files' }).click();
  await page.getByRole('menuitemradio', { name: 'Tests', exact: true }).click();
  await expect(explorer.getByRole('button', { name: /^2 changed \+/ })).toBeVisible();
  await expect(source.getByRole('button')).toHaveCount(0);
  await expect(tests.getByRole('button')).toHaveCount(2);
  await explorer.getByRole('button', { name: 'Filter changed files' }).click();
  await page.getByRole('menuitemradio', { name: 'Source & other files', exact: true }).click();
  await expect(explorer.getByRole('button', { name: /^4 changed \+/ })).toBeVisible();
  await expect(source.getByRole('button')).toHaveCount(4);
  await expect(tests.getByRole('button')).toHaveCount(0);
  await explorer.getByRole('button', { name: 'Filter changed files' }).click();
  await page.getByRole('menuitemradio', { name: 'All files', exact: true }).click();
  await expect(explorer.getByRole('button', { name: /^6 changed \+/ })).toBeVisible();
  await page.screenshot({ path: '/private/tmp/sidecar-changed-files-groups.png' });
  await source.getByRole('button', { name: /auth.spec.ts/ }).click();
  await expect(page.getByRole('dialog', { name: 'File: src/auth.spec.ts', exact: true })).toBeVisible();
});


test('opening a hidden sidebar carries the new passage into the existing draft', async ({ page }) => {
  const doc = await f.register();
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Keep my follow-up');
  await page.getByRole('button', { name: 'Hide conversations', exact: true }).click();
  await select(page, 'world');
  await expect(page.locator('#document mark[data-pending]')).toHaveText('world');
  await page.getByRole('button', { name: 'Show conversations', exact: true }).click();
  await expect(page.locator('.draft-selection')).toContainText('world');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my follow-up');
  await expect(page.locator('#document mark[data-pending]')).toHaveText('world');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Keep my follow-up');
  expect((await lastRequest()).quote.exact).toBe('**world**');
});

test('View selection quotes source and paints only the visible text', async ({ page }) => {
  const source = '# Heading\n\nHello **world**.\n';
  const doc = await f.register('source-quote.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Hello world.');
  await page.getByLabel('Message', { exact: true }).fill('Why?');
  await select(page, 'Hello wor');
  await expect.poll(() => page.locator('#document mark[data-pending]').allTextContents().then(t => t.join(''))).toBe('Hello wor');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Why?');
  const quote = (await lastRequest()).quote;
  expect(quote.exact).toBe('Hello **wor');
  expect(source.slice(quote.start, quote.end)).toBe('Hello **wor');
  expect(quote.sentence).toBeUndefined();
});

test('triple-clicking a heading quotes its source line', async ({ page }) => {
  const doc = await f.register('whole-heading.md', '## Heading\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document h2')).toHaveText('Heading');
  await page.getByLabel('Message', { exact: true }).fill('Why?');
  await page.locator('#document h2').click({ clickCount: 3 });
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Why?');
  expect((await lastRequest()).quote.exact).toBe('## Heading');
});

test('selecting the second of two identical passages paints the second after reload', async ({ page }) => {
  const doc = await f.register('duplicate.md', 'Same **line**.\n\nMiddle.\n\nSame **line**.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document p')).toHaveCount(3);
  await page.getByLabel('Message', { exact: true }).fill('Which?');
  await page.evaluate(() => {
    const p = document.querySelectorAll('#document p')[2]!;
    const range = document.createRange(); range.selectNodeContents(p);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    document.getElementById('document')!.dispatchEvent(new Event('mouseup', { bubbles: true }));
  });
  await page.getByLabel('Message', { exact: true }).press('Enter');
  const marked = () => page.evaluate(() => [...document.querySelectorAll('#document p')].map(p => !!p.querySelector('mark.annotation-highlight')));
  await expect.poll(marked).toEqual([false, false, true]);
  await page.reload();
  await expect.poll(marked).toEqual([false, false, true]);
});

test('agent highlights match source text; ambiguous ones say so', async ({ page }) => {
  const doc = await f.register('agent-source.md', 'A **world** here.\n\nTwice. Twice.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Highlight'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"**world**"},{"exact":"Twice."}]}]]\nSee [one](#selection-1) and [two](#selection-2).');
  await expect(page.locator('#document mark.annotation-highlight').first()).toHaveText('world');
  await expect(page.getByText('Multiple matching passages', { exact: true })).toBeVisible();
});

test('a passage under a folded heading opens and scrolls into view from its thread quote', async ({ page }) => {
  const doc = await f.register('folded-source.md', '# Top\n\n## Hidden\n\n' + 'Filler.\n\n'.repeat(40) + 'Deep **target** passage.\n\n## Other\n\nEnd.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Find'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Deep **target** passage."}]}]]\nSee [it](#selection-1).');
  const mark = page.locator('#document mark.annotation-highlight').first();
  await expect(mark).toBeVisible();
  await page.locator('#document summary').filter({ hasText: 'Hidden' }).click();
  await expect(mark).toBeHidden();
  await page.getByRole('button', { name: /Show passage/ }).click();
  await expect(mark).toBeVisible();
  await expect(mark).toBeInViewport();
});

test('selecting across smart quotes quotes the straight-quote source', async ({ page }) => {
  const doc = await f.register('smart.md', 'He said "quoted" text and left.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('quoted');
  await page.getByLabel('Message', { exact: true }).fill('Why?');
  await select(page, (await page.locator('#document p').textContent())!.match(/said .quoted. text/)![0]);
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Why?');
  expect((await lastRequest()).quote.exact).toBe('said "quoted" text');
});

test('selecting in a CRLF document gives offsets into the CRLF source', async ({ page }) => {
  const source = '# Title\r\n\r\nSome wor words.\r\n';
  const doc = await f.register('crlf.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Some wor words.');
  await page.getByLabel('Message', { exact: true }).fill('Why?');
  await select(page, 'wor words');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Why?');
  const quote = (await lastRequest()).quote;
  expect(source.slice(quote.start, quote.end)).toBe(quote.exact);
  expect(quote.exact).toBe('wor words');
});

test('a word inside an untagged fence in a CRLF document quotes exactly that word', async ({ page }) => {
  const source = '# Title\r\n\r\n```\r\nplain word\r\nsecond\r\n```\r\n';
  const doc = await f.register('crlf-fence.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('plain word');
  await page.getByLabel('Message', { exact: true }).fill('Why?');
  await select(page, 'word');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByRole('log')).toContainText('Why?');
  const quote = (await lastRequest()).quote;
  expect(quote.exact).toBe('word');
  expect(source.slice(quote.start, quote.end)).toBe('word');
});

test('a proposal popover opens beside its passage, not at the document edge', async ({ page }) => {
  await proposalReply(page, '# Retry policy\n\n' + 'Filler paragraph.\n\n'.repeat(30) + 'The client retries **failed requests** three times.\n\nEnd.\n');
  const mark = page.locator('#document mark').first();
  await mark.scrollIntoViewIfNeeded();
  await mark.click();
  const dialog = page.getByRole('dialog', { name: 'Proposed change', exact: true });
  await expect(dialog).toBeVisible();
  await expect.poll(async () => {
    const d = (await dialog.boundingBox())!, m = (await mark.boundingBox())!;
    const dx = Math.max(0, m.x - (d.x + d.width), d.x - (m.x + m.width));
    const dy = Math.max(0, m.y - (d.y + d.height), d.y - (m.y + m.height));
    return Math.max(dx, dy);
  }).toBeLessThan(80);
});

test('a quote inside a highlighted code block stays painted over the right text', async ({ page }) => {
  const doc = await f.register('code-quote.md', '# Code\n\n```js\nconst answer = 42;\nconsole.log(answer);\n```\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Look'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"answer = 42"}]}]]\nSee [it](#selection-1).');
  await expect(page.locator('#document pre code span').first()).toBeVisible();
  await expect.poll(() => page.locator('#document mark.annotation-highlight').allTextContents().then(t => t.join(''))).toBe('answer = 42');
});

test.describe('mobile document and chat', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('uses the app bar for switching and a compact growing mobile composer', async ({ page }, testInfo) => {
    const doc = await f.register();
    await page.goto(`${f.url}/?document=${doc.id}`);
    const toggle = page.locator('.topbar .conversation-toggle');
    await expect(toggle).toBeVisible();
    const bar = (await page.locator('.topbar').boundingBox())!;
    expect((await page.locator('.layout').boundingBox())!.y).toBe(bar.y + bar.height);
    await toggle.tap();
    const input = page.getByLabel('Message', { exact: true });
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    const compact = (await input.boundingBox())!;
    expect(compact.height).toBeLessThanOrEqual(32);
    expect((await send.boundingBox())!.x).toBeGreaterThanOrEqual(compact.x + compact.width);
    expect((await page.locator('.sidebar .composer').boundingBox())!.height).toBeLessThanOrEqual(78);
    await input.fill('First line\nSecond line\nThird line');
    expect((await input.boundingBox())!.height).toBeGreaterThan(compact.height * 2);
    await input.fill('');
    expect((await input.boundingBox())!.height).toBe(compact.height);
    await page.screenshot({ path: testInfo.outputPath('compact-mobile-chat.png') });
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(toggle).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });

  test('reads keyboard viewport geometry after resize event dispatch', async ({ page }) => {
    const doc = await f.register();
    await page.goto(`${f.url}/?document=${doc.id}`);
    await expect(page.locator('#document')).toBeVisible();
    // WebKit can dispatch the event before its viewport metrics reflect the resize.
    await page.evaluate(() => {
      window.visualViewport!.dispatchEvent(new Event('resize'));
      Object.defineProperties(window.visualViewport!, {
        height: { value: 390, configurable: true },
        offsetTop: { value: 50, configurable: true },
      });
    });
    await expect.poll(async () => {
      const box = (await page.locator('.viewer').boundingBox())!;
      return [box.y, box.height];
    }).toEqual([50, 390]);
    await page.evaluate(() => {
      window.visualViewport!.dispatchEvent(new Event('resize'));
      Object.defineProperties(window.visualViewport!, {
        height: { value: 844, configurable: true },
        offsetTop: { value: 0, configurable: true },
      });
    });
    await expect.poll(async () => {
      const box = (await page.locator('.viewer').boundingBox())!;
      return [box.y, box.height];
    }).toEqual([0, 844]);
  });

  test('switches full-width views and retains native selections and drafts', async ({ page }, testInfo) => {
    const doc = await f.register('phone.md', '# Phone review\n\nFirst passage.\n\nSecond passage.\n');
    await page.goto(`${f.url}/?document=${doc.id}`);
    const toggle = page.locator('.conversation-toggle');
    const documentButton = page.getByRole('button', { name: 'Hide conversations', exact: true });
    const chatButton = page.getByRole('button', { name: 'Show conversations', exact: true });
    const message = page.getByLabel('Message', { exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#document')).toBeVisible();
    await chatButton.tap();
    await expect(page.locator('#document')).toBeHidden();
    await expect(page.locator('.sidebar')).toBeVisible();
    expect((await page.locator('.sidebar').boundingBox())!.width).toBe(390);
    await message.fill('Keep my phone draft');
    await documentButton.tap();
    // Native mobile selection can still exist when the user taps the view switch.
    await select(page, 'First passage.', '');
    await chatButton.tap();
    await expect(page.locator('.draft-selection')).toContainText('First passage.');
    await expect(message).toHaveValue('Keep my phone draft');
    await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeHidden();
    await documentButton.tap();
    await expect(page.locator('#document mark[data-pending]')).toHaveText('First passage.');
    await select(page, 'Second passage.', 'touchend');
    await chatButton.tap();
    await expect(page.locator('.draft-selection')).toContainText('Second passage.');
    await page.getByRole('button', { name: 'Remove selection', exact: true }).tap();
    await documentButton.tap();
    await expect(page.locator('#document mark[data-pending]')).toHaveCount(0);
    await select(page, 'First passage.', 'touchend');
    await chatButton.tap();
    await page.getByRole('button', { name: 'Send message', exact: true }).tap();
    await expect(page.getByRole('log')).toContainText('Keep my phone draft');
    expect((await lastRequest()).quote.exact).toBe('First passage.');
    await page.screenshot({ path: testInfo.outputPath('mobile-chat.png') });
  });

  test('annotation navigation returns to the document and keeps both scroll positions', async ({ page }, testInfo) => {
    const doc = await f.register('long-phone.md', '# Phone review\n\n' + 'Room to read and scroll.\n\n'.repeat(30) + 'Target passage.\n');
    await page.goto(`${f.url}/?document=${doc.id}`);
    const toggle = page.locator('.conversation-toggle');
    const chat = page.getByRole('button', { name: 'Show conversations', exact: true });
    const documentButton = page.getByRole('button', { name: 'Hide conversations', exact: true });
    await chat.tap();
    const message = page.getByLabel('Message', { exact: true });
    await message.fill('Where is the target?'); await message.press('Enter');
    await expect(message).toHaveValue('');
    await answer('[[sidecar-meta {"highlights":[{"exact":"Target passage."}]}]]\nSee [target](#selection-1).\n\n' + 'More explanation.\n\n'.repeat(40));
    const log = page.getByRole('log');
    await log.getByRole('link', { name: 'target', exact: true }).scrollIntoViewIfNeeded();
    await message.fill('Keep my next question');
    const logTop = await log.evaluate(node => node.scrollTop);
    await log.getByRole('link', { name: 'target', exact: true }).tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#document mark')).toBeInViewport();
    const canvas = page.locator('.document-workspace > .canvas');
    await expect.poll(() => canvas.evaluate(node => node.scrollTop)).toBeGreaterThan(500);
    await expect.poll(() => canvas.evaluate(node => Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop))).toBeLessThan(1);
    const documentTop = await canvas.evaluate(node => node.scrollTop);
    await chat.tap();
    await expect(message).toHaveValue('Keep my next question');
    expect(await log.evaluate(node => node.scrollTop)).toBeCloseTo(logTop, 0);
    await documentButton.tap();
    expect(await canvas.evaluate(node => node.scrollTop)).toBeCloseTo(documentTop, 0);
    await page.screenshot({ path: testInfo.outputPath('mobile-document.png') });
    await chat.tap();
    await message.focus();
    // Keyboard resize changes the visual viewport without shrinking the layout viewport on iOS.
    await page.evaluate(() => {
      Object.defineProperties(window.visualViewport!, { height: { value: 390, configurable: true }, offsetTop: { value: 50, configurable: true } });
      window.visualViewport!.dispatchEvent(new Event('resize'));
      window.visualViewport!.dispatchEvent(new Event('scroll'));
    });
    await expect(async () => {
      const box = (await page.getByRole('button', { name: 'Send message', exact: true }).boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(440);
      expect((await toggle.boundingBox())!.y).toBeGreaterThanOrEqual(50);
      expect((await message.boundingBox())!.height).toBeGreaterThanOrEqual(24);
    }).toPass();
    expect(parseFloat(await message.evaluate(node => getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
    await page.screenshot({ path: testInfo.outputPath('mobile-keyboard.png') });
  });

  test('selection from the thread list creates a draft while Comment still starts its own thread', async ({ page }) => {
    const doc = await f.register();
    await page.goto(`${f.url}/?document=${doc.id}`);
    const toggle = page.locator('.conversation-toggle');
    await page.getByRole('button', { name: 'Show conversations', exact: true }).tap();
    await page.getByRole('button', { name: 'Threads', exact: true }).tap();
    await page.getByRole('button', { name: 'Hide conversations', exact: true }).tap();
    await select(page, 'world', 'touchend');
    await page.route('**/api/threads', route => route.fulfill({ status: 503, json: { error: 'Try again' } }), { times: 1 });
    await page.getByRole('button', { name: 'Show conversations', exact: true }).tap();
    await expect(page.getByRole('alert')).toContainText('Try again');
    await expect(page.locator('#document mark[data-pending]')).toHaveText('world');
    await page.getByRole('button', { name: 'Show conversations', exact: true }).tap();
    await expect(page.locator('.draft-selection')).toContainText('world');
    await expect(page.getByRole('alert')).toHaveCount(0);
    const draftThread = await page.locator('#threads').getAttribute('data-active-thread');
    await page.getByRole('button', { name: 'Hide conversations', exact: true }).tap();
    await page.getByRole('button', { name: 'Comment', exact: true }).tap();
    await page.getByLabel('Comment', { exact: true }).fill('New passage thread');
    await page.getByRole('button', { name: 'Send comment', exact: true }).tap();
    await expect(page.getByRole('log')).toContainText('New passage thread');
    expect((await lastRequest()).threadId).not.toBe(draftThread);
    expect((await lastRequest()).quote.exact).toBe('**world**');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });
  test('overlapping annotations keep their thread chooser in the document view', async ({ page }) => {
    const doc = await f.register();
    await page.goto(`${f.url}/?document=${doc.id}`);
    await expect(page.locator('#document')).toContainText('world');
    await select(page, 'world', 'touchend');
    await page.getByRole('button', { name: 'Comment', exact: true }).tap();
    await page.getByLabel('Comment', { exact: true }).fill('First question');
    await page.getByRole('button', { name: 'Send comment', exact: true }).tap();
    await expect(page.getByRole('log')).toContainText('First question');
    const first = await lastRequest();
    const second = await (await f.view('/api/questions', { documentId: doc.id, text: 'Second question', clientMessageId: 'mobile-overlap', quote: first.quote })).json();
    const toggle = page.locator('.conversation-toggle');
    await page.getByRole('button', { name: 'Hide conversations', exact: true }).tap();
    await page.locator('#document mark').tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('button', { name: 'Unnamed First question', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Unnamed Second question', exact: true }).tap();
    await expect(page.locator('#threads')).toHaveAttribute('data-active-thread', second.threadId);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  test('file links and pinned replies open visibly from Chat and keep its draft', async ({ page }) => {
    const root = await filesWorkspace({ 'notes.md': '# Linked notes\n\nKeep this useful reference.' });
    const doc = await f.register();
    await f.agent('/agent/documents', { path: doc.path, workspace: root });
    await page.goto(`${f.url}/?document=${doc.id}`);
    const toggle = page.locator('.conversation-toggle');
    await page.getByRole('button', { name: 'Show conversations', exact: true }).tap();
    const input = page.getByLabel('Message', { exact: true });
    await input.fill('Show the notes'); await input.press('Enter');
    await expect(input).toHaveValue('');
    await answer(`See [notes](${root}/notes.md).`);
    await input.fill('Keep my draft');
    await page.getByRole('log').getByRole('link', { name: 'notes', exact: true }).tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const file = page.getByRole('dialog', { name: 'File: notes.md', exact: true });
    await expect(file.getByRole('heading', { name: 'Linked notes' })).toBeVisible();
    await page.getByRole('button', { name: 'Show conversations', exact: true }).tap();
    await expect(file).toBeHidden();
    await expect(input).toHaveValue('Keep my draft');
    await page.locator('.messages .message.agent').getByRole('button', { name: 'Pin message', exact: true }).tap();
    await expect(page.getByRole('dialog', { name: 'Pinned message', exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.getByRole('button', { name: 'Show conversations', exact: true }).tap();
    await expect(input).toHaveValue('Keep my draft');
  });

});

test('file reference ranges reveal source lines from documents and replies with reversible visibility', async ({ page }, testInfo) => {
  const { root } = await gitWorkspace();
  const code = Array.from({ length: 180 }, (_, i) => `export const value${i + 1} = ${i + 1};`).join('\n');
  await writeFile(join(root, 'src/a.ts'), code);
  const doc = await f.register('main.md', `# Review\n\n[Far lines](${root}/src/a.ts:150-152) and [Other lines](${root}/src/a.ts#L40-L42).`);
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  await expect(page.locator('.ft-summary-open')).toBeVisible();
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Keep my draft');
  await page.locator('#document').getByRole('link', { name: 'Far lines' }).click();
  const file = page.getByRole('dialog', { name: 'File: src/a.ts', exact: true });
  const highlighted = file.locator('[data-file-reference]');
  await expect(highlighted).toHaveCount(3);
  await expect(file.getByRole('checkbox', { name: 'Show diff', exact: true })).not.toBeChecked();
  const isRevealed = (line: number) => file.evaluate((node, line) => {
    const body = node.querySelector('.reference-body')?.getBoundingClientRect();
    const row = node.querySelector('diffs-container')?.shadowRoot?.querySelector(`[data-line="${line}"]`)?.getBoundingClientRect();
    return !!body && !!row && row.top >= body.top && row.bottom <= body.bottom;
  }, line);
  await expect.poll(() => isRevealed(150)).toBe(true);
  await expect(input).toHaveValue('Keep my draft');
  await expect(page.locator('.draft-selection')).toHaveCount(0);
  await file.getByRole('button', { name: 'Hide referenced lines' }).click();
  await expect(highlighted).toHaveCount(0);
  await file.getByRole('button', { name: 'Dock window' }).click();
  const dock = page.getByRole('region', { name: 'Window dock' });
  await expect(dock.getByRole('button', { name: 'Show referenced lines' })).toBeVisible();
  await dock.getByRole('button', { name: 'Show referenced lines' }).click();
  await expect(dock.locator('[data-file-reference]')).toHaveCount(3);
  await dock.getByRole('button', { name: 'Move out of dock' }).click();
  await expect(highlighted).toHaveCount(3);
  await file.getByRole('button', { name: 'Hide referenced lines' }).click();
  await page.locator('#document').getByRole('link', { name: 'Far lines' }).press('Enter');
  await expect(highlighted).toHaveCount(3);
  await expect.poll(() => isRevealed(150)).toBe(true);
  await page.locator('#document').getByRole('link', { name: 'Other lines' }).press('Enter');
  await expect(file.getByText('Lines 40–42', { exact: true })).toBeVisible();
  await expect.poll(() => isRevealed(40)).toBe(true);
  await expect(file.locator('[data-file-reference]')).toHaveText(['export const value40 = 40;\n', 'export const value41 = 41;\n', 'export const value42 = 42;\n']);
  await file.getByRole('button', { name: 'Close file window' }).click();
  await input.fill('Where?'); await input.press('Enter'); await expect(input).toHaveValue('');
  await expect(input).toHaveValue('');
  await answer(`See [these lines](${root}/src/a.ts:170-172).`);
  await input.fill('Keep my follow-up');
  await page.getByRole('log').getByRole('link', { name: 'these lines' }).click();
  await expect.poll(() => isRevealed(170)).toBe(true);
  await expect(highlighted).toHaveCount(3);
  await expect(input).toHaveValue('Keep my follow-up');
  await file.getByRole('checkbox', { name: 'Show diff', exact: true }).check();
  await expect(file.getByRole('button', { name: 'Show referenced lines' })).toBeVisible();
  await file.getByRole('button', { name: 'Show referenced lines' }).click();
  await expect(file.getByRole('checkbox', { name: 'Show diff', exact: true })).not.toBeChecked();
  await expect.poll(() => isRevealed(170)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('file-reference-selection.png') });
});


test('unrecognized files open from the explorer and links with source selection and a binary fallback', async ({ page }) => {
  const root = await filesWorkspace({
    'schema.prisma': 'model User {\n  id Int @id\n}\n',
    'custom.unknown': '<b>literal source</b>\nsecond line\n',
    'LICENSE': 'License text', 'image.bin': '\0binary',
  });
  const doc = await f.register('main.md', '# Files\n\n[Schema](schema.prisma:2) [License](LICENSE) [External](https://example.com)');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await panel.getByTitle('schema.prisma', { exact: true }).click();
  let file = page.getByRole('dialog', { name: 'File: schema.prisma', exact: true });
  await expect(file.locator('pre code')).toContainText('model User');
  await expect(file.locator('[data-line-number-content]')).toHaveText(['1', '2', '3', '4']);
  await file.locator('[data-column-number="2"]').click();
  await expect(page.locator('.draft-selection')).toContainText('schema.prisma');
  await expect(page.locator('.draft-selection')).toContainText('id Int @id');
  await file.getByRole('button', { name: 'Close file window' }).click();
  await page.locator('#document').getByRole('link', { name: 'Schema', exact: true }).click();
  await expect(file.locator('[data-file-reference]')).toHaveCount(1);
  await file.getByRole('button', { name: 'Close file window' }).click();
  await panel.getByTitle('custom.unknown', { exact: true }).click();
  file = page.getByRole('dialog', { name: 'File: custom.unknown', exact: true });
  await expect(file.locator('pre code')).toContainText('<b>literal source</b>');
  await file.getByRole('button', { name: 'Close file window' }).click();
  await page.locator('#document').getByRole('link', { name: 'License', exact: true }).click();
  file = page.getByRole('dialog', { name: 'File: LICENSE', exact: true });
  await expect(file.locator('pre code')).toContainText('License text');
  await file.getByRole('button', { name: 'Close file window' }).click();
  await panel.getByTitle('image.bin', { exact: true }).click();
  file = page.getByRole('dialog', { name: 'File: image.bin', exact: true });
  await expect(file.getByRole('alert')).toContainText('binary');
  await expect(file.getByRole('button', { name: 'Show in file browser' })).toHaveText('image.bin');
  await expect(page.locator('#document').getByRole('link', { name: 'External', exact: true })).toHaveAttribute('href', 'https://example.com');
});

test('Settings hides gitignored entries by default, reveals them on demand, and remembers the choice', async ({ page }, testInfo) => {
  const { root } = await gitWorkspace();
  await writeFile(join(root, '.gitignore'), '*.log\nnode_modules/\n');
  await writeFile(join(root, 'ignored.log'), 'Ignored text\n');
  await mkdir(join(root, 'node_modules/pkg'), { recursive: true });
  await writeFile(join(root, 'node_modules/pkg/index.js'), 'export const dependency = true;\n');
  const doc = await f.register('main.md', '# Files\n\n[Ignored file](node_modules/pkg/index.js)');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  const listed: string[] = [];
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname === '/api/files') listed.push(url.searchParams.get('dir')!); });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByLabel('Message', { exact: true }).fill('Keep my draft');
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  await expect(panel.getByTitle('.gitignore', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('ignored.log', { exact: true })).toHaveCount(0);
  await expect(panel.getByTitle('node_modules', { exact: true })).toHaveCount(0);
  expect(listed).not.toContain(join(root, 'node_modules'));
  await openSettings(page, 'Files');
  const setting = page.getByRole('checkbox', { name: 'Show gitignored files and folders', exact: true });
  await expect(setting).not.toBeChecked(); await setting.check();
  await page.screenshot({ path: testInfo.outputPath('gitignored-settings.png') });
  await page.getByRole('button', { name: 'Close settings' }).click();
  await expect(panel.getByTitle('ignored.log', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('node_modules', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('node_modules', { exact: true }).locator('.is-ignored')).toHaveCSS('opacity', '0.55');
  await expect(panel.getByTitle('ignored.log', { exact: true }).locator('.is-ignored')).toHaveCSS('opacity', '0.55');
  expect(listed).not.toContain(join(root, 'node_modules'));
  await panel.getByTitle('node_modules', { exact: true }).click();
  await panel.getByTitle('node_modules/pkg', { exact: true }).click();
  await expect(panel.getByTitle('node_modules/pkg/index.js', { exact: true })).toBeVisible();
  await page.reload();
  await expect(panel.getByTitle('ignored.log', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my draft');
  await openSettings(page, 'Files');
  await expect(setting).toBeChecked(); await setting.uncheck();
  await page.getByRole('button', { name: 'Close settings' }).click();
  await expect(panel.getByTitle('ignored.log', { exact: true })).toHaveCount(0);
  await expect(panel.getByTitle('node_modules', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(panel.getByTitle('ignored.log', { exact: true })).toHaveCount(0);
  await page.locator('#document').getByRole('link', { name: 'Ignored file', exact: true }).click();
  const file = page.getByRole('dialog', { name: 'File: node_modules/pkg/index.js', exact: true });
  await expect(file.locator('pre code')).toContainText('dependency');
  await file.getByRole('button', { name: 'Show in file browser' }).click();
  await expect(panel.getByTitle('node_modules/pkg/index.js', { exact: true })).toBeVisible();
  await expect(panel.getByTitle('ignored.log', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep my draft');
});

test('large folders show sorted batches, filter beyond the first batch, and reveal distant references', async ({ page }, testInfo) => {
  const names = Array.from({ length: 450 }, (_, index) => `file-${String(index).padStart(3, '0')}.prisma`);
  const root = await filesWorkspace({ 'folder/child.txt': 'Child', ...Object.fromEntries(names.map(name => [name, `// ${name}\n`])) });
  const doc = await f.register('main.md', '# Many files\n\n[Last file](file-449.prisma)');
  await f.agent('/agent/documents', { path: doc.path, workspace: root });
  const listed: string[] = [];
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname === '/api/files') listed.push(url.searchParams.get('dir')!); });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Show files' }).click();
  const panel = page.getByRole('complementary', { name: 'Files' });
  const paths = () => panel.locator('[data-path]').evaluateAll(elements => elements.map(element => element.getAttribute('data-path')));
  await expect.poll(paths).toEqual([join(root, 'folder'), ...names.slice(0, 199).map(name => join(root, name))]);
  const filter = panel.getByRole('searchbox', { name: 'Filter files' });
  await filter.fill('file-449');
  await expect.poll(paths).toEqual([join(root, 'file-449.prisma')]);
  await expect(panel.getByRole('button', { name: /^Show \d+ more$/ })).toHaveCount(0);
  await filter.fill('');
  await panel.getByRole('button', { name: 'Show 200 more', exact: true }).click();
  await expect.poll(paths).toEqual([join(root, 'folder'), ...names.slice(0, 399).map(name => join(root, name))]);
  await panel.getByRole('button', { name: 'Show 51 more', exact: true }).click();
  await expect.poll(paths).toEqual([join(root, 'folder'), ...names.map(name => join(root, name))]);
  expect(listed).toEqual([root]);
  await page.reload();
  await expect.poll(paths).toHaveLength(200);
  await page.locator('#document').getByRole('link', { name: 'Last file', exact: true }).click();
  await page.getByRole('dialog', { name: 'File: file-449.prisma', exact: true }).getByRole('button', { name: 'Show in file browser' }).click();
  await expect(panel.getByTitle('file-449.prisma', { exact: true })).toBeInViewport();
  await expect.poll(paths).toHaveLength(201);
  await page.getByRole('button', { name: 'Close file window' }).click();
  await page.screenshot({ path: testInfo.outputPath('large-directory-batches.png') });
});

// The text the preview paints for thread quotes (CSS custom highlight, so the document DOM is untouched).
const paintedInPreview = (page: Page) => page.evaluate(() => [...(CSS.highlights.get('sidecar-quote') ?? [])].map(range => range.toString()).join(''));

async function typeAtEndOfFirstLine(page: Page, text: string) {
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

test('edit mode saves typed text, keeps undo across save, and Done returns to the reading view', async ({ page }) => {
  const doc = await f.register('edit-me.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await expect(page.getByText('● Unsaved')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  expect(await readFile(join(f.directory, 'edit-me.md'), 'utf8')).toBe('# Title typed\n\nBody text.\n');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.cm-content')).not.toContainText('typed');
  await expect(page.getByText('● Unsaved')).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.locator('#document').getByRole('heading', { name: 'Title typed' })).toBeVisible();
  expect(await readFile(join(f.directory, 'edit-me.md'), 'utf8')).toBe('# Title typed\n\nBody text.\n');
});

test('edit is unavailable for HTML documents and documents with carriage returns', async ({ page }) => {
  const crlf = await f.register('crlf.md', '# Title\r\n\r\nBody.\r\n');
  await page.goto(`${f.url}/?document=${crlf.id}`);
  await expect(page.locator('#document').getByRole('heading', { name: 'Title' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
  const html = await f.register('page.html', '<p>Static</p>');
  await page.goto(`${f.url}/?document=${html.id}`);
  await expect(page.locator('.topbar')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
});

test('unsaved edits prompt before switching documents and on unload', async ({ page }) => {
  const doc = await f.register('first.md', '# First\n\nBody.\n');
  const other = await f.register('second.md', '# Second\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' draft');
  await page.getByLabel('Documents').selectOption(other.id);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('First draft');
  expect(new URL(page.url()).searchParams.get('document')).toBe(doc.id);
  const kinds: string[] = [];
  page.on('dialog', async d => { kinds.push(d.type()); await d.accept(); });
  await page.reload();
  expect(kinds).toContain('beforeunload');
});

test('Enter and leave: edit mode opens at the reading passage in both panes and Done returns the preview\'s passage', async ({ page }) => {
  const markdown = Array.from({ length: 40 }, (_, i) => `## Heading ${i + 1}\n\n${'Filler paragraph text.\n\n'.repeat(6)}`).join('');
  const doc = await f.register('long-edit.md', markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  const heading = (n: number) => page.locator('#document').getByRole('heading', { name: `Heading ${n}`, exact: true });
  await expect(heading(30)).toBeAttached();
  await page.locator('.canvas').evaluate((canvas, n) => {
    const target = [...document.querySelectorAll('#document h2')].find(e => e.textContent?.trim() === `Heading ${n}`)!;
    canvas.scrollTo({ top: canvas.scrollTop + target.getBoundingClientRect().top - canvas.getBoundingClientRect().top, behavior: 'instant' });
  }, 30);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const inView = () => page.locator('.cm-scroller').evaluate(scroller => {
    const box = scroller.getBoundingClientRect();
    return [...scroller.querySelectorAll('.cm-line')].some(line => line.textContent === '## Heading 30' && line.getBoundingClientRect().top >= box.top && line.getBoundingClientRect().bottom <= box.bottom);
  });
  await expect.poll(inView).toBe(true);
  await expect(page.locator('.edit-preview').getByRole('heading', { name: 'Heading 30', exact: true })).toBeInViewport({ ratio: 1 });
  // Scroll the editor up until Heading 10 is rendered, then put it at the top.
  await expect.poll(() => page.locator('.cm-scroller').evaluate(scroller => {
    const line = [...scroller.querySelectorAll('.cm-line')].find(l => l.textContent === '## Heading 10');
    if (line) { line.scrollIntoView({ block: 'start' }); return true; }
    scroller.scrollTop -= 1500; return false;
  })).toBe(true);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(heading(10)).toBeInViewport();
});

test('Phone toggle: one pane with Source | Preview, and switching keeps the passage in view', async ({ page }) => {
  const markdown = Array.from({ length: 30 }, (_, i) => `## Heading ${i + 1}\n\n${'Filler paragraph text.\n\n'.repeat(4)}`).join('');
  const doc = await f.register('phone-edit.md', markdown);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const toggle = page.getByRole('group', { name: 'Editor pane' });
  await expect(toggle.getByRole('button')).toHaveText(['Source', 'Preview']);
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('.edit-preview')).toBeHidden();
  await expect(page.locator('#document')).toHaveCount(0);
  for (const name of ['Save', 'Done']) await expect(page.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.locator('.cm-scroller').evaluate(scroller => {
    const line = [...scroller.querySelectorAll('.cm-line')].find(l => l.textContent === '## Heading 12');
    if (line) { scroller.scrollTop += line.getBoundingClientRect().top - scroller.getBoundingClientRect().top; return true; }
    scroller.scrollTop += 800; return false;
  })).toBe(true);
  await toggle.getByRole('button', { name: 'Preview' }).click();
  await expect(page.locator('.cm-editor')).toBeHidden();
  await expect(page.locator('.edit-preview').getByRole('heading', { name: 'Heading 12', exact: true })).toBeInViewport();
  await toggle.getByRole('button', { name: 'Source' }).click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect.poll(() => page.locator('.cm-scroller').evaluate(scroller => {
    const top = scroller.getBoundingClientRect().top;
    return /^## Heading (11|12|13)$/.test([...scroller.querySelectorAll('.cm-line')].find(line => line.getBoundingClientRect().bottom > top + 1)?.textContent ?? '');
  })).toBe(true);
  // Scroll sync lives in the menu on a phone.
  await expect(page.getByRole('button', { name: 'Sync scroll', exact: true })).toBeHidden();
  const syncItem = page.getByRole('menuitemcheckbox', { name: /^Sync scroll/ });
  for (const checked of ['true', 'false']) {
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(syncItem).toHaveAttribute('aria-checked', checked);
    await expect(syncItem).toBeFocused();
    await expect(syncItem).toBeInViewport({ ratio: 1 });
    await syncItem.click();
  }
});

const syncDoc = (image = '') => Array.from({ length: 24 }, (_, i) => `## Section ${i + 1}\n\n${i === 2 ? image : ''}Para ${i + 1} ${'lorem ipsum dolor sit amet '.repeat(24)}\n\nShort ${i + 1}.\n\n`).join('');
async function openSplit(page: Page, name: string, markdown: string) {
  const doc = await f.register(name, markdown);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await expect(page.locator('.edit-preview').getByRole('heading', { name: 'Section 1', exact: true })).toBeVisible();
}
// Where the leader's anchor sits in a paragraph, and how far (px) the other pane's anchor is from the same point of that paragraph.
const syncGap = (page: Page, leader: 'source' | 'preview', at = 0.25) => page.evaluate(([side, at]) => {
  const pane = (name: string) => document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!;
  const anchor = (name: string) => { const el = pane(name), r = el.getBoundingClientRect(); return r.top + el.clientHeight * at; };
  const blocks = (name: string) => [...pane(name).querySelectorAll<HTMLElement>(name === 'source' ? '.cm-line' : 'p')].filter(e => /^Para \d+ /.test(e.textContent ?? ''));
  const other = side === 'source' ? 'preview' : 'source', y = anchor(side);
  const hit = blocks(side).find(e => e.getBoundingClientRect().top <= y && y < e.getBoundingClientRect().bottom);
  if (!hit) return null;
  const a = hit.getBoundingClientRect(), twin = blocks(other).find(e => e.textContent!.slice(0, 9) === hit.textContent!.slice(0, 9));
  if (!twin) return { key: hit.textContent!.slice(0, 9), gap: Infinity };
  const b = twin.getBoundingClientRect();
  return { key: hit.textContent!.slice(0, 9), gap: Math.abs(anchor(other) - (b.top + (y - a.top) / a.height * b.height)) };
}, [leader, at] as const);
// Scrolls the leader to a fraction of its range, nudging until its anchor is inside a paragraph, then waits for the other pane.
async function scrollLeader(page: Page, leader: 'source' | 'preview', fraction: number, at = 0.25) {
  let attempt = 0;
  await expect.poll(async () => {
    await page.evaluate(([side, f, extra]) => {
      const el = document.querySelector<HTMLElement>(side === 'source' ? '.cm-scroller' : '.edit-preview')!;
      el.scrollTop = f * (el.scrollHeight - el.clientHeight) + extra;
    }, [leader, fraction, 25 * attempt++] as const);
    return (await syncGap(page, leader, at)) !== null;
  }).toBe(true);
  await expect.poll(async () => (await syncGap(page, leader, at))?.gap ?? Infinity, { timeout: 15000 }).toBeLessThan(24); // generous: the full suite loads the machine
}
const nudge = (page: Page, leader: 'source' | 'preview', by: number) => page.evaluate(([side, d]) => { document.querySelector<HTMLElement>(side === 'source' ? '.cm-scroller' : '.edit-preview')!.scrollTop += d; }, [leader, by] as const);

for (const [name, leader] of [['Sync source to preview', 'source'], ['Sync preview to source', 'preview']] as const) {
  test(`${name}: a wrapped paragraph's middle sits at the anchor in both panes`, async ({ page }) => {
    await openSplit(page, `sync-${leader}.md`, syncDoc());
    for (const fraction of [0.3, 0.5, 0.7]) {
      await scrollLeader(page, leader, fraction);
      expect((await syncGap(page, leader))!.gap).toBeLessThan(24);
      // Nudging keeps it aligned: the pane just scrolled leads.
      await nudge(page, leader, 40);
      await expect.poll(async () => (await syncGap(page, leader))?.gap ?? 0).toBeLessThan(24);
    }
  });
}

test('Ends align: scrolling either pane to its bottom (and top) puts the other there too', async ({ page }) => {
  await openSplit(page, 'sync-ends.md', syncDoc());
  const atEnd = (side: 'source' | 'preview') => page.evaluate(name => { const el = document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!; return el.scrollHeight - el.clientHeight - el.scrollTop; }, side);
  const atTop = (side: 'source' | 'preview') => page.evaluate(name => document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!.scrollTop, side);
  for (const [leader, follower] of [['source', 'preview'], ['preview', 'source']] as const) {
    // A pane the sync just scrolled ignores scroll events for QUIET_MS; a person takes longer than that to switch panes.
    await page.waitForTimeout(QUIET_MS + 50);
    await page.evaluate(name => { const el = document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!; el.scrollTop = el.scrollHeight; }, leader);
    await expect.poll(() => atEnd(follower)).toBeLessThan(3);
    await page.evaluate(name => { document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!.scrollTop = 0; }, leader);
    await expect.poll(() => atTop(follower)).toBeLessThan(3);
  }
});

test('Scroll sync aligns at 25% by default: the same block sits a quarter down both panes, and the slider moves it live and persists', async ({ page }) => {
  await openSplit(page, 'sync-fixed.md', syncDoc());
  await scrollLeader(page, 'source', 0.5, 0.25);
  await openSettings(page, 'Editor');
  const slider = page.getByRole('slider', { name: 'Align at', exact: true });
  await expect(slider).toHaveValue('25'); await expect(slider).toHaveAttribute('step', '5');
  await slider.fill('50');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.waitForTimeout(QUIET_MS + 50);
  await scrollLeader(page, 'preview', 0.3, 0.5); // no reload, no remount
  await page.reload();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await openSettings(page, 'Editor');
  await expect(page.getByRole('slider', { name: 'Align at', exact: true })).toHaveValue('50');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(page.locator('.edit-preview').getByRole('heading', { name: 'Section 1', exact: true })).toBeVisible();
  await scrollLeader(page, 'source', 0.6, 0.5);
});

const targetDoc = () => `${Array.from({ length: 2 }, (_, i) => `## Section ${i + 1}\n\nPara ${i + 1} ${'lorem ipsum dolor sit amet '.repeat(24)}\n\n`).join('')}<details>\n<summary>Hidden</summary>\n\n${Array.from({ length: 6 }, (_, i) => `hidden line ${i + 1}`).join('\n\n')}\n\n</details>\n\n## Target\n\nTarget body.\n\n${Array.from({ length: 14 }, (_, i) => `## After ${i + 1}\n\nPara ${i + 1} ${'lorem ipsum dolor sit amet '.repeat(24)}\n\n`).join('')}`;
// Offset (px) of the Target heading below the point a quarter down each pane, then scrolls `side` by that much and repeats.
const targetOffset = (page: Page, side: 'source' | 'preview') => page.evaluate(name => {
  const pane = document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!;
  const heading = name === 'source' ? [...pane.querySelectorAll('.cm-line')].find(line => line.textContent === '## Target')! : [...pane.querySelectorAll('h2')].find(h => h.textContent?.trim() === 'Target')!;
  if (!heading) return NaN;
  return heading.getBoundingClientRect().top - (pane.getBoundingClientRect().top + 0.25 * pane.clientHeight);
}, side);

for (const [leader, follower] of [['preview', 'source'], ['source', 'preview']] as const) {
  test(`Scroll sync stays aligned across a collapsed block: heading at 25% in the ${leader} sits at 25% in the ${follower}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSplit(page, `sync-target-${leader}.md`, targetDoc());
    await page.locator(leader === 'source' ? '.cm-scroller' : '.edit-preview').dispatchEvent('wheel');
    // CodeMirror may virtualize Target between scrolls; never assign a missing measurement to scrollTop.
    await expect.poll(async () => {
      const offset = await targetOffset(page, leader);
      await page.evaluate(([name, d]) => {
        const el = document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!;
        el.scrollTop = Number.isFinite(d) ? el.scrollTop + d : 0.45 * (el.scrollHeight - el.clientHeight);
      }, [leader, offset] as const);
      return Number.isFinite(offset) ? Math.abs(offset) : Infinity;
    }, { intervals: [100] }).toBeLessThan(2);
    await expect.poll(async () => Math.abs(await targetOffset(page, follower))).toBeLessThan(6);
  });
}

test('Alignment markers and subtle guides follow the alignment line while scrolling and fade after', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-marker.md', targetDoc());
  const markers = page.locator('.sync-marker');
  await expect(markers).toHaveCount(2);
  for (const marker of await markers.all()) { await expect(marker).toHaveAttribute('aria-hidden', 'true'); await expect(marker).toHaveCSS('pointer-events', 'none'); }
  // The tip (right edge, vertical middle) relative to each pane's top, and whether the marker overlaps the source text.
  const tips = () => page.evaluate(() => [['.cm-scroller', '.edit-pane:has(.cm-scroller) .sync-marker'], ['.edit-preview', '.edit-pane:has(.edit-preview) .sync-marker']].map(([pane, marker]) => {
    const p = document.querySelector(pane)!.getBoundingClientRect(), m = document.querySelector(marker)!.getBoundingClientRect(), c = document.querySelector('.cm-content')!.getBoundingClientRect();
    return { inside: m.top >= p.top - 0.01 && m.bottom <= p.bottom + 0.01, tip: (m.top + m.height / 2 - p.top) / p.height, overlapsText: pane === '.cm-scroller' && m.right > c.left && m.left < c.right };
  }));
  // At the top the marker sits fully inside the pane (its tip is half its height down), not half clipped.
  await expect.poll(async () => (await tips()).every(t => t.inside && t.tip < 4 / 800)).toBe(true);
  await page.evaluate(() => { const el = document.querySelector<HTMLElement>('.edit-preview')!; el.scrollTop = 0.4 * (el.scrollHeight - el.clientHeight); });
  await expect(markers.first()).toHaveAttribute('data-active', '');
  await expect.poll(async () => (await tips()).every(t => Math.abs(t.tip - 0.25) < 2 / 800)).toBe(true);
  expect((await tips()).some(t => t.overlapsText)).toBe(false);
  await expect(markers.first()).not.toHaveAttribute('data-active', '', { timeout: 2500 });
  await expect(markers.first()).toHaveCSS('opacity', '0.2');
  await expect.poll(() => markers.evaluateAll(nodes => nodes.map(node => getComputedStyle(node, '::after').opacity))).toEqual(['0', '0']);
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.evaluate(() => { document.querySelector<HTMLElement>('.edit-preview')!.scrollTop += 100; });
  await expect.poll(() => markers.evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node, '::after');
    const pane = node.parentElement!;
    const opacity = Number(style.opacity) * Number(getComputedStyle(node).opacity);
    return { visible: opacity > 0.2 && opacity <= 0.331, height: style.height,
      fits: Math.abs(parseFloat(style.width) + 4 - pane.clientWidth) <= 15 };
  })), { intervals: [25] }).toEqual([{ visible: true, height: '1px', fits: true }, { visible: true, height: '1px', fits: true }]);
  await expect.poll(() => markers.evaluateAll(nodes => nodes.map(node => getComputedStyle(node, '::after').opacity)), { timeout: 2500 }).toEqual(['0', '0']);
});

test('Vim status bar shortens the source: guides and aligned text still sit at the same height in both panes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Target sits mid-document, well clear of the ends, where the alignment line eases to the pane edges.
  const sections = (from: number) => Array.from({ length: 10 }, (_, i) => `## Section ${from + i}\n\nPara ${from + i} ${'lorem ipsum dolor sit amet '.repeat(24)}\n\n`).join('');
  await openSplit(page, 'sync-vim.md', `${sections(1)}## Target\n\nTarget body.\n\n${sections(11)}`);
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await page.getByRole('slider', { name: 'Align at', exact: true }).fill('75'); // a lower line magnifies any height mismatch
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  const heights = () => page.evaluate(() => ['.cm-scroller', '.edit-preview'].map(name => document.querySelector(name)!.clientHeight));
  await expect.poll(async () => { const [source, preview] = await heights(); return preview - source; }).toBeGreaterThan(10);
  // The Target heading's distance below 75% of the shorter (source) viewport, measured from each pane's top.
  const offset = (side: 'source' | 'preview') => page.evaluate(name => {
    const pane = document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!;
    const heading = name === 'source' ? [...pane.querySelectorAll('.cm-line')].find(line => line.textContent === '## Target') : [...pane.querySelectorAll('h2')].find(h => h.textContent?.trim() === 'Target');
    return heading ? heading.getBoundingClientRect().top - pane.getBoundingClientRect().top - 0.75 * document.querySelector('.cm-scroller')!.clientHeight : NaN;
  }, side);
  await page.locator('.edit-preview').dispatchEvent('wheel');
  await expect.poll(async () => {
    const distance = await offset('preview');
    await page.evaluate(d => { const el = document.querySelector<HTMLElement>('.edit-preview')!; el.scrollTop = Number.isFinite(d) ? el.scrollTop + d : 0.3 * el.scrollHeight; }, distance);
    return Math.abs(distance);
  }, { intervals: [100] }).toBeLessThan(2);
  await expect.poll(async () => Math.abs(await offset('source'))).toBeLessThan(4);
  await expect.poll(() => page.locator('.sync-marker').evaluateAll(([a, b]) => Math.abs(a.getBoundingClientRect().top - b.getBoundingClientRect().top))).toBeLessThan(1);
});

test('Alignment guide visibility and thickness update live, persist, hide at zero and reset', async ({ page }) => {
  await openSplit(page, 'sync-guide-settings.md', targetDoc());
  const markers = page.locator('.sync-marker');
  const visibility = page.getByRole('slider', { name: 'Alignment guide visibility', exact: true });
  const thickness = page.getByRole('slider', { name: 'Alignment guide thickness', exact: true });
  const guides = () => markers.evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node, '::after');
    return { opacity: style.opacity, height: style.height, top: style.top, transition: style.transitionDuration };
  }));
  const scroll = () => page.evaluate(() => { document.querySelector<HTMLElement>('.edit-preview')!.scrollTop += 100; });
  await openSettings(page, 'Editor');
  await expect(visibility).toHaveValue('60');
  await expect(thickness).toHaveValue('1');
  await visibility.fill('80'); await thickness.fill('4');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await scroll();
  await expect.poll(guides, { intervals: [25] }).toEqual(Array(2).fill({ opacity: '0.8', height: '4px', top: '-2px', transition: '0.2s' }));
  await expect.poll(guides).toEqual(Array(2).fill({ opacity: '0', height: '4px', top: '-2px', transition: '0.2s' }));
  await page.reload();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await openSettings(page, 'Editor');
  await expect(visibility).toHaveValue('80'); await expect(thickness).toHaveValue('4');
  await visibility.fill('0');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await scroll();
  await expect(markers.first()).toHaveAttribute('data-active', '');
  await expect.poll(guides).toEqual(Array(2).fill({ opacity: '0', height: '4px', top: '-2px', transition: '0.2s' }));
  await openSettings(page, 'Editor');
  await page.getByRole('button', { name: 'Reset alignment guide', exact: true }).click();
  await expect(visibility).toHaveValue('60'); await expect(thickness).toHaveValue('1');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await scroll();
  await expect.poll(guides, { intervals: [25] }).toEqual(Array(2).fill({ opacity: '0.6', height: '1px', top: '-0.5px', transition: '0s' }));
});

// How far (px) the other pane's alignment line is from the leader's: the leader's anchor sits in a heading or paragraph, and its twin in the
// other pane is found by text. Null when the anchor falls between blocks.
const alignGap = (page: Page, leader: 'source' | 'preview', at = 0.25) => page.evaluate(([side, at]) => {
  const pane = (name: string) => document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!;
  const key = (e: Element) => (e.textContent ?? '').replace(/^## /, '').trim().slice(0, 9);
  const blocks = (name: string) => [...pane(name).querySelectorAll<HTMLElement>(name === 'source' ? '.cm-line' : 'h2, p')]
    .filter(e => /^(Section|Para|Short) \d+/.test(key(e)) && e.getBoundingClientRect().height > 0 && (name === 'source' || e.checkVisibility()));
  const anchor = (name: string) => { const el = pane(name); return el.getBoundingClientRect().top + el.clientHeight * at; };
  const other = side === 'source' ? 'preview' : 'source', y = anchor(side);
  const hit = blocks(side).find(e => e.getBoundingClientRect().top <= y && y < e.getBoundingClientRect().bottom);
  if (!hit) return null;
  const a = hit.getBoundingClientRect(), twin = blocks(other).find(e => key(e) === key(hit));
  if (!twin) return Infinity;
  const b = twin.getBoundingClientRect();
  return Math.abs(anchor(other) - (b.top + (y - a.top) / a.height * b.height));
}, [leader, at] as const);
// Waits for the other pane to line up with the leader. The leader is never scrolled here: its anchor must already sit in a block.
async function expectAligned(page: Page, leader: 'source' | 'preview', within = 6) {
  await expect.poll(async () => {
    const gap = await alignGap(page, leader);
    if (gap === null) throw new Error('the leader\'s anchor sits between blocks; place it on a block');
    return gap;
  }, { timeout: 8000 }).toBeLessThan(within);
}
const scrollTops = (page: Page) => page.evaluate(() => [document.querySelector<HTMLElement>('.cm-scroller')!.scrollTop, document.querySelector<HTMLElement>('.edit-preview')!.scrollTop]);
// Scrolls the leader so the given section's heading sits `above` px above its alignment line.
async function placeHeading(page: Page, leader: 'source' | 'preview', title: string, above: number) {
  for (let i = 0; i < 6; i++) { await page.waitForTimeout(100); await page.evaluate(([side, title, above]) => {
    const pane = document.querySelector<HTMLElement>(side === 'source' ? '.cm-scroller' : '.edit-preview')!;
    const heading = [...pane.querySelectorAll(side === 'source' ? '.cm-line' : 'h2')].find(e => (e.textContent ?? '').replace(/^## /, '') === title);
    if (heading) pane.scrollTop += heading.getBoundingClientRect().top - (pane.getBoundingClientRect().top + 0.25 * pane.clientHeight - above);
    else pane.scrollTop = pane.scrollHeight * 0.3;
  }, [leader, title, above] as const); }
}

// Scrolls the leader so the alignment line `at` sits `into` px below the top of the paragraph starting with `prefix`.
async function placeBlock(page: Page, leader: 'source' | 'preview', prefix: string, into: number, at = 0.25) {
  for (let i = 0; i < 6; i++) { await page.waitForTimeout(100); await page.evaluate(([side, prefix, into, at]) => {
    const pane = document.querySelector<HTMLElement>(side === 'source' ? '.cm-scroller' : '.edit-preview')!;
    const block = [...pane.querySelectorAll(side === 'source' ? '.cm-line' : 'p')].find(e => (e.textContent ?? '').startsWith(prefix));
    if (block) pane.scrollTop += block.getBoundingClientRect().top + into - (pane.getBoundingClientRect().top + at * pane.clientHeight);
    else pane.scrollTop = pane.scrollHeight * 0.45;
  }, [leader, prefix, into, at] as const); }
}

for (const leader of ['preview', 'source'] as const) {
  test(`Folding a heading section in the preview keeps the panes aligned with the ${leader} leading`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSplit(page, `sync-fold-${leader}.md`, syncDoc());
    await placeHeading(page, leader, 'Section 8', 6);
    await expectAligned(page, leader);
    const summary = page.locator('.edit-preview summary', { hasText: 'Section 8' }).first();
    for (let i = 0; i < 2; i++) { // collapse, then expand
      const before = await scrollTops(page);
      const leaderIndex = leader === 'source' ? 0 : 1;
      await summary.click();
      await page.waitForTimeout(400);
      expect((await scrollTops(page))[leaderIndex]).toBeCloseTo(before[leaderIndex], -1); // the leader is not disturbed
      await expectAligned(page, leader);
    }
  });
}

test('Resizing the window keeps the panes aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-resize.md', syncDoc());
  await scrollLeader(page, 'preview', 0.5);
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.waitForTimeout(400);
  await expectAligned(page, 'preview');
});

// A rewrap can leave the anchor between blocks: compare how far the nearest Short line sits from each pane's alignment line instead.
const shortOffsetGap = (page: Page) => page.evaluate(() => {
  const pane = (name: string) => document.querySelector<HTMLElement>(name === 'source' ? '.cm-scroller' : '.edit-preview')!;
  const anchor = (name: string) => pane(name).getBoundingClientRect().top + pane(name).clientHeight * 0.25;
  const shorts = (name: string) => [...pane(name).querySelectorAll<HTMLElement>(name === 'source' ? '.cm-line' : 'p')].filter(e => /^Short \d+\./.test(e.textContent ?? ''));
  const near = shorts('source').sort((a, b) => Math.abs(a.getBoundingClientRect().top - anchor('source')) - Math.abs(b.getBoundingClientRect().top - anchor('source')))[0];
  const twin = shorts('preview').find(e => e.textContent === near.textContent)!;
  return Math.abs((near.getBoundingClientRect().top - anchor('source')) - (twin.getBoundingClientRect().top - anchor('preview')));
});
test('Dragging the divider resizes both panes; the guides track the split and the panes stay aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-divider.md', syncDoc());
  await scrollLeader(page, 'preview', 0.5);
  const divider = page.getByRole('separator', { name: 'Resize editor and preview' });
  const layout = () => page.evaluate(() => {
    const panes = [...document.querySelectorAll<HTMLElement>('.edit-pane')], box = document.querySelector('.edit-panes')!.getBoundingClientRect();
    return { share: panes[0].getBoundingClientRect().width / box.width, left: box.left, width: box.width,
      guides: panes.map(pane => parseFloat(pane.querySelector<HTMLElement>('.sync-marker')!.style.getPropertyValue('--sync-guide-width')) + 4 - pane.querySelector<HTMLElement>('.cm-scroller, .edit-preview')!.clientWidth) };
  });
  const { left, width } = await layout();
  const grab = (await divider.boundingBox())!, y = grab.y + 300;
  await page.mouse.move(grab.x + grab.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(left + width * 0.3, y, { steps: 20 });
  // Mid-drag: the panes have reflowed, the guides fit them and stay lit.
  await expect.poll(async () => (await layout()).share).toBeCloseTo(0.3, 2);
  await expect.poll(async () => (await layout()).guides).toEqual([0, 0]);
  await page.waitForTimeout(700);
  for (const marker of await page.locator('.sync-marker').all()) expect(await marker.evaluate(el => getComputedStyle(el, '::after').opacity)).not.toBe('0');
  await expect.poll(() => shortOffsetGap(page)).toBeLessThan(50);
  // A fast flick, released far from the last frame.
  await page.mouse.move(left + width * 0.65, y);
  await page.mouse.up();
  await expect.poll(async () => (await layout()).share).toBeCloseTo(0.65, 2);
  await page.mouse.move(left + width * 0.4, y); // released: moving no longer resizes
  await page.waitForTimeout(400);
  expect((await layout()).share).toBeCloseTo(0.65, 2);
  expect((await layout()).guides).toEqual([0, 0]);
  await expect.poll(() => shortOffsetGap(page)).toBeLessThan(50);
  await page.mouse.move(left + width * 0.65 + 2, y);
  await page.mouse.down();
  await page.mouse.move(0, y); // past the limit
  await page.mouse.up();
  await expect.poll(async () => (await layout()).share).toBeCloseTo(0.2, 2);
  await divider.press('ArrowRight');
  await expect(divider).toHaveAttribute('aria-valuenow', '22');
  await page.reload();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(divider).toHaveAttribute('aria-valuenow', '22');
  await divider.dblclick();
  await expect(divider).toHaveAttribute('aria-valuenow', '50');
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(divider).toHaveCount(0);
});

const detailsDoc = () => syncDoc().replace('## Section 9\n', `<details>\n<summary>Fold me</summary>\n\n${Array.from({ length: 12 }, (_, i) => `Para ${101 + i} ${'lorem ipsum dolor sit amet '.repeat(24)}\n\n`).join('')}</details>\n\n## Section 9\n`);
test('Toggling a raw <details> in the preview keeps its summary in place while the source leads, and the source follows', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-details.md', detailsDoc());
  const summary = page.locator('.edit-preview summary', { hasText: 'Fold me' });
  const top = () => summary.evaluate(el => el.getBoundingClientRect().top - document.querySelector('.edit-preview')!.getBoundingClientRect().top);
  // Put the summary at about 10% of the preview, then scroll the source a little so that it leads.
  await expect.poll(async () => {
    const delta = (await top()) - 90;
    if (Math.abs(delta) < 15) return true;
    await page.evaluate(d => { document.querySelector<HTMLElement>('.edit-preview')!.scrollTop += d; }, delta);
    await page.waitForTimeout(150);
    return false;
  }, { timeout: 10000 }).toBe(true);
  await page.evaluate(() => { document.querySelector<HTMLElement>('.cm-scroller')!.scrollTop += 3; });
  await page.waitForTimeout(300);
  for (let i = 0; i < 2; i++) { // open, then close
    const before = await top();
    await summary.click();
    await page.waitForTimeout(500);
    expect(Math.abs((await top()) - before)).toBeLessThan(2);
    await expectAligned(page, 'preview', 40); // a raw HTML block is one source block, so lines inside it map proportionally
  }
});

test('Opened raw <details> stay open while the source is edited around and inside them', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'details-open.md', '## Section 1\n\nIntro.\n\n<details>\n<summary>First</summary>\n\nfirst body\n\n</details>\n\n<details open>\n<summary>Second</summary>\n\nsecond body\n\n</details>\n\nOutro.\n');
  const details = page.locator('.edit-preview .html-block details'), preview = page.locator('.edit-preview');
  const states = () => details.evaluateAll(nodes => nodes.map(node => (node as HTMLDetailsElement).open));
  await details.nth(0).locator('summary').click();
  await details.nth(1).locator('summary').click();
  await expect.poll(states).toEqual([true, false]);
  const type = async (line: string, text: string) => {
    await page.locator('.cm-line', { hasText: line }).first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(text);
  };
  await type('Intro.', ' more');
  await expect(preview).toContainText('Intro. more');
  await expect.poll(states).toEqual([true, false]);
  await type('Intro.', '\n\nA new block above.');
  await expect(preview).toContainText('A new block above.');
  await expect.poll(states).toEqual([true, false]);
  await type('first body', ' edited');
  await expect(preview).toContainText('first body edited');
  await expect.poll(states).toEqual([true, false]);
  await type('<summary>First', ' renamed');
  await expect(preview).toContainText('First renamed');
  await expect.poll(states).toEqual([true, false]);
  // Changing the authored `open` still wins over an earlier click.
  await details.nth(0).locator('summary').click();
  await expect.poll(states).toEqual([false, false]);
  await page.locator('.cm-line').filter({ hasText: /^<details>$/ }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type(' open');
  await expect.poll(states).toEqual([true, false]);
});

test('Switching between narrow and wide keeps the panes aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-narrow.md', syncDoc());
  await placeBlock(page, 'source', 'Para 3 ', 80);
  await expectAligned(page, 'source', 24);
  for (const width of [800, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => shortOffsetGap(page), { timeout: 8000 }).toBeLessThan(50);
  }
});

test('The preview follows the Document text size and the panes stay aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-doc-size.md', syncDoc());
  await scrollLeader(page, 'source', 0.5);
  const previewHeight = () => page.locator('.edit-preview').evaluate(el => el.scrollHeight);
  const before = await previewHeight();
  await openSettings(page, 'Reading');
  await page.getByRole('slider', { name: 'Document text size', exact: true }).fill('150');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.waitForTimeout(400);
  await expect(page.locator('.edit-preview .plannotator-content')).toHaveCSS('zoom', '1.5');
  expect(await previewHeight()).toBeGreaterThan(before * 1.3);
  await expectAligned(page, 'source', 24);
});

test('Changing Align at keeps the leader and re-aligns the panes at once; the markers fade after', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // A collapsed <details> (many source lines, one preview line) sits between the old and new alignment lines, so the source must move a long way.
  await openSplit(page, 'sync-alignat.md', detailsDoc());
  await placeBlock(page, 'preview', 'Para 9 ', 20, 0.5);
  const [sourceTop, previewTop] = await scrollTops(page);
  await openSettings(page, 'Editor');
  await page.getByRole('slider', { name: /Align at/ }).fill('50');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  // The source re-aligns without any scroll: the preview, which leads, has not moved.
  await expect.poll(async () => (await alignGap(page, 'preview', 0.5)) ?? Infinity, { timeout: 4000 }).toBeLessThan(24);
  expect((await scrollTops(page))[1]).toBeCloseTo(previewTop, -1);
  expect(Math.abs((await scrollTops(page))[0] - sourceTop)).toBeGreaterThan(50);
  await expect(page.locator('.sync-marker').first()).not.toHaveAttribute('data-active', '', { timeout: 2500 });
});

test('Changing the editor text size keeps the panes aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSplit(page, 'sync-size.md', syncDoc());
  await scrollLeader(page, 'preview', 0.5);
  await openSettings(page, 'Editor');
  await page.getByRole('slider', { name: 'Editor text size', exact: true }).fill('150');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.waitForTimeout(400);
  await expectAligned(page, 'preview');
});

test('No feedback loop: one programmatic scroll settles with no further scroll events', async ({ page }) => {
  await openSplit(page, 'sync-loop.md', syncDoc());
  await page.evaluate(() => { const el = document.querySelector<HTMLElement>('.cm-scroller')!; el.scrollTop = 0.5 * (el.scrollHeight - el.clientHeight); });
  const tops = () => page.evaluate(() => [document.querySelector<HTMLElement>('.cm-scroller')!.scrollTop, document.querySelector<HTMLElement>('.edit-preview')!.scrollTop]);
  await expect.poll(async () => { const a = await tops(); await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); return JSON.stringify(a) === JSON.stringify(await tops()) && a[1] > 0; }, { timeout: 15000 }).toBe(true);
  const events = await page.evaluate(() => new Promise<number>(resolve => {
    let count = 0;
    for (const pane of [document.querySelector('.cm-scroller')!, document.querySelector('.edit-preview')!]) pane.addEventListener('scroll', () => { count++; });
    setTimeout(() => resolve(count), 300);
  }));
  expect(events).toBe(0);
});

test('Late image: an image that arrives after the scroll realigns the panes', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('https://images.test/late.svg', async route => {
    await gate;
    await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="500"><rect width="300" height="500" fill="gray"/></svg>' });
  });
  await openSplit(page, 'sync-late.md', syncDoc('![late](https://images.test/late.svg)\n\n'));
  await scrollLeader(page, 'source', 0.5);
  release();
  await expect.poll(() => page.locator('.edit-preview img').evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalHeight > 0)).toBe(true);
  await expect.poll(async () => (await syncGap(page, 'source'))?.gap ?? Infinity).toBeLessThan(24);
});

test('Typing leads: Enter and Backspace in the source do not move it, even after the preview was the leader', async ({ page }) => {
  await openSplit(page, 'sync-keys.md', syncDoc());
  await scrollLeader(page, 'preview', 0.5);
  await page.waitForTimeout(QUIET_MS + 50);
  const top = () => page.locator('.cm-scroller').evaluate(el => el.scrollTop);
  const box = (await page.locator('.cm-scroller').boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + box.height / 2);
  await page.keyboard.press('Home');
  const before = await top();
  // Blank lines above the caret grow the source only; a preview-led sync would pull the source back up under the caret.
  for (let i = 0; i < 8; i++) await page.keyboard.press('Enter');
  await page.waitForTimeout(400); // past the preview debounce and the rebuild
  expect(Math.abs(await top() - before)).toBeLessThan(30);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
  await page.waitForTimeout(400); // past the preview debounce and the rebuild
  expect(Math.abs(await top() - before)).toBeLessThan(30);
});

test('Typing leads: the preview keeps showing the block being typed at the end', async ({ page }) => {
  await openSplit(page, 'sync-typing.md', syncDoc());
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n\nTyped marker paragraph');
  await expect(page.locator('.edit-preview').getByText('Typed marker paragraph')).toBeInViewport();
  await page.keyboard.type(' and more words so the document keeps growing');
  await expect(page.locator('.edit-preview').getByText('Typed marker paragraph and more')).toBeInViewport();
});

test('rendered H1 and last-paragraph spacing match the pre-editor layout in the document and chat', async ({ page }) => {
  const doc = await f.register('spacing.md', 'Intro.\n\n# One\n\nBody.\n\n# Two\n\n# Three\n');
  const first = await f.register('spacing-first.md', '# Only\n\nBody.\n');
  const margin = (name: string, property: 'margin-top' | 'margin-bottom') =>
    page.locator('#document').getByRole('heading', { name, exact: true }).evaluate((node, p) => getComputedStyle(node).getPropertyValue(p), property);
  await page.goto(`${f.url}/?document=${first.id}`);
  await expect.poll(() => margin('Only', 'margin-top')).toBe('0px');
  await page.goto(`${f.url}/?document=${doc.id}`);
  // Non-first H1s keep 1.5rem whether they own a section (One), follow another H1 (Two) or trail it (Three).
  for (const name of ['One', 'Two', 'Three']) await expect.poll(() => margin(name, 'margin-top')).toBe('24px');
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Explain'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('# Reply\n\nFirst.\n\n# Second\n\nLast paragraph.');
  const content = page.locator('.message .plannotator-content').last();
  await expect(content.getByRole('heading', { name: 'Second', exact: true })).toBeVisible();
  expect(await content.getByRole('heading', { name: 'Second', exact: true }).evaluate(n => getComputedStyle(n).marginTop)).toBe('24px');
  expect(await content.getByRole('heading', { name: 'Reply', exact: true }).evaluate(n => getComputedStyle(n).marginTop)).toBe('0px');
  expect(await content.getByText('Last paragraph.', { exact: true }).evaluate(n => getComputedStyle(n).marginBottom)).toBe('0px');
  expect(await content.locator('[data-source-line]').count()).toBe(0);
});

test('agent edit flows into a clean editor and undo cannot revert it', async ({ page }) => {
  const doc = await f.register('flow.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await writeFile(doc.path, '# Title mine\n\nBody text.\n\nAgent paragraph.\n');
  await expect(page.locator('.cm-content')).toContainText('Agent paragraph.');
  await expect(page.getByText('This file changed on disk.')).toHaveCount(0);
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  for (let i = 0; i < 4; i++) await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.cm-content')).toContainText('Agent paragraph.');
});

test('agent edit while dirty shows the banner; Reload loads it and clears undo', async ({ page }) => {
  const doc = await f.register('banner.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' draft');
  await writeFile(doc.path, '# Agent title\n\nBody text.\n');
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('Title draft');
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.getByText('This file changed on disk.')).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('Agent title');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await page.locator('.cm-content').click();
  for (let i = 0; i < 3; i++) await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.cm-content')).toContainText('Agent title');
  await expect(page.locator('.cm-content')).not.toContainText('draft');
});

test('Keep mine then save conflicts; Save anyway overwrites', async ({ page }) => {
  const doc = await f.register('keep.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  await writeFile(doc.path, '# Agent title\n\nBody text.\n');
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save anyway', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Keep mine', exact: true }).click();
  await expect(page.getByText('This file changed on disk.')).toHaveCount(0);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  expect(await readFile(doc.path, 'utf8')).toBe('# Agent title\n\nBody text.\n');
  await page.getByRole('button', { name: 'Save anyway', exact: true }).click();
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  expect(await readFile(doc.path, 'utf8')).toBe('# Title mine\n\nBody text.\n');
});

test('a disk change in flight during a save still reaches the editor', async ({ page }) => {
  const doc = await f.register('flight.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  await page.route('**/api/documents/*/source', async route => {
    const response = await route.fetch();
    await writeFile(doc.path, '# Title mine\n\nBody text.\n\nAgent in flight.\n');
    await new Promise(resolve => setTimeout(resolve, 1500));
    await route.fulfill({ response });
  });
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.cm-content')).toContainText('Agent in flight.');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
});

test('Save anyway does not override a newer change than the one reviewed', async ({ page }) => {
  const doc = await f.register('newer.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  await writeFile(doc.path, '# First agent\n\nBody text.\n');
  await page.getByRole('button', { name: 'Keep mine', exact: true }).click();
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByRole('button', { name: 'Save anyway', exact: true })).toBeVisible();
  const refetched = page.waitForResponse(async response => response.request().method() === 'GET'
    && new URL(response.url()).pathname === `/api/documents/${doc.id}` && (await response.text()).includes('Newest agent'));
  await writeFile(doc.path, '# Newest agent\n\nBody text.\n');
  await refetched;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const saves: Promise<unknown>[] = [];
  page.on('request', request => { if (request.url().endsWith('/source')) saves.push(request.response()); });
  await page.getByRole('button', { name: 'Save anyway', exact: true }).click();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await Promise.all(saves);
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  expect(await readFile(doc.path, 'utf8')).toBe('# Newest agent\n\nBody text.\n');
});

test('Save anyway works on the first click even before the editor refetched the agent version', async ({ page }) => {
  const doc = await f.register('first-click.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  // Hold the document refetch so the 409 arrives first.
  await page.route(new RegExp(`/api/documents/${doc.id}$`), async route => { await new Promise(resolve => setTimeout(resolve, 3000)); await route.continue(); });
  await writeFile(doc.path, '# Agent title\n\nBody text.\n');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByRole('button', { name: 'Save anyway', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Save anyway', exact: true }).click();
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  expect(await readFile(doc.path, 'utf8')).toBe('# Title mine\n\nBody text.\n');
});

test('the conflict banner and leave dialog buttons are styled as buttons', async ({ page }) => {
  const doc = await f.register('styled.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  await writeFile(doc.path, '# Agent title\n\nBody text.\n');
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  await expect(page.locator('.markdown-edit-banner button').first()).toHaveCSS('border-top-width', '1px');
});

test('an external close keeps unsaved edits on the closed screen', async ({ page }) => {
  const doc = await f.register('closing.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' unsaved words');
  await expect(page.getByText('● Unsaved')).toBeVisible();
  expect((await f.view(`/api/documents/${doc.id}`, undefined, 'DELETE')).status).toBe(200);
  await expect(page.getByRole('heading', { name: 'Document closed' })).toBeVisible();
  await expect(page.getByText('closed while you had unsaved edits')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Unsaved edits' })).toHaveValue('# Title unsaved words\n\nBody text.\n');
});

test('an agent edit in a clean editor leaves the sidebar draft attachment alone', async ({ page }) => {
  const doc = await f.register('remote.md', '# Title\n\nQuoted marker text.\n\nTail.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Hide conversations' }).click();
  await selectEditorText(page, 3, 'Quoted '.length, 'marker'.length);
  await page.getByRole('button', { name: 'Show conversations' }).click();
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await selectEditorText(page, 3, 'Quoted '.length, 'marker'.length);
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
  await writeFile(doc.path, '# Title\n\nTail.\n');
  await expect(page.locator('.cm-content')).not.toContainText('marker');
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('.draft-selection')).toContainText('marker');
});

// Real keystrokes: select `length` characters starting at `offset` on 1-based `line`.
async function selectEditorText(page: Page, line: number, offset: number, length: number) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  for (let i = 1; i < line; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
  for (let i = 0; i < offset; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.down('Shift');
  for (let i = 0; i < length; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.up('Shift');
}

test('selecting in the source pane starts a thread with a source quote', async ({ page }) => {
  const source = '# Title\n\nThird line has a **marker** word.\n';
  const doc = await f.register('a.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const sent: any[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  await selectEditorText(page, 3, 'Third line has a '.length, '**marker**'.length);
  await pressSidecarShortcut(page, 'n');
  await page.getByLabel('Comment', { exact: true }).fill('What is this?');
  await page.getByRole('button', { name: 'Send comment' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].fileQuote).toBeUndefined();
  expect(sent[0].quote).toMatchObject({ exact: '**marker**', start: source.indexOf('**marker**'), end: source.indexOf('**marker**') + '**marker**'.length });
  await expect(page.locator('.cm-content .edit-quote')).toContainText('**marker**');
  await expect.poll(() => paintedInPreview(page)).toBe('marker');
});

test('Two panes: raw source on the left, rendered preview on the right, preview follows typing', async ({ page }) => {
  const doc = await f.register('two.md', '# Title\n\nHello **world** now.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('Hello **world** now.');
  await expect(page.locator('.edit-preview strong')).toHaveText('world');
  const [source, preview] = await Promise.all([page.locator('.cm-editor').boundingBox(), page.locator('.edit-preview').boundingBox()]);
  expect(source!.x).toBeLessThan(preview!.x);
  expect(Math.abs(source!.width - preview!.width)).toBeLessThan(4);
  await selectEditorText(page, 3, 'Hello **world**'.length, 0);
  await page.keyboard.type('!');
  await expect(page.locator('.edit-preview')).toContainText('Hello world! now.');
});

test('Tab indents source lines, Shift-Tab outdents, and Escape then Tab leaves the editor', async ({ page }) => {
  const doc = await f.register('tabs.md', 'first\nsecond');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const content = page.locator('.cm-content');
  const lines = () => content.locator('.cm-line').allTextContents();
  await content.click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('Tab');
  await expect(content).toBeFocused();
  await expect.poll(lines).toEqual(['  first', 'second']);
  await page.keyboard.press('Shift+Tab');
  await expect.poll(lines).toEqual(['first', 'second']);

  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Tab');
  await expect(content).toBeFocused();
  await expect.poll(lines).toEqual(['  first', '  second']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(lines).toEqual(['first', 'second']);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(lines).toEqual(['  first', '  second']);
  await page.keyboard.press('Shift+Tab');
  await expect.poll(lines).toEqual(['first', 'second']);

  await page.keyboard.press('Escape'); // Clear the text selection first.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(content).not.toBeFocused();
  await expect.poll(lines).toEqual(['first', 'second']);
  await content.click();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+Tab');
  await expect(content).not.toBeFocused();
  await expect.poll(lines).toEqual(['first', 'second']);
  expect(await readFile(doc.path, 'utf8')).toBe('first\nsecond');
});

test('Vim mode edits, undoes, saves with :w, and toggles off keeping text and history', async ({ page }) => {
  const doc = await f.register('vim.md', 'first\nsecond\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Editor');
  const toggle = page.getByRole('checkbox', { name: 'Vim mode' });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const content = page.locator('.cm-content'), lines = () => content.locator('.cm-line').allTextContents();
  await content.click();
  await page.keyboard.press('g'); await page.keyboard.press('g');
  // Normal mode: keys are commands, not text.
  await expect(content).toHaveAttribute('contenteditable', 'false');
  await page.keyboard.press('A');
  await expect(content).toHaveAttribute('contenteditable', 'true');
  await page.keyboard.type(' typed');
  await page.keyboard.press('Escape');
  await expect.poll(lines).toEqual(['first typed', 'second', '']);
  await expect(page.getByText('● Unsaved')).toBeVisible();
  await page.keyboard.type('jdd');
  await expect.poll(lines).toEqual(['first typed', '']);
  await page.keyboard.type('u');
  await expect.poll(lines).toEqual(['first typed', 'second', '']);
  await page.keyboard.press('Control+r');
  await expect.poll(lines).toEqual(['first typed', '']);
  await expect(page.locator('.edit-preview p')).toHaveText('first typed');
  await page.keyboard.type(':w');
  await page.keyboard.press('Enter');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  expect(await readFile(doc.path, 'utf8')).toBe('first typed\n');
  // Mod-s still saves from insert mode.
  await page.keyboard.type('ggIx');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  expect(await readFile(doc.path, 'utf8')).toBe('xfirst typed\n');
  // Tab indents while inserting; in normal mode it leaves the editor without editing.
  await page.keyboard.press('Tab');
  await expect.poll(lines).toEqual(['  xfirst typed', '']);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(content).not.toBeFocused();
  await expect.poll(lines).toEqual(['  xfirst typed', '']);

  // Turning Vim off keeps the text and its undo history in the open editor.
  await openSettings(page, 'Editor');
  await toggle.uncheck();
  await page.keyboard.press('Escape');
  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('jk');
  await expect.poll(lines).toEqual(['  xfirst typed', 'jk']);
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(lines).toEqual(['xfirst typed', '']);
  expect(await page.evaluate(() => document.cookie)).toContain('sidecar-vim-mode=false');
});

test('Vim Enter and Backspace stay motions in Markdown while Insert mode still continues lists', async ({ page }) => {
  const doc = await f.register('vim-enter.md', '- one\n- two\n- three\n- four\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const lines = page.locator('.cm-line');
  await page.locator('.cm-content').focus();
  await page.keyboard.type('ggd');
  await page.keyboard.press('Enter');
  await expect(lines).toHaveText(['- three', '- four', '']);
  await page.keyboard.type('P');
  await expect(lines).toHaveText(['- one', '- two', '- three', '- four', '']);
  await page.keyboard.type('ggy');
  await page.keyboard.press('Enter');
  await page.keyboard.type('GP');
  await expect(lines).toHaveText(['- one', '- two', '- three', '- four', '- one', '- two', '']);
  await page.keyboard.type('uggV');
  await page.keyboard.press('Enter');
  await page.keyboard.type('d');
  await expect(lines).toHaveText(['- three', '- four', '']);
  await page.keyboard.type('ugg');
  await page.keyboard.press('Enter');
  await page.keyboard.type('x');
  await expect(lines).toHaveText(['- one', ' two', '- three', '- four', '']);
  await page.keyboard.type('uggllld');
  await page.keyboard.press('Backspace');
  await expect(lines.first()).toHaveText('- ne');
  await page.keyboard.type('A');
  await page.keyboard.press('Enter');
  await page.keyboard.type('new');
  await expect(lines.nth(1)).toHaveText('- new');
});

test('Vim clipboard yanks accept motions, lines and visual selections', async ({ page }) => {
  const doc = await f.register('clipboard.md', 'first word\nsecond\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
    value: async (text: string) => { document.body.dataset.yank = text; },
  }));
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await expect(page.getByRole('radio', { name: 'Blue', exact: true })).toBeChecked();
  await page.getByRole('radio', { name: 'Amber', exact: true }).check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('.cm-content').click();
  await expect(page.locator('.cm-fat-cursor').first()).toHaveCSS('background-color', 'rgb(255, 209, 102)');
  for (const [keys, text] of [['gg0\\yiw', 'first'], ['\\yy', 'first word\n'], ['0vll\\y', 'fir']]) {
    await page.keyboard.type(keys);
    await expect(page.locator('body')).toHaveAttribute('data-yank', text);
  }
  await page.keyboard.type('0vll');
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  await expect(page.locator('.cm-content')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('Named editor themes restore custom background and text after reload and switch back to defaults', async ({ page }) => {
  await openSplit(page, 'themes.md', syncDoc());
  await openSettings(page, 'Editor');
  const field = page.getByLabel('Color to edit'), color = page.getByLabel('Custom color');
  await field.selectOption('bg'); await expect(page.getByText('Choose custom color')).toBeVisible();
  await color.fill('#002030'); await page.getByLabel('Red channel').fill('25'); await page.getByLabel('Red channel').press('Enter');
  await expect(color).toHaveValue('#192030');
  await field.selectOption('text'); await color.fill('#efebde');
  await page.getByLabel('Theme name').fill('Evening');
  await page.getByRole('button', { name: 'Save theme' }).click();
  const theme = page.getByRole('combobox', { name: 'Theme', exact: true });
  await theme.selectOption('');
  await expect(page.locator('.source-editor .cm-editor')).not.toHaveCSS('background-color', 'rgb(25, 32, 48)');
  await theme.selectOption({ label: 'Gruvbox Dark' });
  await expect(page.locator('.source-editor .cm-editor')).toHaveCSS('background-color', 'rgb(40, 40, 40)');
  await theme.selectOption('Evening');
  await page.reload();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.source-editor .cm-editor')).toHaveCSS('background-color', 'rgb(25, 32, 48)');
  await expect(page.locator('.source-editor .cm-editor')).toHaveCSS('color', 'rgb(239, 235, 222)');
});

test('Vim motions in the source lead the preview scroll', async ({ page }) => {
  await page.context().addCookies([{ name: 'sidecar-vim-mode', value: 'true', url: f.url }]);
  await openSplit(page, 'vim-scroll.md', Array.from({ length: 30 }, (_, i) => `## Section ${i + 1}\n\nPara ${i + 1} ${'text '.repeat(60)}\n`).join('\n'));
  await page.locator('.cm-content').click();
  const previewTop = () => page.locator('.edit-preview').evaluate(el => el.scrollTop);
  await page.keyboard.type('G');
  await expect.poll(previewTop).toBeGreaterThan(500);
  await page.keyboard.type('gg');
  await expect.poll(previewTop).toBeLessThan(50);
});

test('No Plannotator editor: a plain CodeMirror source pane', async ({ page }) => {
  const doc = await f.register('plain.md', '# Title\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('# Title');
  await expect(page.locator('.cm-gutters')).toHaveCount(0);
  await expect(page.locator('[class*="atomic"], [class*="live-preview"]')).toHaveCount(0);
  expect(await (await page.request.get(`${f.url}/app.js`)).text()).not.toContain('atomic-editor');
});

test('Preview selection: selecting rendered text quotes the source around it', async ({ page }) => {
  const source = '# Title\n\nHello **world** now.\n';
  const doc = await f.register('preview-select.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.edit-preview strong')).toHaveText('world');
  const sent: any[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  await page.locator('.edit-preview-article').evaluate(article => {
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    const start = nodes.find(node => node.data.includes('Hello'))!, end = nodes.find(node => node.data === 'world')!;
    const range = document.createRange(); range.setStart(start, start.data.indexOf('Hello')); range.setEnd(end, 3);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    article.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await pressSidecarShortcut(page, 'n');
  await page.getByLabel('Comment', { exact: true }).fill('Why?');
  await page.getByRole('button', { name: 'Send comment' }).click();
  await expect.poll(() => sent.length).toBe(1);
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
  expect(sent[0].quote.exact).toBe('Hello **wor');
  expect(source.slice(sent[0].quote.start, sent[0].quote.end)).toBe('Hello **wor');
});

async function commentWithDraft(page: Page) {
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Check this');
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toBeVisible();
}

test('Save & send after typing elsewhere restamps the quote with the saved version', async ({ page }) => {
  const doc = await f.register('typing-elsewhere.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await commentWithDraft(page);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('Intro line.\n\n');
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Save & send' }).click();
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(text).toBe('Intro line.\n\n# Title\n\nBody with a marker inside.\n');
  expect(sent[0].quote).toMatchObject({ exact: 'marker', start: text.indexOf('marker'), end: text.indexOf('marker') + 6, version: saved[0] });
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
});

test('select while dirty, save, then send: the quote is of the saved text and version', async ({ page }) => {
  const doc = await f.register('dirty-save-send.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Check this');
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Send comment' }).click();
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(sent[0].quote.version).toBe(saved.at(-1));
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe(sent[0].quote.exact);
  expect(sent[0].quote.exact).toBe('marker');
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
});

test('a send that fails after the save is retried with the same correct quote and id', async ({ page }) => {
  const doc = await f.register('retry-send.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const attempts: any[] = [];
  await page.route('**/api/questions', async route => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary failure' }) });
    await route.continue();
  });
  await commentWithDraft(page);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('Intro line.\n\n');
  const send = page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: /send/i });
  await send.click();
  await expect.poll(() => attempts.length).toBe(1);
  await expect(page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('alert')).toBeVisible();
  await send.click();
  await expect.poll(() => attempts.length).toBe(2);
  const text = await readFile(doc.path, 'utf8');
  for (const attempt of attempts) expect(text.slice(attempt.quote.start, attempt.quote.end)).toBe('marker');
  expect(attempts[1].quote).toEqual(attempts[0].quote);
  expect(attempts[1].clientMessageId).toBe(attempts[0].clientMessageId);
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
});

test('typing in the source pane patches the preview in place: same article, quote still painted, scroll following the source', async ({ page }) => {
  await longDocWithQuote(page);
  await expect.poll(() => paintedInPreview(page)).toBe('marker');
  await page.locator('.cm-scroller').evaluate(el => { el.scrollTop = 0.5 * (el.scrollHeight - el.clientHeight); });
  const previewTop = () => page.locator('.edit-preview').evaluate(el => el.scrollTop);
  await expect.poll(previewTop).toBeGreaterThan(300);
  await page.waitForTimeout(QUIET_MS + 50);
  const before = await previewTop();
  await page.locator('.edit-preview').evaluate(() => { (window as any).__article = document.querySelector('.edit-preview-article'); });
  const box = (await page.locator('.cm-scroller').boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + box.height / 2);
  await page.keyboard.press('End');
  await page.keyboard.type(' extra');
  await expect(page.locator('.edit-preview')).toContainText(' extra');
  expect(await page.evaluate(() => (window as any).__article === document.querySelector('.edit-preview-article'))).toBe(true);
  // The patch does not reset the preview: it stays at the position synced to the source.
  await page.waitForTimeout(400);
  expect(Math.abs(await previewTop() - before)).toBeLessThan(60);
  await expect.poll(() => paintedInPreview(page)).toBe('marker');
});

test('a pending editor quote made while dirty is restamped when Done saves, then sent from the reading view', async ({ page }) => {
  const doc = await f.register('done-restamp.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Check this');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: /send/i }).click();
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(sent[0].quote.version).toBe(saved.at(-1));
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe('marker');
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
});

test('a thread draft holding a dirty editor quote is restamped on Done, and dropped on Discard', async ({ page }) => {
  const doc = await f.register('done-draft.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Start'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('Ok.');
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await input.fill('About it'); await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(sent[0].quote.version).toBe(saved.at(-1));
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe('marker');
  await answer('Ok again.');
  // Discard: the quote's text is still in the saved source, so the draft keeps it, restamped for the saved version.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' more');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await input.fill('After discard'); await input.press('Enter');
  await expect.poll(() => sent.length).toBe(2);
  expect(text.slice(sent[1].quote.start, sent[1].quote.end)).toBe('marker');
  expect(sent[1].quote.version).toBe(saved.at(-1));
  await answer('Ok third.');
  // Discard when the quoted text only existed in the unsaved edit: the quote is dropped from the draft.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' freshword');
  await selectEditorText(page, 1, '# Title typed '.length, 'freshword'.length);
  await expect(page.locator('.draft-selection')).toContainText('freshword');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator('.draft-selection')).toHaveCount(0);
});

test('Done then Discard keeps the floating composer text as a draft when its quote only existed in the unsaved edit', async ({ page }) => {
  const doc = await f.register('discard-composer.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' freshword');
  await selectEditorText(page, 1, '# Title '.length, 'freshword'.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Keep these words');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep these words');
  expect(await readFile(doc.path, 'utf8')).toBe('# Title\n\nBody with a marker inside.\n');
});

test('Done then Discard keeps a floating composer open on a quote that is still in the saved text', async ({ page }) => {
  const doc = await f.register('discard-composer-kept.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Still valid');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.getByLabel('Comment', { exact: true })).toHaveValue('Still valid');
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: /send/i }).click();
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(text).toBe('# Title\n\nBody with a marker inside.\n');
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe('marker');
  expect(sent[0].quote.version).toBe((await state()).documents[doc.id].version);
  await expect(page.getByRole('dialog', { name: 'Comment on selection' })).toHaveCount(0);
});

test('without the Custom Highlight API, edit mode still renders both panes', async ({ page }) => {
  await page.addInitScript(() => { delete (CSS as any).highlights; delete (window as any).Highlight; });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await longDocWithQuote(page);
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('.edit-preview')).toContainText('Filler line 1.');
  await expect(page.locator('.cm-content .edit-quote')).toContainText('marker');
  await typeAtEndOfFirstLine(page, ' x');
  await expect(page.locator('.edit-preview')).toContainText('Filler line 1. x');
  await page.locator('.edit-preview').getByText('Filler line 2.').click();
  expect(errors).toEqual([]);
});

test('an older thread draft with a dirty editor quote is restamped at send, after Done saves', async ({ page }) => {
  const doc = await f.register('older-draft.md', '# Title\n\nBody with a marker and a second word.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Start'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('Ok.');
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  // Another thread takes the next selection; the first draft keeps its quote of the unsaved text.
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation' }).click();
  await selectEditorText(page, 3, 'Body with a marker and a '.length, 'second'.length);
  await expect(page.locator('.draft-selection')).toContainText('second');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await page.locator('.thread-row').filter({ hasText: 'Ok.' }).first().click();
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await page.getByLabel('Message', { exact: true }).fill('About marker'); await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(sent[0].quote.version).toBe(saved.at(-1));
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe(sent[0].quote.exact);
  expect(sent[0].quote.exact).toBe('marker');
  await expect(page.locator('.message.user').filter({ hasText: 'About marker' })).toBeVisible();
  await expect(page.locator('.draft-selection')).toHaveCount(0);
});

test('a thread draft quoting unsaved text survives save and reload, and is restamped when sent', async ({ page }) => {
  const doc = await f.register('reload-draft.md', '# Title\n\nBody with a marker and a second word.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Start'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('Ok.');
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => saved.length).toBe(1);
  await page.reload();
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await page.getByLabel('Message', { exact: true }).fill('About marker'); await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(sent[0].quote.version).toBe(saved.at(-1));
  expect(sent[0].quote.exact).toBe('marker');
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe('marker');
  await expect(page.locator('.draft-selection')).toHaveCount(0);
});

test('a quote made while dirty, with the sidebar closed and another selection taken, is restamped when Done saves and sent later', async ({ page }) => {
  const doc = await f.register('flow-b.md', '# Title\n\nBody with a marker and a second word.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Start'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('Ok.');
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.locator('.draft-selection')).toHaveCount(0);
  await selectEditorText(page, 3, 'Body with a marker and a '.length, 'second'.length);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await page.locator('.thread-row').filter({ hasText: 'Ok.' }).first().click();
  await page.getByLabel('Message', { exact: true }).fill('About marker'); await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(sent[0].quote.version).toBe(saved.at(-1));
  expect(sent[0].quote.exact).toBe('marker');
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe('marker');
  await expect(page.locator('.message.user').filter({ hasText: 'About marker' })).toBeVisible();
  await expect(page.locator('.draft-selection')).toHaveCount(0);
});

test('re-entering edit mode and pressing Done untouched keeps the restamped quote and the composer text', async ({ page }) => {
  const doc = await f.register('reenter.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await commentWithDraft(page);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  const composer = page.getByRole('dialog', { name: 'Comment on selection' });
  await expect(composer).toBeVisible();
  await expect(composer.getByLabel('Comment', { exact: true })).toHaveValue('Check this');
});


test('Save & send is blocked with Passage changed once the quoted text was edited away', async ({ page }) => {
  const doc = await f.register('deleted-passage.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  let asked = 0;
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') asked++; });
  await commentWithDraft(page);
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await page.keyboard.type('thing');
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Save & send' }).click();
  await expect(page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('alert')).toContainText('Passage changed');
  expect(asked).toBe(0);
});

test('sending while dirty saves first', async ({ page }) => {
  const doc = await f.register('save-send.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 0, 4);
  const order: string[] = [];
  await page.route('**/api/questions', async route => {
    order.push(await readFile(doc.path, 'utf8'));
    await route.continue();
  });
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('Check');
  await expect(page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Save & send' })).toBeVisible();
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Save & send' }).click();
  await expect.poll(() => order.length).toBe(1);
  expect(order[0]).toBe('# Title typed\n\nBody text.\n');
});

test('Save & send aborts on conflict', async ({ page }) => {
  const doc = await f.register('conflict-send.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' mine');
  await writeFile(doc.path, '# Agent title\n\nBody text.\n');
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  await page.getByRole('button', { name: 'Keep mine', exact: true }).click();
  let asked = 0;
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') asked++; });
  await selectEditorText(page, 3, 0, 4);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const input = page.getByLabel('Comment', { exact: true });
  await input.fill('Keep this draft');
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Save & send' }).click();
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  expect(asked).toBe(0);
  await expect(input).toHaveValue('Keep this draft');
});

test('edit-mode quote shows Passage changed after its text is deleted and saved', async ({ page }) => {
  const doc = await f.register('gone.md', '# Title\n\nDelete this phrase soon.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await selectEditorText(page, 3, 'Delete this '.length, 'phrase'.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('About this');
  await page.getByRole('button', { name: 'Send comment' }).click();
  await expect(page.locator('.cm-content .edit-quote')).toContainText('phrase');
  await selectEditorText(page, 3, 'Delete this '.length, 'phrase '.length);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await expect(page.getByText('Passage changed').first()).toBeVisible();
});

test('view-mode selection still works unchanged in view mode', async ({ page }) => {
  const doc = await f.register('view.md', '# Title\n\nSelect these words please.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.locator('#document p').evaluate(p => {
    const range = document.createRange(); range.selectNodeContents(p);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    document.getElementById('document')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
});

async function quoteInEditor(page: Page, line: number, offset: number, word: string) {
  await selectEditorText(page, line, offset, word.length);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByLabel('Comment', { exact: true }).fill('About this');
  await page.getByRole('button', { name: 'Send comment' }).click();
  await expect(page.locator('.cm-content .edit-quote')).toContainText(word);
}

test('clicking a painted mark keeps typing in the editor and opens its thread', async ({ page }) => {
  const doc = await f.register('mark-click.md', '# Title\n\nDelete this phrase soon.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await quoteInEditor(page, 3, 'Delete this '.length, 'phrase');
  await page.getByRole('button', { name: 'Threads', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Thread conversation' })).toHaveCount(0);
  await page.locator('.cm-content .edit-quote').click();
  await expect(page.getByRole('region', { name: 'Thread conversation' })).toBeVisible();
  await page.keyboard.type('ZZ');
  await expect(page.locator('.cm-content')).toContainText('ZZ');
});

test('typing over a selection removes the stale selection toolbar', async ({ page }) => {
  const doc = await f.register('stale.md', '# Title\n\nReplace this word now.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await selectEditorText(page, 3, 'Replace this '.length, 'word'.length);
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
  await page.keyboard.type('thing');
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0);
});

test('edit-mode marks are painted again after Reload remounts the editor', async ({ page }) => {
  const body = 'Intro paragraph that keeps the heading away.\n\nDelete this phrase soon.\n';
  const doc = await f.register('reload-marks.md', `# Title\n\n${body}`);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await quoteInEditor(page, 5, 'Delete this '.length, 'phrase');
  await typeAtEndOfFirstLine(page, ' draft');
  await writeFile(doc.path, `# Agent title\n\n${body}`);
  await expect(page.getByText('This file changed on disk.')).toBeVisible();
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('Agent title');
  await expect(page.locator('.cm-content .edit-quote')).toContainText('phrase');
});

test('edit-mode quotes are not called changed while the document loads', async ({ page }) => {
  const doc = await f.register('early.md', '# Title\n\nDelete this phrase soon.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await quoteInEditor(page, 3, 'Delete this '.length, 'phrase');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/documents/${doc.id}`, async route => { await held; await route.continue(); });
  await page.reload();
  await expect(page.locator('.sidebar').getByText('phrase').first()).toBeVisible();
  await expect(page.getByText(/Passage changed|Selection changed/)).toHaveCount(0);
  release();
  await expect(page.locator('#document')).toContainText('Delete this phrase soon.');
  await expect(page.getByText(/Passage changed|Selection changed/)).toHaveCount(0);
});

const markInView = (page: Page) => page.evaluate(() => {
  const mark = document.querySelector('.cm-content .edit-quote')?.getBoundingClientRect(), box = document.querySelector('.cm-scroller')!.getBoundingClientRect();
  return !!mark && mark.top >= box.top && mark.bottom <= box.bottom;
});
async function longDocWithQuote(page: Page) {
  const lines = Array.from({ length: 60 }, (_, i) => i === 19 ? 'Line twenty has a marker word.' : `Filler line ${i + 1}.`);
  const doc = await f.register('reveal-edit.md', lines.join('\n\n') + '\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const line = (await readFile(doc.path, 'utf8')).split('\n').findIndex(text => text.includes('marker word')) + 1;
  await quoteInEditor(page, line, 'Line twenty has a '.length, 'marker');
  return line;
}

const showQuote = (page: Page, word: string) => page.locator('.sidebar').getByRole('button', { name: new RegExp(`Show passage: .*${word}`) }).first();

test('clicking an edit-made quote in view mode reveals it in view mode without entering edit mode', async ({ page }) => {
  await longDocWithQuote(page);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await page.locator('main.canvas').evaluate(node => node.scrollTo(0, 0));
  await showQuote(page, 'marker').click();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator('#document mark').first()).toContainText('marker');
  await expect(page.locator('#document mark').first()).toBeInViewport();
});

test('clicking an edit-mode quote while editing scrolls the source pane to it and marks it', async ({ page }) => {
  await longDocWithQuote(page);
  await page.evaluate(() => document.querySelector('.cm-scroller')!.scrollTo(0, 0));
  await expect.poll(() => markInView(page)).toBe(false);
  await showQuote(page, 'marker').click();
  await expect.poll(() => markInView(page)).toBe(true);
  await expect(page.locator('.cm-content .edit-quote-active')).toContainText('marker');
  await expect(page.locator('.cm-editor')).toBeVisible();
});

async function passageThread(page: Page) {
  const doc = await f.register('passage-guard.md', '# Title\n\nHighlighted passage here.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Where?'); await input.press('Enter'); await expect(input).toHaveValue('');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Highlighted passage here."}]}]]\nSee [the passage](#selection-1).');
  await expect(page.locator('.sidebar').getByRole('button', { name: /Show passage/ }).first()).toBeVisible();
  return doc;
}

test('clicking a view-made quote while editing stays in edit mode and marks it in the source pane', async ({ page }) => {
  await passageThread(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await page.locator('.sidebar').getByRole('button', { name: /Show passage/ }).first().click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('.cm-content .edit-quote-active')).toContainText('Highlighted passage here.');
  await expect.poll(() => paintedInPreview(page)).toBe('Highlighted passage here.');
});

test('while dirty, revealing a view-made quote neither asks nor leaves edit mode', async ({ page }) => {
  await passageThread(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await page.locator('.sidebar').getByRole('button', { name: /Show passage/ }).first().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('Title typed');
  await expect(page.locator('.cm-content .edit-quote-active')).toContainText('Highlighted passage here.');
});

test('accepting a proposal while dirty is blocked; once clean it flows into the editor', async ({ page }) => {
  const doc = await proposalReply(page);
  const original = await readFile(doc.path, 'utf8');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  // Reviewing never switches modes or asks to leave: the window opens over the editor, and only accepting is blocked.
  await page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Unsaved changes' })).toHaveCount(0);
  const window = page.getByRole('dialog', { name: 'Proposed change' });
  await expect(window).toBeVisible();
  await window.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(window.getByRole('alert')).toContainText('Save or discard your edits first');
  await page.keyboard.press('Escape');
  await expect(window).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('Retry policy typed');
  const acceptAll = page.locator('.sidebar').getByRole('button', { name: /^Accept all/ });
  await acceptAll.click();
  await expect(page.locator('.sidebar').getByRole('alert').filter({ hasText: 'Save or discard your edits first' })).toBeVisible();
  expect(await readFile(doc.path, 'utf8')).toBe(original);
  // Undoing the typing makes the editor clean again, which allows the accept.
  await page.locator('.cm-content').focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await acceptAll.click();
  await expect(page.locator('.cm-content')).toContainText('temporary failures');
  expect(await readFile(doc.path, 'utf8')).toContain('temporary failures');
});

test('a proposal click in a clean editor stays in edit mode, reveals the passage and opens the window', async ({ page }) => {
  const doc = await proposalReply(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await page.locator('.cm-scroller').evaluate(el => { el.scrollTop = 0; });
  await page.locator('.sidebar .proposal-card').getByRole('button', { name: 'Review change', exact: true }).click();
  const window = page.getByRole('dialog', { name: 'Proposed change' });
  await expect(window).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Unsaved changes' })).toHaveCount(0);
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('.cm-content .edit-quote-active')).toBeVisible();
  const box = (await window.boundingBox())!;
  expect(box.width).toBeGreaterThan(0);
  expect(await readFile(doc.path, 'utf8')).not.toContain('temporary failures');
});

test('phone edit mode fits the viewport: no page scroll, all header controls visible, follows a shorter viewport', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  cleanup.unshift(() => context.close());
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));
  const doc = await f.register('phone-edit.md', Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of the phone document.`).join('\n\n') + '\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await typeAtEndOfFirstLine(page, ' x');
  await expect(page.getByText('● Unsaved')).toBeVisible();
  const editorBottom = () => page.locator('.markdown-edit-mode').evaluate(el => el.getBoundingClientRect().bottom);
  expect(await editorBottom()).toBeLessThanOrEqual(844);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.body.scrollHeight <= innerHeight)).toBe(true);
  const header = [page.locator('.topbar .agent-status'), page.getByText('● Unsaved'), ...['Save', 'Done', 'Menu'].map(name => page.getByRole('button', { name, exact: true }))];
  const boxes = [];
  for (const control of header) { await expect(control).toBeVisible(); boxes.push((await control.boundingBox())!); }
  for (const box of boxes) { expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(390); }
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    const x = boxes[a], y = boxes[b];
    expect(x.x + x.width <= y.x + 0.5 || y.x + y.width <= x.x + 0.5 || x.y + x.height <= y.y || y.y + y.height <= x.y).toBe(true);
  }
  // The keyboard shrinks the viewport: the app sets --mobile-height; the editor shrinks with it.
  await page.locator('.viewer').evaluate(el => (el as HTMLElement).style.setProperty('--mobile-height', '500px'));
  await expect.poll(editorBottom).toBeLessThanOrEqual(500);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
  expect(await page.locator('.markdown-edit-mode').evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(200);
});

test('Save & send quotes the saved text even when more is typed while the save is in flight', async ({ page }) => {
  const doc = await f.register('typing-during-save.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const sent: any[] = [], saved: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  page.on('response', async response => { if (response.url().endsWith('/source') && response.request().method() !== 'GET') saved.push((await response.json()).version); });
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let isHeld = false;
  await page.route('**/source', async route => {
    if (route.request().method() === 'GET' || isHeld) return route.continue();
    isHeld = true; await held; await route.continue();
  });
  await commentWithDraft(page);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('Intro line.\n\n');
  await page.getByRole('dialog', { name: 'Comment on selection' }).getByRole('button', { name: 'Save & send' }).click();
  await expect.poll(() => isHeld).toBe(true);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('Typed during the save.\n\n');
  release();
  await expect.poll(() => sent.length).toBe(1);
  const text = await readFile(doc.path, 'utf8');
  expect(text).toBe('Intro line.\n\n# Title\n\nBody with a marker inside.\n');
  expect(sent[0].quote).toMatchObject({ exact: 'marker', start: text.indexOf('marker'), end: text.indexOf('marker') + 6, version: saved[0] });
  expect(text.slice(sent[0].quote.start, sent[0].quote.end)).toBe(sent[0].quote.exact);
  await expect(page.locator('.cm-content')).toContainText('Typed during the save.');
});

test('a draft from before the source quotes, whose offsets no longer fit its own version, is restamped at send', async ({ page }) => {
  const doc = await f.register('v5-draft.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Start'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('Ok.');
  const snapshot = await state(), threadId = Object.keys(snapshot.threads)[0], version = snapshot.documents[doc.id].version;
  const source = await readFile(doc.path, 'utf8'), at = source.indexOf('marker');
  const draft = { text: 'About it', retry: null, quote: { exact: 'marker', prefix: source.slice(Math.max(0, at - 32), at), suffix: source.slice(at + 6, at + 38), start: 3, end: 9, version, isPositionVerified: true } };
  await page.evaluate(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), { key: `sidecar-draft:${doc.id}:${threadId}`, draft });
  const sent: any[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/questions') && request.method() === 'POST') sent.push(request.postDataJSON()); });
  await page.reload();
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].quote).toMatchObject({ exact: 'marker', start: at, end: at + 6, version });
  await expect(page.locator('.draft-selection')).toHaveCount(0);
});

test('while editing, a thread quote whose passage was edited away is flagged against the editor text', async ({ page }) => {
  await passageThread(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const quote = page.locator('.sidebar .message-selection').first();
  await expect(quote.locator('.passage-context .changed')).toHaveCount(0);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await expect(page.getByText('● Unsaved')).toBeVisible();
  await expect(quote.locator('.passage-context .changed')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await expect(quote.locator('.passage-context .changed')).toHaveCount(0);
});

test('a draft changed while Save & send was saving is kept, not overwritten', async ({ page }) => {
  const doc = await f.register('draft-race.md', '# Title\n\nBody with a marker inside.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Start'); await input.press('Enter'); await expect(input).toHaveValue('');
  await answer('Ok.');
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let isHeld = false;
  await page.route('**/source', async route => {
    if (route.request().method() === 'GET' || isHeld) return route.continue();
    isHeld = true; await held; await route.continue();
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' typed');
  await selectEditorText(page, 3, 'Body with a '.length, 'marker'.length);
  await expect(page.locator('.draft-selection')).toContainText('marker');
  await input.fill('About it');
  await input.press('Enter');
  await expect.poll(() => isHeld).toBe(true);
  await selectEditorText(page, 3, 0, 'Body'.length);
  await expect(page.locator('.draft-selection')).toContainText('Body');
  release();
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  await expect.poll(async () => (await state()).requests && Object.keys((await state()).requests).length).toBe(2);
  await expect(page.locator('.draft-selection')).toContainText('Body');
});

test('the editor text size setting scales the source pane, persists across reload and is covered by Reset', async ({ page }) => {
  const doc = await f.register('editor-size.md', '# Title\n\nBody text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const size = () => page.locator('.cm-content').evaluate(el => getComputedStyle(el).fontSize);
  const previewSize = () => page.locator('.edit-preview').evaluate(el => getComputedStyle(el).fontSize);
  expect(await size()).toBe('13px');
  const preview = await previewSize();
  await openSettings(page, 'Editor');
  const slider = page.getByRole('slider', { name: 'Editor text size', exact: true });
  await expect(slider).toHaveAttribute('min', '80'); await expect(slider).toHaveAttribute('max', '150'); await expect(slider).toHaveAttribute('step', '5');
  await slider.fill('150');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect.poll(size).toBe('19.5px');
  expect(await previewSize()).toBe(preview);
  expect(await page.evaluate(() => document.cookie)).toContain('sidecar-editor-text-size=150');
  await page.reload();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect.poll(size).toBe('19.5px');
  await openSettings(page, 'Editor');
  await expect(page.getByRole('slider', { name: 'Editor text size', exact: true })).toHaveValue('150');
  await page.getByRole('button', { name: 'Reset text sizes', exact: true }).click();
  await expect(page.getByRole('slider', { name: 'Editor text size', exact: true })).toHaveValue('100');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect.poll(size).toBe('13px');
});

test('the source pane colours Markdown tokens and the code inside fences', async ({ page }) => {
  const doc = await f.register('highlight.md', '# Heading\n\nSome *emphasis* and **strong** here.\n\n```ts\nconst answer: number = 42; // note\nfunction go(name: string) { return `hi ${name}`; }\n```\n\n```py\ndef go(): return "x"\n```\n\n```sh\necho "$HOME" # list\n```\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const style = (text: string) => page.locator('.cm-line', { hasText: text }).first().evaluate(line => [...line.querySelectorAll('span')].map(span => { const css = getComputedStyle(span); return { text: span.textContent, color: css.color, italic: css.fontStyle, weight: css.fontWeight }; }));
  const heading = await style('Heading');
  expect(heading.some(span => span.weight === '600' || span.weight === '700')).toBe(true);
  expect((await style('emphasis')).some(span => span.italic === 'italic')).toBe(true);
  for (const line of ['const answer', 'function go', 'def go', 'echo']) {
    const spans = await style(line);
    expect(new Set(spans.map(span => span.color)).size, line).toBeGreaterThan(1);
  }
  // Colours come from Sidecar's tokens, not the editor defaults.
  const keyword = (await style('const answer')).find(span => span.text === 'const')!;
  expect(keyword.color).toBe(await page.evaluate(() => { const probe = document.createElement('i'); probe.style.color = 'var(--code-keyword)'; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; }));
});

test('Format applies Prettier to the source as one undoable edit, never saves, and loads Prettier only on first use', async ({ page }) => {
  const source = '# Title\n\n*a*\n\n-   item\n-   other\n';
  const prettier = await import('prettier');
  const expected = await prettier.format(source, { parser: 'markdown' });
  expect(expected).not.toBe(source);
  const doc = await f.register('format-me.md', source);
  // Prettier's own error text marks the script that carries it.
  const marker = 'Couldn\'t resolve parser', carriers: string[] = [];
  page.on('response', async response => { if (response.request().resourceType() === 'script' && (await response.text()).includes(marker)) carriers.push(new URL(response.url()).pathname); });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('-   item');
  await page.waitForLoadState('networkidle');
  expect(carriers).toEqual([]);
  const main = await (await page.request.get(`${f.url}/app.js`)).text();
  expect(main).not.toContain(marker);
  const text = () => page.locator('.cm-line').evaluateAll(lines => lines.map(line => line.textContent).join('\n'));
  await formatViaMenu(page);
  await expect.poll(text).toBe(expected);
  expect(carriers).toHaveLength(1);
  expect(carriers[0]).toMatch(/^\/chunks\/.+\.js$/);
  await expect(page.getByText('● Unsaved')).toBeVisible();
  expect(await readFile(doc.path, 'utf8')).toBe(source);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(text).toBe(source);
  await expect(page.getByText('● Unsaved')).toHaveCount(0);
  expect(await readFile(doc.path, 'utf8')).toBe(source);
});

test('Format failures are shown and leave the text alone', async ({ page }) => {
  const doc = await f.register('format-fail.md', '# Title\n\n*a*\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.waitForLoadState('networkidle');
  // The chunks the page needs are loaded; only Prettier's is still to come.
  await page.route('**/chunks/*.js', route => route.fulfill({ status: 500, body: 'no' }));
  await formatViaMenu(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Could not format' })).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('*a*');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /^Format/ })).not.toHaveAttribute('aria-disabled', 'true');
});

const menuButton = (page: Page) => page.getByRole('button', { name: 'Menu', exact: true });

test('finishing Format does not pull focus out of the editor, and the menu shows its busy and CRLF states', async ({ page }) => {
  const doc = await f.register('format-focus.md', '# Title\n\n*a*\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.waitForLoadState('networkidle');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/chunks/*.js', async route => { await gate; await route.continue(); });
  const menu = page.getByRole('menu', { name: 'Menu' }), format = menu.getByRole('menuitem', { name: /^Format/ });
  await menuButton(page).click();
  await format.click();
  await expect(format).toHaveAttribute('aria-disabled', 'true');
  await expect(format).toContainText('Loading Prettier…');
  await page.keyboard.press('Escape');
  await page.locator('.cm-content').click();
  release();
  await expect(page.locator('.cm-content')).toContainText('_a_');
  await expect(page.locator('.cm-content')).toBeFocused();
  // After a format run from the open menu, focus continues in the text rather than on the Menu button.
  await page.keyboard.press('ControlOrMeta+z');
  await menuButton(page).click();
  await format.click();
  await expect(page.locator('.cm-content')).toContainText('_a_');
  await expect(page.locator('.cm-content')).toBeFocused();
  // A document that gains CRLF line endings on disk disables Format with the reason.
  await writeFile(doc.path, '# Title\r\n\r\n*a*\r\n');
  await menuButton(page).click();
  await expect(format).toHaveAttribute('aria-disabled', 'true');
  await expect(format).toContainText('Windows (CRLF) line endings');
});

test('Ctrl/Cmd+comma does not open Settings over another modal, and the menu closes when the window loses focus', async ({ page }) => {
  const doc = await f.register('menu-modal.md', '# Menu\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' x');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const unsaved = page.getByRole('dialog', { name: 'Unsaved changes' });
  await expect(unsaved).toBeVisible();
  await page.keyboard.press('Control+,');
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0);
  await unsaved.getByRole('button', { name: 'Cancel', exact: true }).click();
  await menuButton(page).click();
  await expect(page.getByRole('menu', { name: 'Menu' })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(page.getByRole('menu', { name: 'Menu' })).toHaveCount(0);
});

for (const closer of ['Escape', 'Close settings'] as const) {
  test(`Settings opened by the shortcut from the editor returns focus to the editor after ${closer}, once`, async ({ page }) => {
    const doc = await f.register(`menu-focus-${closer[0]}.md`, '# Focus\n\nBody.\n');
    await page.goto(`${f.url}/?document=${doc.id}`);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+,');
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(dialog).toBeVisible();
    if (closer === 'Escape') await page.keyboard.press('Escape'); else await dialog.getByRole('button', { name: closer, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await page.waitForTimeout(200); // the dialog's own close event arrives a task later and must not move focus again
    await expect(page.locator('.cm-content')).toBeFocused();
  });
}

test('on the library page the menu omits View all documents, and elsewhere it is a real link', async ({ page }) => {
  const doc = await f.register('menu-link.md', '# Link\n\nBody.\n');
  await page.goto(`${f.url}/?library=1`);
  await menuButton(page).click();
  await expect(page.getByRole('menuitem', { name: /^View all documents/ })).toHaveCount(0);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await menuButton(page).click();
  const link = page.getByRole('menuitem', { name: /^View all documents/ });
  await expect(link).toHaveAttribute('href', /library=1|\/$/);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('menuitem', { name: /^Settings/ })).toHaveAttribute('aria-keyshortcuts', 'Meta+, Control+,');
});

test('Settings ignores an invalid saved category, and on a phone reopening after closing a category page focuses the list', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  cleanup.unshift(() => context.close());
  await context.addCookies([{ name: 'sidecar-settings-category', value: 'bogus', url: f.url }]);
  const page = await context.newPage();
  const doc = await f.register('phone-settings.md', '# Phone\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page);
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  const cats = dialog.getByRole('navigation', { name: 'Settings categories' });
  await expect(cats.getByRole('button', { name: 'Reading', exact: true })).toHaveAttribute('aria-current', 'page');
  await cats.getByRole('button', { name: 'Editor', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Editor', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close settings' }).click();
  await expect(dialog).toBeHidden();
  await openSettings(page);
  await expect(cats.getByRole('button', { name: 'Editor', exact: true })).toBeFocused();
});

test('the app-bar menu opens and closes with mouse and keyboard, and offers Format only while editing', async ({ page }) => {
  const doc = await f.register('menu.md', '# Menu\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const menu = page.getByRole('menu', { name: 'Menu' });
  await expect(menuButton(page)).toHaveAttribute('aria-haspopup', 'menu');
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'false');
  await menuButton(page).click();
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.getByRole('menuitem')).toHaveText([/^View all documents/, /^Settings/]);
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^Settings/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^View all/ })).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', { name: /^Settings/ })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(menu.getByRole('menuitem', { name: /^View all/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(menuButton(page)).toBeFocused();
  await menuButton(page).press('ArrowDown');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu).toHaveCount(0);
  await expect(menuButton(page)).not.toBeFocused(); // Tab continues to the next control, as in the menu pattern
  await menuButton(page).click();
  await page.locator('.canvas').click({ position: { x: 5, y: 5 } });
  await expect(menu).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await menuButton(page).click();
  await expect(menu.getByRole('menuitem')).toHaveText([/^Format\s*Tidy Markdown with Prettier/, /^View all documents/, /^Settings/]);
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await menuButton(page).click();
  await expect(menu.getByRole('menuitem', { name: /^Format/ })).toHaveCount(0);
});

test('the menu opens the library and Settings, and Ctrl/Cmd+comma opens Settings', async ({ page, context }) => {
  const doc = await f.register('menu-go.md', '# Menu\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await menuButton(page).click();
  const [library] = await Promise.all([context.waitForEvent('page'), page.getByRole('menuitem', { name: 'View all documents', exact: true }).click()]);
  expect(new URL(library.url()).search).toBe('?library=1');
  await library.close();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await menuButton(page).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(menuButton(page)).toBeFocused();
  await page.keyboard.press('Control+,');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close settings' }).click();
  await expect(dialog).toBeHidden();
  await page.keyboard.press('Control+,');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(menuButton(page)).toBeFocused();
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true })));
  await expect(dialog).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(dialog).toBeHidden();
});

test('Ctrl/Cmd+comma right after closing Settings in the same task still reopens it', async ({ page }) => {
  const doc = await f.register('menu-race.md', '# Menu\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page);
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  // Close and reopen batch into one render, and the dialog's own close event arrives afterwards.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('dialog.settings-dialog [aria-label="Close settings"]')!.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }));
  });
  await page.waitForTimeout(200);
  await expect(dialog).toBeVisible();
});

test('Settings categories switch content, remember the last category, and use a list-detail flow on a phone', async ({ page }) => {
  const doc = await f.register('cats.md', '# Cats\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page);
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  const category = (name: string) => dialog.getByRole('navigation', { name: 'Settings categories' }).getByRole('button', { name, exact: true });
  await expect(category('Reading')).toHaveAttribute('aria-current', 'page');
  await expect(dialog.getByRole('slider', { name: 'Document text size' })).toBeVisible();
  await expect(dialog.getByRole('slider', { name: 'Editor text size' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Zoom in' })).toHaveCount(0);
  const box = (await dialog.boundingBox())!;
  expect(box.width).toBeCloseTo(760, 0);
  await category('Editor').click();
  await expect(category('Editor')).toHaveAttribute('aria-current', 'page');
  await expect(category('Reading')).not.toHaveAttribute('aria-current', 'page');
  await expect(dialog.getByRole('slider', { name: 'Editor text size' })).toBeVisible();
  await expect(dialog.getByRole('slider', { name: 'Align at' })).toBeVisible();
  await expect(dialog.getByRole('slider', { name: 'Document text size' })).toHaveCount(0);
  await category('Files').click();
  await expect(dialog.getByRole('radio', { name: 'One at a time' })).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: 'Show gitignored files and folders' })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Rich text' })).toBeVisible();
  await category('Access').click();
  await expect(dialog.getByRole('checkbox', { name: 'Allow access on local network' })).toBeVisible();
  await category('About').click();
  await expect(dialog.locator('.settings-version')).toHaveText((await state()).appVersion);
  await category('About').focus();
  await page.keyboard.press('ArrowUp');
  await expect(category('Access')).toBeFocused();
  await expect(category('Access')).toHaveAttribute('aria-current', 'page');
  await category('Files').click();
  await page.reload();
  await openSettings(page);
  await expect(category('Files')).toHaveAttribute('aria-current', 'page');
  await expect(dialog.getByRole('radio', { name: 'One at a time' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await openSettings(page);
  const full = (await dialog.boundingBox())!;
  expect([full.width, full.height]).toEqual([390, 844]);
  await expect(dialog.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'One at a time' })).toBeHidden();
  await category('Reading').click();
  await expect(dialog.getByRole('heading', { name: 'Reading', exact: true })).toBeVisible();
  await expect(dialog.getByRole('slider', { name: 'Document text size' })).toBeVisible();
  await expect(category('Reading')).toBeHidden();
  await dialog.getByRole('button', { name: 'Back to categories' }).click();
  await expect(dialog.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(dialog.getByRole('slider', { name: 'Document text size' })).toBeHidden();
  await expect(category('Reading')).toBeVisible();
});

test('the unsaved-changes dialog is centred on desktop and phone', async ({ page }) => {
  const doc = await f.register('centred.md', '# Title\n\nBody.\n');
  for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.goto(`${f.url}/?document=${doc.id}`);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await typeAtEndOfFirstLine(page, ' x');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'You have unsaved changes' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription('Save them to the file, or discard them and return to the document.');
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeFocused();
    const box = (await dialog.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - size.width / 2)).toBeLessThan(4);
    expect(Math.abs(box.y + box.height / 2 - size.height / 2)).toBeLessThan(4);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click();
  }
});

test('edit mode fills the canvas and the source pane reads darker than the preview', async ({ page }) => {
  const doc = await f.register('fill.md', '# Title\n\nBody.\n');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
  const edges = await page.evaluate(() => {
    const canvas = document.querySelector('.canvas.editing')!.getBoundingClientRect(), mode = document.querySelector('.markdown-edit-mode')!, panes = mode.getBoundingClientRect(), style = getComputedStyle(mode);
    return { left: panes.left - canvas.left, right: canvas.right - panes.right, top: panes.top - canvas.top, bottom: canvas.bottom - panes.bottom, border: style.borderTopWidth, radius: style.borderTopLeftRadius };
  });
  expect(edges).toEqual({ left: 0, right: 0, top: 0, bottom: 0, border: '0px', radius: '0px' });
  const colour = (selector: string) => page.locator(selector).first().evaluate(el => getComputedStyle(el).backgroundColor);
  const source = await colour('.source-editor .cm-editor'), preview = await colour('.edit-preview');
  expect(source).not.toBe(preview);
  expect(preview).toBe(await page.evaluate(() => { const probe = document.createElement('i'); probe.style.color = 'var(--background)'; document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; }));
  await page.locator('.cm-content').focus();
  // CodeMirror's positioned scroller paints over an outline on .cm-editor, so the ring is an overlay above it. Check the pixels at the pane's edge.
  const editor = page.locator('.source-editor');
  const box = (await editor.boundingBox())!, strip = { x: box.x, y: box.y + 40, width: 3, height: 60 };
  const focused = await page.screenshot({ clip: strip });
  await page.locator('.cm-content').blur();
  await expect(page.locator('.cm-focused')).toHaveCount(0);
  const blurred = await page.screenshot({ clip: strip });
  expect(focused.equals(blurred)).toBe(false);
  await page.locator('.cm-content').focus();
  const overlay = await editor.evaluate(el => { const ring = getComputedStyle(el, '::after'), scroller = getComputedStyle(el.querySelector('.cm-scroller')!), probe = document.createElement('i'); probe.style.color = 'color-mix(in oklch, var(--primary) 45%, transparent)'; document.body.append(probe); const primary = getComputedStyle(probe).color; probe.remove(); return { colour: ring.borderLeftColor, primary, width: ring.borderLeftWidth, z: Number(ring.zIndex), scrollerZ: Number(scroller.zIndex), pointer: ring.pointerEvents }; });
  expect(overlay).toMatchObject({ width: '1px', pointer: 'none' });
  expect(overlay.colour).toBe(overlay.primary);
  expect(overlay.z).toBeGreaterThan(overlay.scrollerZ);
});

test('the phone header keeps the agent status, Menu, Save and Done visible without overlap', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  cleanup.unshift(() => context.close());
  const page = await context.newPage();
  const doc = await f.register('phone-header.md', '# Phone\n\nBody.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await typeAtEndOfFirstLine(page, ' x');
  const status = page.locator('.topbar .agent-status');
  await expect(status).toBeVisible();
  await expect(status.locator('.agent-dot')).toBeVisible();
  await expect(page.getByRole('status', { name: 'Agent status' })).toBeVisible();
  await expect(status.locator('> span:last-child')).toBeHidden();
  const boxes = [];
  for (const control of [status, menuButton(page), page.getByRole('button', { name: 'Save', exact: true }), page.getByRole('button', { name: 'Done', exact: true })]) { await expect(control).toBeVisible(); boxes.push((await control.boundingBox())!); }
  for (let a = 0; a < boxes.length; a++) { expect(boxes[a].x + boxes[a].width).toBeLessThanOrEqual(390); for (let b = a + 1; b < boxes.length; b++) {
    const x = boxes[a], y = boxes[b];
    expect(x.x + x.width <= y.x + 0.5 || y.x + y.width <= x.x + 0.5 || x.y + x.height <= y.y || y.y + y.height <= x.y).toBe(true);
  } }
});

async function enableListFolds(page: Page, enabled = true) {
  await openSettings(page, 'Reading');
  await page.getByRole('checkbox', { name: 'Collapsible lists', exact: true }).setChecked(enabled);
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
}
const listSummary = (page: Page, name: string, root = '#document') => page.locator(`${root} details.document-list > summary`).filter({ has: page.getByText(name, { exact: true }) });

async function expectListFolded(page: Page, name: string, root = '#document') {
  const details = listSummary(page, name, root).locator('..');
  await expect(details).toHaveJSProperty('open', false);
  // WebKit retains boxes for nested disclosures even when their closed ancestor does not paint them.
  await expect.poll(() => details.evaluate(el => getComputedStyle(el, '::details-content').contentVisibility)).toBe('hidden');
}

test('Collapsible lists are opt-in, preserve peers and numbering, and remember folds through settings and mode changes', async ({ page }) => {
  const source = '## Lists\n\n3. Parent\n  - Child\n    - Deep\n  - [x] Task\n4. Peer\n\nOutside.\n';
  const doc = await f.register('list-setting.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document details.document-list')).toHaveCount(0);
  await openSettings(page, 'Reading');
  await expect(page.getByRole('checkbox', { name: 'Collapsible lists', exact: true })).not.toBeChecked();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await enableListFolds(page);
  const parent = page.locator('#document details.document-list').filter({ has: page.locator(':scope > summary', { hasText: 'Parent' }) });
  await expect(parent.locator(':scope > summary')).toContainText('3.');
  await listSummary(page, 'Child').click();
  await expect(page.locator('#document').getByText('Deep', { exact: true })).toBeHidden();
  await parent.locator(':scope > summary').click();
  await expectListFolded(page, 'Parent');
  await expect(page.locator('#document').getByText('Peer', { exact: true })).toBeVisible();
  await expect(page.locator('#document')).toContainText('4.');
  await expect(page.locator('#document').getByText('Outside.', { exact: true })).toBeVisible();
  await enableListFolds(page, false);
  await expect(page.locator('#document').getByText('Deep', { exact: true })).toBeVisible();
  await enableListFolds(page);
  await expectListFolded(page, 'Parent');
  await page.reload();
  await expectListFolded(page, 'Parent');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expectListFolded(page, 'Parent', '.edit-preview');
  await expect(page.locator('.cm-content')).toContainText('- Deep');
  await page.locator('.edit-preview details.document-list > summary').filter({ hasText: 'Parent' }).press('Enter');
  await expect(page.locator('.edit-preview').getByText('Child', { exact: true })).toBeVisible();
  await expect(page.locator('.edit-preview').getByText('Deep', { exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('#document').getByText('Child', { exact: true })).toBeVisible();
  await expect(page.locator('#document').getByText('Deep', { exact: true })).toBeHidden();
  expect(await readFile(doc.path, 'utf8')).toBe(source);
});

test('Collapsible lists keep duplicate parents independent and follow unchanged items after edits above', async ({ page }) => {
  const source = '## One\n\n- Same\n  - First\n- Same\n  - Second\n\nBreak.\n\n- Same\n  - Third\n\n## Two\n\n- Same\n  - Fourth\n';
  const doc = await f.register('list-identities.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  await listSummary(page, 'Same').nth(1).click();
  await expect(page.locator('#document').getByText('Second', { exact: true })).toBeHidden();
  for (const text of ['First', 'Third', 'Fourth']) await expect(page.locator('#document').getByText(text, { exact: true })).toBeVisible();
  await writeFile(doc.path, 'Introduction.\n\n' + source.replace('- First', '- Revised first'));
  await expect(page.locator('#document')).toContainText('Introduction.');
  await expect(page.locator('#document').getByText('Second', { exact: true })).toBeHidden();
  await writeFile(doc.path, source.replace('- Same\n  - Second', '- Renamed\n  - Second'));
  await expect(page.locator('#document').getByText('Second', { exact: true })).toBeVisible();
});

test('Collapsible lists reveal an annotation through heading and list ancestors before scrolling', async ({ page }) => {
  const doc = await f.register('list-navigation.md', '## Outer\n\n- Parent\n  - Child\n    - Deep **target** passage.\n\n## Elsewhere\n\n- Other\n  - Stay hidden\n');
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Find'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Deep **target** passage."}]}]]\nSee [it](#selection-1).');
  const mark = page.locator('#document mark.annotation-highlight').first();
  await expect(mark).toBeVisible();
  await listSummary(page, 'Child').click(); await listSummary(page, 'Parent').click(); await listSummary(page, 'Other').click();
  await page.locator('#document summary').filter({ has: page.getByRole('heading', { name: 'Outer', exact: true }) }).click();
  await expect(mark).toBeHidden();
  await page.getByRole('log').getByRole('link', { name: 'it', exact: true }).click();
  await expect(mark).toBeVisible(); await expect(mark).toBeInViewport();
  await expect(page.locator('#document').getByText('Stay hidden', { exact: true })).toBeHidden();
  await page.reload();
  await expect(page.locator('#document mark.annotation-highlight').first()).toBeVisible();
  await expect(page.locator('#document').getByText('Stay hidden', { exact: true })).toBeHidden();
});

test('Collapsible lists support keyboard and text selections without folding on a drag or a link click', async ({ page }) => {
  const doc = await f.register('list-select.md', '- Parent [go](#destination)\n  - Child\n\n## Destination\n\nEnd.\n');
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  const summary = page.locator('#document details.document-list > summary');
  await summary.press('Enter'); await expect(page.locator('#document').getByText('Child', { exact: true })).toBeHidden();
  await summary.press('Space'); await expect(page.locator('#document').getByText('Child', { exact: true })).toBeVisible();
  await summary.getByRole('link', { name: 'go', exact: true }).click();
  await expect(page.locator('#document').getByText('Child', { exact: true })).toBeVisible();
  await select(page, 'Parent', '');
  // A real drag dispatches mouseup and click together, before the pending-selection click guard resets.
  await summary.evaluate(el => {
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await expect(page.locator('#document').getByText('Child', { exact: true })).toBeVisible();
  await page.getByLabel('Message', { exact: true }).fill('Explain'); await page.getByLabel('Message', { exact: true }).press('Enter');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  expect((await lastRequest()).quote.exact).toBe('Parent');
  await answer('- Reply parent\n  - Reply child');
  await expect(page.getByRole('log').getByText('Reply child', { exact: true })).toBeVisible();
  await expect(page.locator('.sidebar details.document-list')).toHaveCount(0);
});

const listSyncDoc = () => syncDoc().replace('Short 8.', `- Parent\n  - Branch\n${Array.from({ length: 18 }, (_, i) => `    - Nested ${i + 1} ${'some wrapped list content '.repeat(8)}`).join('\n')}\n\nShort 8.`);
async function alignAfterList(page: Page, leader: 'source' | 'preview') {
  if (leader === 'source') {
    // Start a user scroll and wait for CodeMirror's viewport before seeking the distant, virtualized target.
    // A pending CodeMirror measurement can move the viewport again after the reset.
    await expect(async () => {
      await page.locator('.cm-scroller').dispatchEvent('wheel');
      await page.locator('.cm-scroller').evaluate(el => { el.scrollTop = 0; });
      await expect(page.locator('.cm-line').filter({ hasText: /^## Section 1$/ })).toBeInViewport({ timeout: 300 });
    }).toPass({ timeout: 5000 });
    await expect.poll(() => page.locator('.cm-scroller').evaluate(el => {
      if ([...el.querySelectorAll('.cm-line')].some(line => line.textContent === '## Section 9')) return true;
      el.scrollTop += el.clientHeight * 0.7;
      return false;
    }), { timeout: 10000, intervals: [100] }).toBe(true);
  }
  await placeHeading(page, leader, 'Section 9', 6);
  await expectAligned(page, leader, 12);
}
for (const leader of ['source', 'preview'] as const) {
  test(`List fold sync maps the passage after hidden children with ${leader} leading`, async ({ page }) => {
    test.setTimeout(30000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSplit(page, `list-sync-${leader}.md`, listSyncDoc()); await enableListFolds(page);
    await listSummary(page, 'Parent', '.edit-preview').click();
    await expectListFolded(page, 'Parent', '.edit-preview');
    await alignAfterList(page, leader);
    await page.setViewportSize({ width: 1100, height: 800 });
    await alignAfterList(page, leader);
    await openSettings(page, 'Reading');
    await page.getByRole('slider', { name: 'Document text size', exact: true }).fill('120');
    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await alignAfterList(page, leader);
    await listSummary(page, 'Parent', '.edit-preview').click();
    await expect(page.locator('.edit-preview').getByText(/^Nested 1 /)).toBeVisible();
    await alignAfterList(page, leader);
  });
}

test('List fold sync retains the fold through source typing and undo without modifying the file', async ({ page }) => {
  const source = '## Section 1\n\n- Parent\n  - Child\n\nAfter.\n';
  const doc = await f.register('list-edit.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await listSummary(page, 'Parent', '.edit-preview').click();
  const editor = page.locator('.cm-content');
  await editor.focus(); await page.keyboard.press('ControlOrMeta+Home'); await page.keyboard.insertText('Intro\n\n');
  await expect(page.locator('.edit-preview')).toContainText('Intro');
  await expect(page.locator('.edit-preview').getByText('Child', { exact: true })).toBeHidden();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.edit-preview')).not.toContainText('Intro');
  await expect(page.locator('.edit-preview').getByText('Child', { exact: true })).toBeHidden();
  await expect(editor).toContainText('- Child');
  expect(await readFile(doc.path, 'utf8')).toBe(source);
});

test('Collapsible lists work on a phone with a gutter target and survive Source / Preview switching', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const source = '## Section 1\n\n- Parent\n  - Child\n';
  const doc = await f.register('list-phone.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  const summary = listSummary(page, 'Parent');
  const gutter = await summary.evaluate(el => {
    const b = el.getBoundingClientRect(), pseudo = getComputedStyle(el, '::before');
    return { x: b.left + parseFloat(pseudo.left) + 16, y: b.top + b.height / 2, width: parseFloat(pseudo.width), height: parseFloat(pseudo.height) };
  });
  expect(gutter.width).toBeGreaterThanOrEqual(32); expect(gutter.height).toBeGreaterThanOrEqual(32);
  await page.mouse.click(gutter.x, gutter.y);
  await expect(page.locator('#document').getByText('Child', { exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const toggle = page.getByRole('group', { name: 'Editor pane' });
  await toggle.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('.edit-preview').getByText('Child', { exact: true })).toBeHidden();
  await listSummary(page, 'Parent', '.edit-preview').click();
  await toggle.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('- Child');
  await toggle.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('.edit-preview').getByText('Child', { exact: true })).toBeVisible();
});

test('Collapsible lists remain usable when browser fold storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function(key) { if (key.startsWith('sidecar-folds:')) throw new Error('Unavailable'); return get.call(this, key); };
    Storage.prototype.setItem = function(key, value) { if (key.startsWith('sidecar-folds:')) throw new Error('Unavailable'); return set.call(this, key, value); };
  });
  const doc = await f.register('list-no-storage.md', '- Parent\n  - Child\n');
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  await listSummary(page, 'Parent').click(); await expect(page.locator('#document').getByText('Child', { exact: true })).toBeHidden();
  await listSummary(page, 'Parent').press('Enter'); await expect(page.locator('#document').getByText('Child', { exact: true })).toBeVisible();
});

test('Collapsible lists preserve saved annotation paint when switching the setting in reader and preview', async ({ page }) => {
  const doc = await f.register('list-repaint.md', '- Parent\n  - Child **target** text.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByLabel('Message', { exact: true }); await input.fill('Find'); await input.press('Enter');
  await expect(input).toHaveValue('');
  await answer('[[sidecar-meta {"highlights":[{"exact":"Child **target** text."}]}]]\nSee [it](#selection-1).');
  for (const enabled of [true, false, true]) {
    await enableListFolds(page, enabled);
    await expect(page.locator('#document mark.annotation-highlight').first()).toBeVisible();
  }
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  for (const enabled of [false, true]) {
    await enableListFolds(page, enabled);
    await expect.poll(() => page.evaluate(() => {
      const ranges = CSS.highlights.get('sidecar-quote');
      return ranges ? [...ranges].map(range => [range.startContainer.isConnected, range.toString()]) : [];
    })).toEqual([[true, 'Child target text.']]);
  }
});

test('Collapsible lists use heading ancestry so a new repeated subheading cannot move a saved fold', async ({ page }) => {
  const section = (name: string) => `# ${name}\n\n## Steps\n\n- Deploy\n  - ${name} child\n\n`;
  const source = section('API') + section('Web');
  const doc = await f.register('list-heading-context.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  await listSummary(page, 'Deploy').nth(1).click();
  await expect(page.locator('#document').getByText('Web child', { exact: true })).toBeHidden();
  await writeFile(doc.path, section('Tools') + source);
  await expect(page.locator('#document').getByText('Tools child', { exact: true })).toBeVisible();
  await expect(page.locator('#document').getByText('API child', { exact: true })).toBeVisible();
  await expect(page.locator('#document').getByText('Web child', { exact: true })).toBeHidden();
});

test('Collapsible lists never hide parent continuation prose after a nested list', async ({ page }) => {
  const source = '- Parent\n  - Child\n\n  Parent continuation.\n- Peer\n  - Safe child\n';
  const doc = await f.register('list-dedented-continuation.md', source);
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  await expect(listSummary(page, 'Peer')).toBeVisible();
  const parent = listSummary(page, 'Parent');
  if (await parent.count()) {
    await parent.click();
    await expect(page.locator('#document').getByText('Child', { exact: true })).toBeHidden();
  }
  await expect(page.locator('#document').getByText('Parent continuation.', { exact: true })).toBeVisible();
  await listSummary(page, 'Peer').click();
  await expect(page.locator('#document').getByText('Safe child', { exact: true })).toBeHidden();
});

test('List fold sync keeps the reading passage when switching phone panes beyond a folded list', async ({ page }) => {
  test.setTimeout(30000);
  await page.setViewportSize({ width: 390, height: 844 });
  const doc = await f.register('list-phone-alignment.md', listSyncDoc());
  await page.goto(`${f.url}/?document=${doc.id}`); await enableListFolds(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const toggle = page.getByRole('group', { name: 'Editor pane' });
  await toggle.getByRole('button', { name: 'Preview', exact: true }).click();
  await listSummary(page, 'Parent', '.edit-preview').click();
  await expectListFolded(page, 'Parent', '.edit-preview');
  const heading = page.locator('.edit-preview').getByRole('heading', { name: 'Section 9', exact: true });
  await placeHeading(page, 'preview', 'Section 9', 6);
  await toggle.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(page.locator('.cm-line').filter({ hasText: /^## Section 9$/ })).toBeInViewport();
  await toggle.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(heading).toBeInViewport();
  await expectListFolded(page, 'Parent', '.edit-preview');
});

// Each pane's scroll position as a fraction of its range: [source, preview].
const scrollFractions = (page: Page) => page.evaluate(() => ['.cm-scroller', '.edit-preview'].map(selector => {
  const el = document.querySelector<HTMLElement>(selector)!;
  return el.scrollTop / (el.scrollHeight - el.clientHeight);
}));
async function placePanes(page: Page, source: number, preview: number) {
  await page.evaluate(fractions => ['.cm-scroller', '.edit-preview'].forEach((selector, i) => {
    const el = document.querySelector<HTMLElement>(selector)!;
    el.scrollTop = fractions[i] * (el.scrollHeight - el.clientHeight);
  }), [source, preview]);
  await page.waitForTimeout(QUIET_MS + 200);
}
async function wheelOver(page: Page, side: 'source' | 'preview', by: number) {
  await page.locator(side === 'source' ? '.cm-scroller' : '.edit-preview').hover();
  await page.mouse.wheel(0, by);
}

for (const [driver, other] of [['source', 'preview'], ['preview', 'source']] as const) {
  test(`Scroll sync toggle: panes scroll independently while off, and turning it on waits for a scroll in the ${driver}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSplit(page, `sync-toggle-${driver}.md`, syncDoc());
    const toggle = page.getByRole('button', { name: 'Sync scroll', exact: true });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    // The menu offers it only on narrow screens; here keyboard focus starts past the hidden item.
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('menuitemcheckbox')).toBeHidden();
    await expect(page.getByRole('menuitem', { name: /^Format/ })).toBeFocused();
    await page.keyboard.press('Escape');
    await scrollLeader(page, driver, 0.5);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    for (const [side, still] of [['source', 1], ['preview', 0]] as const) {
      await page.waitForTimeout(QUIET_MS + 50);
      const before = await scrollTops(page);
      await wheelOver(page, side, 600);
      await expect.poll(async () => (await scrollTops(page))[1 - still]).toBeGreaterThan(before[1 - still] + 100);
      await page.waitForTimeout(300);
      expect((await scrollTops(page))[still]).toBe(before[still]);
    }

    await placePanes(page, 0.2, 0.75);
    const apart = await scrollTops(page);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.waitForTimeout(300);
    expect(await scrollTops(page)).toEqual(apart);
    // Neither a viewport resize, a divider move, an edit, nor a scroll nobody asked for may realign the panes.
    const stillApart = async () => {
      await page.waitForTimeout(500);
      const [source, preview] = await scrollFractions(page);
      expect(preview - source).toBeGreaterThan(0.4);
    };
    await page.setViewportSize({ width: 1100, height: 800 });
    await stillApart();
    await page.getByRole('separator', { name: 'Resize editor and preview' }).press('ArrowLeft');
    await stillApart();
    const box = (await page.getByRole('separator', { name: 'Resize editor and preview' }).boundingBox())!;
    await page.mouse.move(box.x + 4, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 100, { steps: 5 });
    await page.mouse.up();
    await stillApart();
    await page.locator('.cm-line').filter({ hasText: /^Para / }).first().click();
    await page.keyboard.type('typed ');
    await stillApart();
    await page.evaluate(() => { for (const selector of ['.cm-scroller', '.edit-preview']) document.querySelector<HTMLElement>(selector)!.scrollTop += 30; });
    await stillApart();

    // The first scroll drives, and sync stays on from there.
    await wheelOver(page, driver, 200);
    await expect.poll(async () => { const [source, preview] = await scrollFractions(page); return Math.abs(preview - source); }).toBeLessThan(0.08);
    await page.waitForTimeout(QUIET_MS + 50);
    await scrollLeader(page, other, 0.5);
  });
}

test('Scroll sync toggle: keyboard scrolling resumes a waiting sync', async ({ page }) => {
  await openSplit(page, 'sync-toggle-keys.md', syncDoc());
  const toggle = page.getByRole('button', { name: 'Sync scroll', exact: true });
  await pressSidecarShortcut(page, 's');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await placePanes(page, 0.2, 0.75);
  const apart = await scrollTops(page);
  await pressSidecarShortcut(page, 's');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(await scrollTops(page)).toEqual(apart);
  await page.getByRole('article', { name: 'Preview' }).focus();
  await page.keyboard.press('PageDown');
  await expect.poll(async () => { const [source, preview] = await scrollFractions(page); return Math.abs(preview - source); }).toBeLessThan(0.08);
});

test('Vim mappings persist and Normal j moves by display row while dj stays linewise', async ({ page }) => {
  const wrapped = 'word '.repeat(60).trim();
  const doc = await f.register('vim-mappings.md', wrapped + '\nsecond\nthird\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await page.getByRole('textbox', { name: 'Vim mappings' }).fill('nnoremap j gj\nset unsupported');
  await expect(page.getByText('Line 2: expected a key mapping', { exact: false })).toBeVisible();
  await page.reload();
  await openSettings(page, 'Editor');
  const mappings = page.getByRole('textbox', { name: 'Vim mappings' });
  await expect(mappings).toHaveValue('nnoremap j gj\nset unsupported');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const content = page.locator('.cm-content');
  await content.locator('.cm-line').first().click();
  await page.keyboard.type('gg0ji');
  await page.keyboard.type('X');
  await page.keyboard.press('Escape');
  const lines = () => content.locator('.cm-line').allTextContents();
  await expect.poll(async () => (await lines())[0].indexOf('X')).toBeGreaterThan(0);
  await page.keyboard.type('gg0dj');
  await expect.poll(lines).toEqual(['third', '']);
  await page.keyboard.type('u');
  await openSettings(page, 'Editor');
  await mappings.fill('');
  await page.keyboard.press('Escape');
  await content.locator('.cm-line').first().click();
  await page.keyboard.type('gg0ji');
  await page.keyboard.type('Y');
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await lines())[1]).toBe('Ysecond');
});

test('editor focus chord switches to an open conversation and back', async ({ page }) => {
  const doc = await f.register('focus-chord.md', 'first\nsecond\n');
  await page.addInitScript(id => sessionStorage.setItem(`sidecar-thread:${id}`, 'list'), doc.id);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.locator('.cm-content');
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  const modifier = await page.evaluate(() => /Mac/.test(navigator.platform) ? 'Meta' : 'Control');
  const chord = async (key = 'e') => {
    await page.keyboard.press(`${modifier}+Backslash`);
    await page.keyboard.press(key);
  };
  await page.getByRole('button', { name: 'Done', exact: true }).focus();
  await chord();
  await expect(editor).toBeFocused();
  await expect(composer).toHaveCount(0);
  await expect(editor).toHaveText('firstsecond');
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(composer).toBeVisible();
  await editor.focus();
  await chord();
  await expect(composer).toBeFocused();
  await composer.fill('draft');
  await chord();
  await expect(editor).toBeFocused();
  await expect(composer).toHaveValue('draft');
  await chord('c');
  await expect(composer).toBeHidden();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByRole('menu', { name: 'Menu', exact: true })).toBeVisible();
  await chord();
  await expect(editor).toBeFocused();
  await expect(composer).toBeHidden();
  await openSettings(page, 'Editor');
  const mappings = page.getByRole('textbox', { name: 'Vim mappings' });
  await mappings.focus();
  await chord();
  await expect(mappings).toBeFocused();
  await expect(mappings).toHaveValue('e');
  await chord('c');
  await expect(mappings).toHaveValue('ec');
  await expect(composer).toBeHidden();
  await page.keyboard.press('Escape');
  await chord('c');
  await expect(composer).toHaveValue('draft');
});

test('editor focus chord enters edit mode from reading at the reading position', async ({ page }) => {
  const doc = await f.register('enter-edit.md', Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'));
  await page.goto(`${f.url}/?document=${doc.id}`);
  const editor = page.locator('.cm-content');
  await expect(page.locator('#document')).toContainText('Paragraph 120.');
  await openSettings(page);
  await pressSidecarShortcut(page, 'e');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await page.getByText('Paragraph 60.', { exact: true }).evaluate(node => node.scrollIntoView({ block: 'start' }));
  await pressSidecarShortcut(page, 'e');
  await expect(editor).toBeFocused();
  // The source opens at the reading position, so typing lands on screen there, not at the top of the file.
  await page.keyboard.type('HERE ');
  const typed = editor.locator('.cm-line', { hasText: 'HERE' });
  await expect(typed).toBeInViewport();
  await expect(typed).toHaveText(/Paragraph [3-6]\d\./);
});

test('Markdown reader comment chord uses the selection and Settings lists the shortcuts', async ({ page }) => {
  const doc = await f.register('reading-shortcut.md', '# Title\n\nSelected passage.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await expect(page.locator('#document')).toContainText('Selected passage.');
  const popup = page.getByRole('dialog', { name: 'Comment on selection' });
  const active = page.locator('#threads[data-active-thread]');
  const threadCount = async () => Object.keys((await state()).threads).length;
  const input = page.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Existing thread');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Existing thread');
  const before = await threadCount();
  await pressSidecarShortcut(page, 'c');
  await expect(page.locator('#conversation-sidebar')).toBeHidden();
  await pressSidecarShortcut(page, 'n');
  await expect.poll(threadCount).toBe(before + 1);
  await expect(active).toBeVisible();
  await expect(popup).toHaveCount(0);
  const first = await active.getAttribute('data-active-thread');
  // An untouched thread is kept: no second empty one.
  await pressSidecarShortcut(page, 'n');
  await expect(active).toHaveAttribute('data-active-thread', first!);
  expect(await threadCount()).toBe(before + 1);
  await input.fill('Unsent draft');
  await pressSidecarShortcut(page, 'n');
  await expect(active).not.toHaveAttribute('data-active-thread', first!);
  expect(await threadCount()).toBe(before + 2);
  await openSettings(page);
  await pressSidecarShortcut(page, 'n');
  await page.keyboard.press('Escape');
  expect(await threadCount()).toBe(before + 2);
  await select(page, 'Selected passage.');
  await pressSidecarShortcut(page, 'n');
  await expect(popup.getByTestId('selection-preview')).toHaveText('Selected passage.');
  await expect(popup.getByRole('textbox')).toBeFocused();
  expect(await threadCount()).toBe(before + 2);
  await page.keyboard.press('Escape');
  await openSettings(page);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByRole('button', { name: 'Shortcuts', exact: true }).click();
  for (const key of ['C', 'E', 'H', 'N', 'P', 'R', 'S']) await expect(settings.getByText(new RegExp('then ' + key + '$'))).toBeVisible();
});

test('comment chord captures a Vim visual selection directly from the editor', async ({ page }) => {
  const doc = await f.register('vim-comment.md', 'First line.\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('.cm-content').click();
  await page.keyboard.type('gg0vllll');
  await pressSidecarShortcut(page, 'n');
  await expect(page.getByRole('dialog', { name: 'Comment on selection' }).getByTestId('selection-preview')).toHaveText('First');
});

test('editor focus chord keeps the viewport and only relocates an offscreen caret', async ({ page }) => {
  const source = Array.from({ length: 100 }, (_, index) => `Row ${String(index).padStart(3, '0')} — some text`).join('\n\n');
  await page.addInitScript(() => { document.cookie = 'sidecar-vim-mode=true; path=/'; });
  await openSplit(page, 'focus-visible-caret.md', '# Section 1\n\n' + source);
  const chord = (key: 's' | 'e') => page.evaluate(key => {
    const target = document.activeElement!;
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    target.dispatchEvent(new KeyboardEvent('keydown', { code: 'Backslash', key: '\\', metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }, key);
  await chord('s');
  await page.getByRole('button', { name: 'Hide conversations' }).click();
  const editor = page.locator('.cm-content'), scroller = page.locator('.cm-scroller');
  const done = page.getByRole('button', { name: 'Done', exact: true });
  const scrollTop = () => scroller.evaluate(el => el.scrollTop);
  const caret = () => editor.evaluate(el => {
    const { view } = (el as HTMLElement & {
      cmTile: { root: { view: import('@codemirror/view').EditorView } };
    }).cmTile.root;
    const { head } = view.state.selection.main;
    const box = view.coordsAtPos(head);
    const bounds = view.scrollDOM.getBoundingClientRect();
    return { head, visible: !!box && box.bottom > bounds.top && box.top < bounds.bottom };
  });
  await editor.focus();
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  await page.keyboard.type('gg0l');
  const first = await caret();
  expect(first.visible).toBe(true);
  await done.focus();
  await chord('e');
  await expect(editor).toBeFocused();
  expect(await caret()).toEqual(first);

  for (const scroll of [0.7, 0.2]) {
    await done.focus();
    await scroller.evaluate(async (el, fraction) => {
      el.scrollTop = el.scrollHeight * fraction;
      // CodeMirror remeasures newly visible rows after the scroll event.
      for (let i = 0; i < 3; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }, scroll);
    const before = await scrollTop();
    await chord('e');
    await expect(editor).toBeFocused();
    await expect.poll(async () => (await caret()).visible).toBe(true);
    expect(await scrollTop()).toBe(before);
    expect((await caret()).head).not.toBe(first.head);
  }
});

test('a wrapped sublist chevron aligns with the parent’s first line', async ({ page }) => {
  const parent = 'Review the admission checks before changing how the queue handles callers. This parent item wraps across several lines so the fold control stays beside the opening line.';
  const doc = await f.register('chevron-alignment.md', `## Collapsible list\n\n- ${parent}\n  - Confirm the route.\n  - Verify the saved session.\n`);
  await page.setViewportSize({ width: 1000, height: 560 });
  await page.goto(`${f.url}/?document=${doc.id}`);
  await enableListFolds(page);
  const summary = listSummary(page, parent);
  await summary.hover();
  const measurements = await summary.evaluate(el => {
    const text = el.querySelector('.leading-relaxed')!;
    const lineHeight = parseFloat(getComputedStyle(text).lineHeight);
    const firstLineCenter = text.getBoundingClientRect().top - el.getBoundingClientRect().top + lineHeight / 2;
    return { lines: text.getBoundingClientRect().height / lineHeight, firstLineCenter, chevron: parseFloat(getComputedStyle(el, '::after').top), target: parseFloat(getComputedStyle(el, '::before').top) };
  });
  expect(measurements.lines).toBeGreaterThan(1);
  expect(Math.abs(measurements.chevron - measurements.firstLineCenter)).toBeLessThan(1);
  expect(measurements.target).toBe(measurements.chevron);
});

test('resolve thread chord returns to the list and preserves source editor focus', async ({ page }) => {
  const doc = await f.register('resolve-shortcut.md', '# Notes\n\nSource text.');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const input = page.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Review this');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('Review this');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.focus();
  await pressSidecarShortcut(page, 'r');
  await expect(page.getByRole('searchbox', { name: 'Search threads' })).toBeVisible();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('# NotesSource text.');
  await page.getByLabel('Thread status').click();
  await page.getByRole('menuitemradio', { name: 'Resolved', exact: true }).click();
  await page.locator('[data-thread-id]').click();
  await expect(page.getByRole('button', { name: 'Reopen thread' })).toBeVisible();
  await editor.focus();
  await pressSidecarShortcut(page, 'r');
  await expect(page.getByRole('button', { name: 'Reopen thread' })).toBeVisible();
  await expect(editor).toBeFocused();
});

test('highlighting raw HTML blocks preserves their layout and inline spacing', async ({ page }) => {
  const doc = await f.register('highlight-whitespace.md',
    '<details open>\n<summary>Title</summary>\n<p><strong>One</strong> <em>two</em></p>\n<ol>\n<li>First</li>\n<li>Last</li>\n</ol>\n</details>\n');
  await page.goto(`${f.url}/?document=${doc.id}`);
  const details = page.locator('#document details');
  await expect(details.locator('li')).toHaveCount(2);
  const height = () => details.evaluate(el => el.getBoundingClientRect().height);
  const before = await height();
  await details.evaluate(el => {
    const range = document.createRange();
    range.setStart(el.querySelector('summary')!.firstChild!, 0);
    const last = el.querySelector('li:last-child')!.firstChild!;
    range.setEnd(last, last.textContent!.length);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await expect(details.locator('summary mark')).toHaveText('Title');
  await expect(details.locator('li:last-child mark')).toHaveText('Last');
  expect(await details.locator('mark').allTextContents()).toContain(' ');
  expect(await details.locator('mark').allTextContents()).not.toContain('\n');
  expect(await height()).toBe(before);
});

test('Vim gj and gk keep the column of a mouse click, after a resize too', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const wrapped = (tag: string) => Array.from({ length: 80 }, (_, i) => `${tag}${i}`).join(' ');
  const doc = await f.register('vim-display-rows.md', `${wrapped('a')}\n${wrapped('b')}\n`);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await page.getByRole('textbox', { name: 'Vim mappings' }).fill('nnoremap j gj\nnnoremap k gk');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const content = page.locator('.cm-content'), cursor = page.locator('.cm-fat-cursor').first();
  await content.locator('.cm-line').first().click();
  // j sets a screen column for the display-row moves that follow it.
  await page.keyboard.type('gg060lj');
  const sideways = async (x: number, y: number) => {
    await page.mouse.click(x, y);
    const clicked = (await cursor.boundingBox())!;
    await page.keyboard.type('j');
    await expect.poll(async () => (await cursor.boundingBox())!.y).toBeGreaterThan(clicked.y + clicked.height / 2);
    expect(Math.abs((await cursor.boundingBox())!.x - clicked.x)).toBeLessThan(clicked.width);
    await page.keyboard.type('k');
    await expect.poll(async () => (await cursor.boundingBox())!.y).toBeCloseTo(clicked.y, 0);
    expect(Math.abs((await cursor.boundingBox())!.x - clicked.x)).toBeLessThan(clicked.width);
  };
  const second = (await content.locator('.cm-line').nth(1).boundingBox())!;
  await sideways(second.x + 3, second.y + 5);
  const divider = (await page.getByRole('separator', { name: 'Resize editor and preview' }).boundingBox())!;
  await page.mouse.move(divider.x + 4, divider.y + 100);
  await page.mouse.down();
  await page.mouse.move(divider.x - 250, divider.y + 100, { steps: 5 });
  await page.mouse.up();
  const first = (await content.locator('.cm-line').first().boundingBox())!;
  await sideways(first.x + first.width / 2, first.y + 30);
});

test('Vim gj and gk step one display row when the column is past a row end, after a resize too', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  // Rows that fill the width, then ragged rows that end short of the right edge.
  const words = ['a', 'regression', 'to', 'movement', 'x', 'markdown', 'the', 'sidecar'];
  const ragged = Array.from({ length: 240 }, (_, i) => words[(i * 5) % words.length]).join(' ');
  const doc = await f.register('vim-row-ends.md', `${'x'.repeat(200)}\n${ragged}\n`);
  await page.goto(`${f.url}/?document=${doc.id}`);
  await openSettings(page, 'Editor');
  await page.getByRole('checkbox', { name: 'Vim mode' }).check();
  await page.getByRole('textbox', { name: 'Vim mappings' }).fill('nnoremap j gj\nnnoremap k gk');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const line = page.locator('.cm-line').first(), cursor = page.locator('.cm-fat-cursor').first();
  const rows = async () => {
    const box = (await line.boundingBox())!;
    await page.mouse.click(box.x + 5, box.y + 5);
    // The end of the first row: a column shorter rows cannot reach.
    await page.keyboard.type('gg0g$');
    const height = (await cursor.boundingBox())!.height;
    for (const key of [...'jjjjjjjj', ...'kkkkkkkk']) {
      const before = (await cursor.boundingBox())!.y;
      await page.keyboard.type(key);
      await expect.poll(async () => ((await cursor.boundingBox())!.y - before) / height, { message: key }).toBeCloseTo(key === 'j' ? 1 : -1, 0);
    }
  };
  await rows();
  const divider = (await page.getByRole('separator', { name: 'Resize editor and preview' }).boundingBox())!;
  await page.mouse.move(divider.x + 4, divider.y + 100);
  await page.mouse.down();
  await page.mouse.move(divider.x - 200, divider.y + 100, { steps: 5 });
  await page.mouse.up();
  await rows();
});
