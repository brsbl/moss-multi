// Shell parity (A§20, S-test §5): each target is captured from the Ladle oracle (twice, which must agree) and
// from the built Worker, in the same Chromium at 1440x1000 and 2x, and compared. Outputs land in
// test-results/parity/<target>-<theme>/: oracle.png, candidate.png, diff.png, triptych.png, metrics.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { AFFORDANCES } from '../../apps/web/src/host/affordances.ts';
import {
  APP_STATE_ATTR, DOC_STATE_ATTR, EDITOR_PANE_ATTR, HISTORY_BUTTON_ATTR, HISTORY_VIEW_ATTR, VERSION_CONTENT_ATTR,
} from '../lib/contract.ts';
import { InfraBlocked } from '../lib/infra.ts';
import { mintPrincipal, signIn } from '../lib/principals.ts';
import { Stack } from '../lib/stack.ts';
import { compare, type Rect } from './compare.ts';
import { serveStatic, type StaticServer } from './serve-static.ts';
import { CROP, FONT_FACES, STORY_NOW, TARGETS, THEMES, type Target, type Theme } from './targets.ts';

const OUT = join(import.meta.dirname, '../test-results/parity');
const FIXTURES = join(import.meta.dirname, '../fixtures');
const VIEWPORT = { width: 1440, height: 1000 };

interface NoteListing { id: string; title: string; createdAt: number; updatedAt: number }

let oracle: StaticServer;
let stack: Stack;
let stories: Set<string>;
let principals = 0;
let fixtureCookies: Awaited<ReturnType<typeof signIn>> | null = null;

test.beforeAll(async () => {
  const dir = process.env.ORACLE_DIR;
  if (!dir) throw new InfraBlocked('ORACLE_DIR is unset; build it with e2e/parity/oracle/build.mjs');
  oracle = await serveStatic(dir);
  stories = new Set(Object.keys((JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { stories: object }).stories));
  stack = Stack.fromState();
  await stack.assertProvenance();
});

test.afterAll(async () => {
  await oracle?.close();
});

// Room for a sign-up or sign-in that waits out better-auth's minute window (`paced`).
test.describe.configure({ timeout: 300_000 });

/** The stack allows 10 sign-ups and 10 sign-ins a minute; one refused with 429 waits the window out and retries. */
async function paced<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= 2 || !/: 429 /.test(String(error))) throw error;
      await new Promise((done) => setTimeout(done, 61_000));
    }
  }
}

async function newPage(browser: Browser, theme: Theme): Promise<Page> {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(STORY_NOW));
  return page;
}

/** The audit both sides pass before capture; a failing oracle audit is BLOCKED, not a product verdict. */
async function audit(page: Page, theme: Theme, side: string, cropAt = CROP): Promise<void> {
  const crop = page.locator(cropAt);
  await crop.waitFor({ state: 'visible', timeout: 30_000 });
  const report = await page.evaluate(async (faces) => {
    const missing: string[] = [];
    for (const face of faces) if ((await document.fonts.load(face, 'Aa')).length === 0) missing.push(face);
    await document.fonts.ready;
    return { missing, theme: document.documentElement.dataset.theme ?? null };
  }, FONT_FACES);
  const box = await crop.boundingBox();
  const problems = [
    ...report.missing.map((face) => `font ${face} did not load`),
    ...(report.theme === theme ? [] : [`html[data-theme] is ${report.theme}, expected ${theme}`]),
    ...(cropAt !== CROP || (box && box.width >= 1400) ? [] : [`${CROP} is ${box?.width ?? 0}px wide, expected at least 1400`]),
  ];
  if (problems.length > 0) {
    const message = `${side} audit: ${problems.join('; ')}`;
    if (side === 'oracle') throw new InfraBlocked(message);
    throw new Error(message);
  }
}

/**
 * Settings over an opaque backdrop at whole CSS pixels on both sides, so its translucent border and rounded corners
 * blend with the same colour and its text rasterises alike wherever the note pane centres it.
 */
async function settleDialog(page: Page, crop: string): Promise<void> {
  await page.locator(crop).evaluate(async (dialog) => {
    const finite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
    for (const overlay of document.querySelectorAll<HTMLElement>('[data-moss-modal-overlay]')) {
      overlay.style.setProperty('background', 'rgb(128, 128, 128)', 'important');
      overlay.style.setProperty('backdrop-filter', 'none', 'important');
    }
    const box = dialog.getBoundingClientRect();
    for (const property of ['translate', 'transform']) dialog.style.setProperty(property, 'none', 'important');
    dialog.style.setProperty('left', `${Math.round(box.left)}px`, 'important');
    dialog.style.setProperty('top', `${Math.round(box.top)}px`, 'important');
  });
}

async function capture(page: Page, target: Target): Promise<Buffer> {
  const crop = target.crop ?? CROP;
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  // An overlay or dialog target keeps it open (Escape would close it); a comment thread also keeps its focus where moss
  // puts it (the reply composer autofocuses).
  if (!target.crop) await page.keyboard.press('Escape');
  if (!target.crop || bare(target)) {
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      window.getSelection()?.removeAllRanges();
    });
  }
  if (target.focusEditor) {
    const body = page.locator(`${CROP} [data-lexical-editor="true"][contenteditable="true"]`);
    await body.focus();
    await expect(body).toBeFocused();
  }
  if (target.prepare === 'open-settings') await settleDialog(page, crop);
  await page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return page.locator(crop).screenshot({ animations: 'disabled', caret: 'hide', scale: 'device' });
}

async function maskRects(page: Page, crop: string, selectors: string[]): Promise<Rect[]> {
  const origin = await page.locator(crop).boundingBox();
  if (!origin || selectors.length === 0) return [];
  const rects = await page.evaluate((list) => list.flatMap((s) => [...document.querySelectorAll(s)].map((el) => el.getBoundingClientRect().toJSON())), selectors);
  return rects.map((r: DOMRect) => ({ x: Math.floor((r.x - origin.x) * 2), y: Math.floor((r.y - origin.y) * 2), width: Math.ceil(r.width * 2), height: Math.ceil(r.height * 2) }));
}

/**
 * The web withholds the hide registry's affordances (A§9; deviations 3, 4 and 7), so the oracle shows pristine moss
 * with the same ones out of layout: each probe that j00-shell finds absent in the product is hidden here. A Settings
 * probe names a section's label, and the product drops the whole section, so its section goes.
 */
async function withholdAffordances(page: Page): Promise<string[]> {
  const probes = AFFORDANCES.flatMap((entry) =>
    (entry.probes as readonly { surface: string; selector: string; text?: string; inPlace?: boolean }[])
      .map((probe) => ({ id: entry.id, section: probe.surface === 'settings', selector: probe.selector, text: probe.text ?? null, inPlace: probe.inPlace ?? false })),
  );
  return page.evaluate((list) => {
    const withheld: string[] = [];
    for (const { id, section, selector, text, inPlace } of list) {
      for (const found of document.querySelectorAll<HTMLElement>(selector)) {
        if (text !== null && (found.textContent ?? '').trim() !== text) continue;
        const el = section ? found.closest<HTMLElement>('.space-y-2') ?? found : found;
        // The product leaves a same-size placeholder for some withheld controls; those keep their box here too.
        if (inPlace) {
          el.style.setProperty('visibility', 'hidden', 'important');
          withheld.push(id);
          continue;
        }
        el.hidden = true;
        el.style.setProperty('display', 'none', 'important');
        withheld.push(id);
      }
    }
    return withheld;
  }, probes);
}

const SPACER = 'data-parity-web-section';

/** Holds the candidate's web sections' place in the oracle: a spacer as tall as each, appended to `container`. */
async function addSpacers(page: Page, container: string, heights: number[]): Promise<void> {
  await page.locator(container).evaluate((parent, { heights, attr }) => {
    for (const height of heights) {
      const spacer = document.createElement('div');
      spacer.setAttribute(attr, '');
      spacer.style.setProperty('height', `${height}px`);
      parent.append(spacer);
    }
  }, { heights, attr: SPACER });
}

interface OracleCapture { png: Buffer; listing: NoteListing[]; openTitle: string | null; withheld: string[]; spacers: Rect[] }

/** The open note's sidebar row → Trash, then the footer's Trash view, which opens that note read-only. */
async function trashOpenNote(page: Page): Promise<void> {
  const crop = page.locator(CROP);
  const active = crop.locator('button[data-note-active]');
  const title = (await active.textContent()) ?? '';
  await active.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Trash', exact: true }).click();
  // moss records the Trash view's selection only once the trash resolves, then selects the next note; the web's trash
  // waits for acks and the server first, so the Trash button waits for that switch.
  await expect(crop.locator('button[data-note-active]')).not.toHaveText(title, { timeout: 15_000 });
  await crop.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(crop.getByRole('button', { name: 'Back to notes', exact: true })).toBeVisible();
  await expect(crop.locator('[data-lexical-editor="true"][contenteditable="false"]')).toBeVisible({ timeout: 30_000 });
}

/** The sidebar's Settings, once its web sections have rendered and Agents has loaded. */
async function openSettings(page: Page, target: Target): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  if (!target.webSections) return;
  // The web's footer Settings opens its app menu first (T9.30).
  await page.getByRole('menu').getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await expect(page.locator(target.webSections.selector), 'Vaults, Account, Agents and Experiments render').toHaveCount(target.webSections.count, { timeout: 15_000 });
  await expect(page.getByText('No agents yet.', { exact: true })).toBeVisible({ timeout: 15_000 });
}

const gutterIcon = (page: Page) => page.locator(`${CROP} [data-comment-gutter-id]`).first();
const commentPopover = (page: Page) => page.locator('.moss-comment-popover');

/** The note's one comment has painted with its gutter icon. */
async function showCommentGutter(page: Page): Promise<void> {
  await expect(gutterIcon(page), 'the comment shows its gutter icon').toBeVisible({ timeout: 30_000 });
}

/** The thread its gutter icon opens. */
async function openCommentThread(page: Page): Promise<void> {
  await showCommentGutter(page);
  await gutterIcon(page).click();
  await expect(commentPopover(page), 'the gutter opens the thread').toBeVisible();
}

/**
 * The thread opened from the Comments list. `detach` first deletes the commented text through the editor, which
 * detaches the thread (the candidate only: moss at the pin has no detached state).
 */
async function openThreadFromList(page: Page, detach: boolean): Promise<void> {
  await showCommentGutter(page);
  if (detach) {
    const body = page.locator(`${CROP} [data-lexical-editor="true"][contenteditable="true"]`);
    await body.focus();
    await body.evaluate((element, needle) => {
      const editor = (element as HTMLElement & { __lexicalEditor: { update(fn: () => void, options: object): void; getEditorState(): { _nodeMap: Map<string, { getType(): string; getTextContent(): string; select(a: number, b: number): void }> } } }).__lexicalEditor;
      editor.update(() => {
        const node = [...editor.getEditorState()._nodeMap.values()].find((n) => n.getType() === 'text' && n.getTextContent().includes(needle));
        if (!node) throw new Error(`no text node holds "${needle}"`);
        const at = node.getTextContent().indexOf(needle);
        node.select(at, at + needle.length);
      }, { discrete: true });
    }, 'brown fox');
    await page.keyboard.press('Backspace');
    await expect(gutterIcon(page), 'deleting its text detaches the thread').toHaveCount(0, { timeout: 15_000 });
  }
  await page.locator(CROP).getByRole('button', { name: /^Comments/ }).click();
  await page.getByRole('button', { name: /Is the fox really brown/ }).click();
  await expect(commentPopover(page), 'the list opens the thread').toBeVisible();
}

interface HistoryFixture { title: string; versions: { id: string }[]; version: string; current: string }

/**
 * The History target's note: a real doc whose History is served the fixture's versions and current text, so the
 * candidate shows what the reference story shows. Returns its path.
 */
async function historyNote(page: Page): Promise<string> {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, 'history.json'), 'utf8')) as HistoryFixture;
  const created = await page.request.post(new URL('/api/docs', stack.baseUrl).href, {
    data: { title: fixture.title, markdown: fixture.version },
    headers: { origin: new URL(stack.baseUrl).origin },
  });
  if (created.status() !== 201) throw new Error(`POST /api/docs for the History note: ${created.status()}`);
  const id = ((await created.json()) as { doc: { id: string } }).doc.id;
  const docPath = `/api/docs/${id}`;
  await page.route((url) => url.pathname === `${docPath}/versions`, (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { versions: fixture.versions } }) : route.fallback());
  await page.route((url) => url.pathname.startsWith(`${docPath}/versions/`), (route) =>
    route.fulfill({ json: { version: { title: fixture.title, markdown: fixture.version } } }));
  await page.route((url) => url.pathname === `${docPath}/content`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/markdown; charset=utf-8', body: fixture.current }));
  return `/d/${encodeURIComponent(id)}`;
}

/** More actions → Version history (T9.30), settled on the newest version, shown as the note (T9.42). */
async function openHistory(page: Page): Promise<void> {
  await page.locator(`[${EDITOR_PANE_ATTR}][${DOC_STATE_ATTR}="live"]`).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menu').locator(`[${HISTORY_BUTTON_ATTR}]`).click();
  await expect(page.locator(`[${HISTORY_VIEW_ATTR}]`)).toHaveAttribute(HISTORY_VIEW_ATTR, 'ready', { timeout: 15_000 });
  await expect(page.locator(`[${VERSION_CONTENT_ATTR}="view"]`), 'the version renders').toBeVisible({ timeout: 15_000 });
}

/**
 * The candidate's comment highlight paints a background: inside the commented range's first line box, most pixels
 * change when the highlight is taken away. The dark theme masks the commented line (deviation 30), so without this a
 * lost dark highlight would pass while `CSS.highlights` and the gutter stay.
 */
async function expectCommentPaint(page: Page, theme: Theme): Promise<void> {
  const box = await page.evaluate(() => {
    const found: { x: number; y: number; width: number; height: number }[] = [];
    CSS.highlights.forEach((highlight, name) => {
      if (!/^moss-comment-\d+$/.test(name)) return;
      highlight.forEach((range) => {
        const rect = (range as Range).getClientRects()[0];
        if (rect && rect.width > 4 && rect.height > 4) found.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      });
    });
    return found[0] ?? null;
  });
  expect(box, `${theme}: the comment highlight holds a range`).not.toBeNull();
  // The interior: off the box's edges, where moss's padding and rounding differ by design.
  const clip = { x: box!.x + 2, y: box!.y + 2, width: box!.width - 4, height: box!.height - 4 };
  const shot = async () => PNG.sync.read(await page.screenshot({ clip, animations: 'disabled', caret: 'hide' }));
  const painted = await shot();
  await page.evaluate(() => {
    const held: [string, Highlight][] = [];
    CSS.highlights.forEach((highlight, name) => {
      if (/^moss-comment-/.test(name)) held.push([name, highlight]);
    });
    for (const [name] of held) CSS.highlights.delete(name);
    (window as unknown as { heldHighlights: typeof held }).heldHighlights = held;
  });
  const bare = await shot();
  await page.evaluate(() => {
    for (const [name, highlight] of (window as unknown as { heldHighlights: [string, Highlight][] }).heldHighlights) CSS.highlights.set(name, highlight);
  });
  let changed = 0;
  for (let i = 0; i < painted.data.length; i += 4) {
    const delta = Math.abs(painted.data[i] - bare.data[i]) + Math.abs(painted.data[i + 1] - bare.data[i + 1]) + Math.abs(painted.data[i + 2] - bare.data[i + 2]);
    if (delta > 12) changed += 1;
  }
  const share = changed / (painted.width * painted.height);
  expect(share, `${theme}: the highlight paints its background inside the commented range`).toBeGreaterThan(0.5);
}

async function prepare(page: Page, target: Target, side: 'oracle' | 'candidate'): Promise<void> {
  if (target.prepare === 'trash-open-note') await trashOpenNote(page);
  if (target.prepare === 'comment-gutter') await showCommentGutter(page);
  if (target.prepare === 'open-comment-thread') await openCommentThread(page);
  if (target.prepare === 'open-detached-thread') await openThreadFromList(page, side === 'candidate');
  // The settings story opens its dialog itself.
  if (target.prepare === 'open-settings' && side === 'candidate') await openSettings(page, target);
  // The History story renders its view itself.
  if (target.prepare === 'open-history' && side === 'candidate') await openHistory(page);
}

/** A story that renders a surface without moss's App: no notes bridge, and no html[data-theme] of its own. */
const bare = (target: Target) => target.prepare === 'open-settings' || target.prepare === 'open-history';

/** The open note's title field (moss's title is the first textbox in the shell). */
const openTitle = (page: Page) => page.evaluate((crop) => document.querySelector(`${crop} [role="textbox"]`)?.textContent ?? null, CROP);

async function captureOracle(browser: Browser, target: Target, theme: Theme, sectionHeights: number[] = []): Promise<OracleCapture> {
  const page = await newPage(browser, theme);
  try {
    // A story without moss's App sets no html[data-theme]; Ladle's own theme sets it to the one under test.
    await page.goto(`${oracle.url}/?story=${target.story}&mode=preview${bare(target) ? `&theme=${theme}` : ''}`);
    await audit(page, theme, 'oracle', bare(target) ? target.crop : CROP);
    // Only the shell stories run the notes bridge.
    const listing = bare(target) ? [] : await page.evaluate(() =>
      (window as unknown as { electronAPI: { notes: { getAll: () => Promise<NoteListing[]> } } }).electronAPI.notes.getAll(),
    );
    const open = await openTitle(page);
    await prepare(page, target, 'oracle');
    const withheld = await withholdAffordances(page);
    if (target.webSections) await addSpacers(page, target.webSections.container, sectionHeights);
    const png = await capture(page, target);
    return { png, listing, openTitle: open, withheld, spacers: await maskRects(page, target.crop ?? CROP, [`[${SPACER}]`]) };
  } finally {
    await page.context().close();
  }
}

/** A change the selftest makes to the candidate once it is prepared, before anything is measured or captured. */
type Mutation = (page: Page) => Promise<void>;

/** The candidate's capture; `sections` are its web sections' rects and `heights` their CSS heights. */
interface CandidateCapture { png: Buffer; masks: Rect[]; sections: Rect[]; heights: number[]; controls: { name: string; png: Buffer }[] }

async function captureCandidate(
  browser: Browser, target: Target, theme: Theme, oracleState: Pick<OracleCapture, 'listing' | 'openTitle'>, mutate?: Mutation,
): Promise<CandidateCapture> {
  const { listing } = oracleState;
  const page = await newPage(browser, theme);
  try {
    // Sign-up and sign-in are rate limited per stack: the fixture targets, whose workspace listing is the story's,
    // share one session.
    let cookies = target.fixture ? fixtureCookies : null;
    if (!cookies) {
      principals += 1;
      const label = target.fixture ? 'fixtures' : target.id;
      const principal = await paced(() => mintPrincipal(stack.baseUrl, `parity-${process.env.RUN_ID ?? 'local'}-${Date.now().toString(36)}`, label, principals));
      cookies = await paced(() => signIn(stack.baseUrl, principal));
      if (target.fixture) fixtureCookies = cookies;
    }
    await page.context().addCookies(cookies);
    let path = '/';
    if (target.seed === 'story-listing') {
      if (listing.length === 0) throw new InfraBlocked(`${target.story} listed no notes`);
      // Each story note becomes a real doc, so its pane binds (A§10.3); the story's empty body is the seed's empty
      // paragraph. The bridge converts epoch ms to moss's seconds, so the story's seconds go out as ms.
      const ids = new Map<string, string>();
      // A target's fixture is the story note's body and threads, imported as moss interchange (comments.md §13).
      const content = target.fixture
        ? { markdown: readFileSync(join(FIXTURES, `${target.fixture}.md`), 'utf8'), comments: JSON.parse(readFileSync(join(FIXTURES, `${target.fixture}.comments.json`), 'utf8')) as object }
        : {};
      for (const note of listing) {
        // A cookie principal's mutation carries the app's Origin (T0.12's gate), as the page's own fetch would.
        const response = await page.request.post(new URL('/api/docs', stack.baseUrl).href, {
          data: { title: note.title, ...content },
          headers: { origin: new URL(stack.baseUrl).origin },
        });
        if (response.status() !== 201) throw new Error(`POST /api/docs for "${note.title}": ${response.status()}`);
        ids.set(note.id, ((await response.json()) as { doc: { id: string } }).doc.id);
      }
      // A note trashed through the UI really is trashed; the listing says so as the API does, at the story's clock.
      const trashed = new Set<string>();
      await page.route('**/api/docs/*', async (route) => {
        if (route.request().method() === 'DELETE') trashed.add(decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? ''));
        await route.fallback();
      });
      const docs = () => listing.map((note) => {
        const id = ids.get(note.id) ?? '';
        return { id, title: note.title, createdAt: note.createdAt * 1000, updatedAt: note.updatedAt * 1000, role: 'owner', ...(trashed.has(id) ? { trashedAt: Date.parse(STORY_NOW) } : {}) };
      });
      // The vault carries the caller's role as the API does, so owner controls (Folder actions, T2.2) match the oracle.
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { vault: { id: 'parity-vault', name: 'Home', role: 'owner', owned: true }, folders: [], docs: docs() } }));
      path = `/d/${encodeURIComponent(ids.get(listing[0].id) ?? '')}`;
    }
    if (target.prepare === 'open-history') path = await historyNote(page);
    await page.goto(new URL(path, stack.baseUrl).href);
    await page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
    if (target.seed === 'story-listing' && oracleState.openTitle && oracleState.openTitle !== listing[0].title) {
      // The story hydrates its first note, then moss's startup opens the most recent one; do the same from the
      // sidebar, so back history and the active row match.
      await expect(page.locator('[role="textbox"]').nth(0)).toHaveText(listing[0].title);
      await page.locator(CROP).getByText(oracleState.openTitle, { exact: true }).click();
      await expect(page.locator('[role="textbox"]').nth(0)).toHaveText(oracleState.openTitle);
    }
    if (target.seed === 'story-listing') {
      await page.locator(`[${EDITOR_PANE_ATTR}][${DOC_STATE_ATTR}="live"]`).waitFor({ timeout: 30_000 });
    }
    await prepare(page, target, 'candidate');
    if (target.prepare === 'comment-gutter') await expectCommentPaint(page, theme);
    await mutate?.(page);
    await audit(page, theme, 'candidate', bare(target) ? target.crop : CROP);
    const png = await capture(page, target);
    // Measured in the captured state: the docked toolbar's chrome shows only once the editor is focused.
    const masks = await maskRects(page, target.crop ?? CROP, [...target.masks, ...(theme === 'dark' ? (target.darkMasks ?? []) : [])]);
    // Each negative control breaks the captured state's layout once, then is taken back out.
    const controls: CandidateCapture['controls'] = [];
    for (const control of target.controls ?? []) {
      const style = await page.addStyleTag({ content: control.css });
      controls.push({ name: control.name, png: await capture(page, target) });
      await style.evaluate((element) => (element as HTMLElement).remove());
    }
    const selector = target.webSections?.selector;
    return {
      png,
      masks,
      sections: selector ? await maskRects(page, target.crop ?? CROP, [selector]) : [],
      heights: selector ? await page.locator(selector).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height)) : [],
      controls,
    };
  } finally {
    await page.context().close();
  }
}

interface Measured { first: OracleCapture; candidate: CandidateCapture; comparison: ReturnType<typeof compare> }

/**
 * Two oracle captures, which must agree, and the candidate (changed by `mutate`, if given), compared. A target with
 * web sections captures the candidate first, so the oracle can hold their place.
 */
async function measure(browser: Browser, target: Target, theme: Theme, mutate?: Mutation): Promise<Measured> {
  if (!stories.has(target.story)) throw new InfraBlocked(`the oracle has no story ${target.story}`);
  if (target.webSections && target.seed === 'story-listing') throw new Error(`${target.id}: web sections need no oracle listing`);
  const early = target.webSections ? await captureCandidate(browser, target, theme, { listing: [], openTitle: null }, mutate) : null;
  const first = await captureOracle(browser, target, theme, early?.heights);
  const second = await captureOracle(browser, target, theme, early?.heights);
  const noise = compare(first.png, second.png).metrics;
  if (noise.diffPixels > 0 || noise.sizeDelta.dw || noise.sizeDelta.dh) {
    throw new InfraBlocked(`two oracle captures of ${target.story} differ by ${noise.diffPixels} px`);
  }
  const candidate = early ?? await captureCandidate(browser, target, theme, first, mutate);
  return { first, candidate, comparison: compare(first.png, candidate.png, candidate.masks, [...candidate.sections, ...first.spacers]) };
}

/** Every gate a target's comparison misses; none means it passes. */
function misses(target: Target, { first, candidate, comparison: { metrics } }: Measured): string[] {
  const placed = JSON.stringify(candidate.sections) === JSON.stringify(first.spacers);
  return [
    ...(placed ? [] : [`web sections at ${JSON.stringify(candidate.sections)}, not where the oracle holds them ${JSON.stringify(first.spacers)}`]),
    ...(metrics.sizeDelta.dw || metrics.sizeDelta.dh ? [`crops differ in size by ${JSON.stringify(metrics.sizeDelta)}`] : []),
    ...(metrics.maskedPct > 3 ? [`masks cover ${metrics.maskedPct.toFixed(2)}% of the crop, over 3%`] : []),
    ...(metrics.diffPct > target.floor ? [`diff ${metrics.diffPct.toFixed(4)}% over ${target.floor}%`] : []),
    ...(metrics.maxBlob > target.maxBlob ? [`largest blob ${metrics.maxBlob} px² over ${target.maxBlob}`] : []),
  ];
}

// Selftest (A§20: only the web chrome's own rects are masked, so displaced moss chrome still fails). Settings' web
// sections stay in layout: spacing that moves the chrome around them fails, a repaint inside them stays masked.
test('settings parity fails a web section that displaces chrome and masks a repaint inside it', async ({ browser }) => {
  const target = TARGETS.find((t) => t.id === 'settings')!;
  const account = '[role="dialog"] [data-collab-chrome]';
  const displaced = await measure(browser, target, 'light', (page) => page.locator(account).first().evaluate((el) => {
    el.style.setProperty('margin-top', '40px', 'important');
  }));
  expect(misses(target, displaced), 'spacing on a web section fails parity').not.toEqual([]);
  const repainted = await measure(browser, target, 'light', (page) => page.locator(account).first().evaluate((el) => {
    for (const node of [el, ...el.querySelectorAll<HTMLElement>('*')]) {
      node.style.setProperty('color', 'rgb(255, 0, 0)', 'important');
      node.style.setProperty('background-color', 'rgb(0, 200, 0)', 'important');
    }
  }));
  expect(misses(target, repainted), 'a repaint inside a web section stays masked').toEqual([]);
});

for (const target of TARGETS) {
  for (const theme of THEMES) {
    test(`${target.id} ${theme} meets ${target.floor}% with blobs <= ${target.maxBlob} px²`, async ({ browser }, testInfo) => {
      const measured = await measure(browser, target, theme);
      const { first, candidate, comparison: { metrics, diff, triptych } } = measured;

      const dir = join(OUT, `${target.id}-${theme}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'oracle.png'), first.png);
      writeFileSync(join(dir, 'candidate.png'), candidate.png);
      writeFileSync(join(dir, 'diff.png'), PNG.sync.write(diff));
      writeFileSync(join(dir, 'triptych.png'), PNG.sync.write(triptych));
      writeFileSync(join(dir, 'metrics.json'), `${JSON.stringify({ target, theme, withheld: first.withheld, ...metrics }, null, 2)}\n`);
      testInfo.annotations.push({ type: 'parity', description: JSON.stringify(metrics) });
      if (metrics.diffPct > 0.8 * target.floor && metrics.diffPct <= target.floor) {
        testInfo.annotations.push({ type: 'near-threshold', description: `${metrics.diffPct.toFixed(4)}%: read diff.png and explain` });
      }
      expect(misses(target, measured), `${target.id} ${theme}`).toEqual([]);
      for (const control of candidate.controls) {
        const broken = compare(first.png, control.png, candidate.masks, [...candidate.sections, ...first.spacers]);
        writeFileSync(join(dir, `control-${control.name.replace(/\W+/g, '-')}.json`), `${JSON.stringify(broken.metrics, null, 2)}\n`);
        expect(misses(target, { first, candidate, comparison: broken }), `${target.id} ${theme}: the gate fails with the ${control.name}`).not.toEqual([]);
      }
    });
  }
}
