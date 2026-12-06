// j01-limit-actions (T9.65): the heavier actions on a note near the structure limit (A§5.1) complete. On a note of
// 9,900 one-line paragraphs, a suggestion typed into line 5,000 previews and is accepted and both people see it; a
// named version saves and the note restores to it; and an agent's one-line push lands.
//
// The notes are created through POST /api/docs as declared setup.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Locator } from '@playwright/test';
import type { Actor } from '../lib/actors.ts';
import { childBudgetEnv } from '../lib/budget.ts';
import {
  APP_STATE_ATTR, BODY_BINDING_ATTR, EDIT_MODE_ATTR, HISTORY_BUTTON_ATTR, HISTORY_VIEW_ATTR, SUGGESTION_CARD_ATTR, SUGGESTION_STATUS_ATTR, VERSION_ROW_ATTR,
} from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { numberedLines } from '../lib/large-notes.ts';
import { exported, importNote } from '../lib/paste.ts';
import { button, caret, closePanel, openPanel, settled } from '../lib/suggest.ts';
import { expect, test, ui } from '../lib/test.ts';

const LINES = 9_900;
const OPEN_MS = 180_000;
const STEP_MS = 60_000;
const CLI = fileURLToPath(new URL('../../packages/cli/dist/moss-multi.mjs', import.meta.url));

// Playwright's trace snapshots the whole DOM on every action: thousands of paragraphs per step.
test.use({ trace: 'off' });

/** Opens `docId` and waits for `mode` to go live, with room for a note of thousands of lines. */
async function openIn(actor: Actor, docId: string, mode: 'suggest' | 'edit'): Promise<void> {
  await actor.goto(`/d/${docId}`);
  await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: OPEN_MS });
  await expect(ui.pane(actor, docId)).toHaveAttribute(EDIT_MODE_ATTR, mode, { timeout: OPEN_MS });
  await expect(ui.body(actor, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: OPEN_MS });
}

const line = (actor: Actor, docId: string, text: string): Locator =>
  ui.body(actor, docId).locator('p').filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) });

test('j01-limit-actions: a suggestion on a note near the line limit previews and is accepted, and both people see it @p:mean-2 @p:tech-8', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  const docId = await importNote(ada, stack, 'Near the limit', numberedLines(LINES));
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'suggester');
  const ben = await actors.session(benPrincipal);
  await openIn(ben, docId, 'suggest');
  await openIn(ada, docId, 'edit');
  await actors.requireDistinct(2);
  // Closing the author's own record rebuilds his fork on a fresh socket.
  ben.expectReconnects(1, docId);

  await line(ben, docId, 'Line 5000 of the note.').scrollIntoViewIfNeeded();
  await caret(ben, docId, 'Line 5000 of', 9);
  await ben.page.keyboard.type(' new');
  await settled(ben, docId, 'the suggestion');
  await expect(button(ada), 'the count reaches the owner').toHaveAttribute('aria-label', /1 open/, { timeout: STEP_MS });
  const card = (await openPanel(ada)).locator(`[${SUGGESTION_CARD_ATTR}][${SUGGESTION_STATUS_ATTR}="open"]`);
  await expect(card, 'the card previews the suggestion').toContainText('new', { timeout: STEP_MS });
  await card.getByRole('button', { name: 'Accept' }).click();
  await expect((await openPanel(ada)).locator(`[${SUGGESTION_CARD_ATTR}][${SUGGESTION_STATUS_ATTR}="accepted"]`), 'the accept lands').toHaveCount(1, { timeout: STEP_MS });
  await closePanel(ada);
  for (const actor of [ada, ben]) await expect(line(actor, docId, 'Line 5000 new of the note.'), `${actor.label} sees the word in line 5,000`).toHaveCount(1, { timeout: STEP_MS });
  await expect.poll(async () => (await exported(ada, docId)).includes('Line 5000 new of the note.'), { message: 'and the export has it', timeout: STEP_MS }).toBe(true);
});

const historyView = (actor: Actor, id: string): Locator => ui.pane(actor, id).locator(`[${HISTORY_VIEW_ATTR}]`);

async function openHistory(actor: Actor, id: string): Promise<Locator> {
  await (await ui.openNoteMenu(actor, id)).locator(`[${HISTORY_BUTTON_ATTR}]`).click();
  const view = historyView(actor, id);
  await expect(view, 'History opens in the editor pane').toBeVisible();
  await expect(view, 'the versions load').not.toHaveAttribute(HISTORY_VIEW_ATTR, 'loading', { timeout: STEP_MS });
  return view;
}

test('j01-limit-actions: a named version of a note near the line limit saves, and the note restores to it @p:mean-3 @p:tech-8', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  const id = await importNote(ada, stack, 'Near the limit', numberedLines(LINES));
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, id, benPrincipal, 'editor');
  const ben = await actors.session(benPrincipal);
  await openIn(ada, id, 'edit');
  await openIn(ben, id, 'edit');
  await actors.requireDistinct(2);

  const view = await openHistory(ada, id);
  const field = view.getByRole('textbox', { name: 'Version name', exact: true });
  if (!(await field.isVisible())) await view.getByRole('button', { name: 'Save named version', exact: true }).click();
  await field.fill('At the limit');
  await view.getByRole('button', { name: 'Save version', exact: true }).click();
  await expect(view.locator(`[${VERSION_ROW_ATTR}]`).filter({ hasText: 'At the limit' }), 'the named version saves').toHaveCount(1, { timeout: STEP_MS });
  await view.getByRole('button', { name: 'Back to note', exact: true }).click();
  await expect(historyView(ada, id)).toHaveCount(0);

  // An x typed at the end of line 10, which the restore takes back out.
  await caret(ada, id, 'Line 10 of the note.', 'Line 10 of the note.'.length);
  await ada.page.keyboard.type('x');
  await ui.waitAcked(ada, id, STEP_MS);
  await expect(line(ben, id, 'Line 10 of the note.x'), 'Ben sees the x').toHaveCount(1, { timeout: STEP_MS });

  const again = await openHistory(ada, id);
  await again.locator(`[${VERSION_ROW_ATTR}]`).filter({ hasText: 'At the limit' }).click();
  await again.getByRole('button', { name: 'Restore', exact: true }).click();
  const dialog = ada.page.locator('[data-remote-web-surface-blocking-dialog]');
  await expect(dialog, 'Restore asks first').toBeVisible();
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(historyView(ada, id), 'the restored note is shown').toHaveCount(0, { timeout: STEP_MS });
  for (const actor of [ada, ben]) {
    await expect(line(actor, id, 'Line 10 of the note.'), `${actor.label}: line 10 is as saved`).toHaveCount(1, { timeout: STEP_MS });
    await expect(line(actor, id, 'Line 10 of the note.x')).toHaveCount(0);
  }
  await expect.poll(async () => {
    const response = await ada.context.request.get(`/api/docs/${id}/versions`);
    const { versions } = (await response.json()) as { versions: { kind: string; name: string | null }[] };
    return ['named', 'restore-point', 'auto'].every((kind) => versions.some((version) => version.kind === kind)) && versions.some((version) => version.name === 'At the limit');
  }, { message: 'History lists the named version, a restore point and an automatic version', timeout: STEP_MS }).toBe(true);
});

interface Run { code: number; stdout: string; stderr: string }

function moss(args: string[], env: Record<string, string>, cwd: string): Promise<Run> {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing: build it with pnpm --filter @moss-multi/cli build`);
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd, env: { PATH: process.env.PATH ?? '', HOME: cwd, ...childBudgetEnv(), ...env }, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }));
  });
}

test('j01-limit-actions: an agent\'s one-line push to a note near the line limit lands @p:agt-1 @p:tech-8', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  actors.solo('one person and her own agent key push into her own note');
  const ada = await actors.session(await actors.principal('ada'));
  const docId = await importNote(ada, stack, 'Near the limit', numberedLines(LINES));
  const minted = await ada.context.request.post('/api/agents', { headers: { origin: stack.baseUrl }, data: { name: 'Scribe' } });
  expect(minted.status(), 'declared setup: an agent key').toBe(201);
  const { key } = (await minted.json()) as { key: string };
  const dir = mkdtempSync(join(tmpdir(), 'mm-j01la-'));
  const env = { MOSS_MULTI_SERVER: stack.baseUrl, MOSS_MULTI_API_KEY: key, MOSS_MULTI_CONFIG_DIR: join(dir, 'config') };
  try {
    expect((await moss(['pull', docId, 'near.md'], env, dir)).code, 'the pull').toBe(0);
    const pulled = readFileSync(join(dir, 'near.md'), 'utf8');
    expect(pulled, 'the pull holds line 5,000').toContain('Line 5000 of the note.');
    writeFileSync(join(dir, 'near.md'), pulled.replace('Line 5000 of the note.', 'Line 5000 of the pushed note.'));
    const pushed = await moss(['push', 'near.md'], env, dir);
    expect(pushed.code, `the push lands (${pushed.stderr.slice(0, 300)})`).toBe(0);
    const response = await fetch(`${stack.baseUrl}/api/docs/${docId}/content`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(60_000) });
    expect(response.status).toBe(200);
    expect(await response.text(), 'the served export equals the file').toBe(readFileSync(join(dir, 'near.md'), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
