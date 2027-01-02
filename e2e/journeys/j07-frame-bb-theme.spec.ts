// j07-frame-bb-theme (apps/web/src/host/platform/bb-theme.ts): in bb, Moss's System theme is bb's, not the device's. bb
// marks its page dark with a `dark` class on its <html>; Moss Next follows it from the first paint and live as it
// changes. Light or Dark chosen in Moss still win. The frame shard packages Moss Next and names it in MOSS_NEXT_PACKAGE.
import { serveBbPlugin } from '../lib/bb-plugin.ts';
import { APP_STATE_ATTR } from '../lib/contract.ts';
import { expect, test } from '../lib/test.ts';

const PACKAGE = process.env.MOSS_NEXT_PACKAGE;
const BOOT_TIMEOUT = 30_000;

// local-only: bb's part is served on loopback, and only CI's frame shard packages the plugin.
test('j07-frame-bb-theme: on System, Moss Next follows bb\'s theme, not the device\'s, and live; Moss\'s own Light or Dark wins @local-only @p:ppl-1', async ({ actors, browser, stack }) => {
  actors.solo('one person switches bb between light and dark');
  test.skip(!PACKAGE && !process.env.CI, 'set MOSS_NEXT_PACKAGE to a package from pnpm build:bb-plugin');
  if (!PACKAGE) throw new Error('MOSS_NEXT_PACKAGE is not set: the frame shard packages Moss Next before the journeys');
  const person = await actors.principal('ada');
  const bb = await serveBbPlugin(PACKAGE, stack.baseUrl);
  // Her device is dark; bb is set to light.
  const context = await browser.newContext({ colorScheme: 'dark' });
  try {
    const page = await context.newPage();
    const frame = page.frameLocator('iframe[title="Moss Next"]');
    const moss = frame.locator('html');
    const bbDark = (dark: boolean) => page.evaluate((on) => void document.documentElement.classList.toggle('dark', on), dark);
    await page.goto(bb.page('/'));
    const form = frame.getByRole('form', { name: 'Sign in', exact: true });
    await form.getByLabel('Email', { exact: true }).fill(person.email, { timeout: BOOT_TIMEOUT });
    await form.getByLabel('Password', { exact: true }).fill(person.password);
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(frame.locator('html[' + APP_STATE_ATTR + '="ready"]')).toBeAttached({ timeout: BOOT_TIMEOUT });
    await expect(moss, 'bb light, device dark: Moss is light').toHaveAttribute('data-theme', 'light');
    await bbDark(true);
    await expect(moss, 'bb turns dark: Moss follows at once').toHaveAttribute('data-theme', 'dark');
    await bbDark(false);
    await expect(moss, 'and back').toHaveAttribute('data-theme', 'light');

    // Dark chosen in Moss wins over bb's light, and System follows bb again.
    await frame.getByRole('button', { name: 'Settings', exact: true }).click();
    await frame.getByRole('menu').getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = frame.getByRole('dialog');
    const choice = (name: string) => settings.getByRole('radio', { name, exact: true }).or(settings.getByRole('button', { name, exact: true })).first();
    await choice('Dark').click();
    await expect(moss, 'Moss\'s own Dark wins').toHaveAttribute('data-theme', 'dark');
    await bbDark(true);
    await bbDark(false);
    await expect(moss, 'whatever bb does').toHaveAttribute('data-theme', 'dark');
    await choice('System').click();
    await expect(moss, 'System is bb\'s again').toHaveAttribute('data-theme', 'light');
    await page.keyboard.press('Escape');

    // bb dark from the start: Moss's first paint is dark.
    await page.emulateMedia({ colorScheme: 'light' });
    // Every theme the frame sets, from its first: once running, the app would put a wrong first one right.
    await page.addInitScript(() => {
      const themes: (string | undefined)[] = [];
      Object.assign(window, { themes });
      new MutationObserver(() => void themes.push(document.documentElement.dataset.theme))
        .observe(document, { subtree: true, attributeFilter: ['data-theme'] });
    });
    await page.goto(bb.page('/', { dark: true }));
    await expect(frame.locator('html[' + APP_STATE_ATTR + ']')).toBeAttached({ timeout: BOOT_TIMEOUT });
    const themes = await moss.evaluate(() => (window as unknown as { themes: string[] }).themes);
    expect(themes[0], 'bb dark, device light: dark from the first paint').toBe('dark');
  } finally {
    await context.close();
    await bb.close();
  }
  expect(bb.logged.filter((line) => /could not answer|failed its check/.test(line)), 'the plugin served every call').toEqual([]);
});
