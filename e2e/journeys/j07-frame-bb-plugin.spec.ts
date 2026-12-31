// j07-frame-bb-plugin: Moss Next, the client as a bb plugin, frames the app in bb. Its page is a shell made when the
// plugin is packaged (apps/bb-plugin/package.mjs), and the first render must match it on every route, or React logs a
// hydration error and draws the page again. The frame shard packages Moss Next and names it in MOSS_NEXT_PACKAGE.
import { serveBbPlugin } from '../lib/bb-plugin.ts';
import { APP_STATE_ATTR } from '../lib/contract.ts';
import { expect, test } from '../lib/test.ts';

const PACKAGE = process.env.MOSS_NEXT_PACKAGE;
const BOOT_TIMEOUT = 30_000;
/** React's hydration errors, as the development and the production builds word them. */
const HYDRATION = /hydrat|Minified React error #(418|419|421|422|423|425)\b/i;

// local-only: bb's part is served on loopback, and only CI's frame shard packages the plugin.
test('j07-frame-bb-plugin: the page hydrates as it was built, signed out and signed in @local-only @p:ppl-1', async ({ actors, browser, stack }) => {
  actors.solo('one person opens Moss Next in bb');
  test.skip(!PACKAGE && !process.env.CI, 'set MOSS_NEXT_PACKAGE to a package from pnpm build:bb-plugin');
  if (!PACKAGE) throw new Error('MOSS_NEXT_PACKAGE is not set: the frame shard packages Moss Next before the journeys');
  const person = await actors.principal('ada');
  const bb = await serveBbPlugin(PACKAGE, stack.baseUrl);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    const frame = page.frameLocator('iframe[title="Moss Next"]');
    const form = frame.getByRole('form', { name: 'Sign in', exact: true });
    const notes = frame.getByRole('button', { name: 'Create new note' }).first();
    const hydrated = async (where: string) => {
      await expect(frame.locator('html[' + APP_STATE_ATTR + '="ready"]'), where + ': the app is up').toBeAttached({ timeout: BOOT_TIMEOUT });
      expect(errors.filter((error) => HYDRATION.test(error)), where + ': no hydration error').toEqual([]);
    };

    for (const path of ['/', '/login']) {
      await page.goto(bb.page(path));
      await expect(form.getByLabel('Email', { exact: true }), 'signed out at ' + path + ', the card opens').toBeEnabled({ timeout: BOOT_TIMEOUT });
      await hydrated('signed out at ' + path);
    }
    await form.getByLabel('Email', { exact: true }).fill(person.email);
    await form.getByLabel('Password', { exact: true }).fill(person.password);
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(notes, 'signed in, the notes open').toBeVisible({ timeout: BOOT_TIMEOUT });
    for (const path of ['/', '/login']) {
      await page.goto(bb.page(path));
      await expect(notes, 'signed in at ' + path + ', the notes open').toBeVisible({ timeout: BOOT_TIMEOUT });
      await hydrated('signed in at ' + path);
    }
  } finally {
    await context.close();
    await bb.close();
  }
  expect(bb.logged.filter((line) => /could not answer|failed its check/.test(line)), 'the plugin served every call').toEqual([]);
});
