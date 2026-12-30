import { expect, it } from 'vitest';
import { PAGE_KEY_META, PUBLIC_ORIGIN_ATTR } from './constants.ts';
import { appPage, notice } from './page.ts';

const SHELL = '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8" nonce="BUILT"/></head><body><script nonce="BUILT">1</script></body></html>';

it('serves the page with a fresh nonce, its key, and a policy that runs only the pinned build', async () => {
  const files = 'https://bb.example/api/v1/plugins/moss-next/http/mc/';
  const one = appPage(SHELL, 'key-1', 'https://moss.example', files);
  const two = appPage(SHELL, 'key-2', 'https://moss.example', files);
  const html = await one.text();
  const policy = one.headers.get('content-security-policy') ?? '';
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  expect(nonce).toBeTruthy();
  expect(nonce).not.toBe(/'nonce-([^']+)'/.exec(two.headers.get('content-security-policy') ?? '')?.[1]);
  expect(html).not.toContain('BUILT');
  expect(html).toContain(`<script nonce="${nonce}">`);
  expect(html).toContain(`<meta name="${PAGE_KEY_META}" content="key-1">`);
  expect(html).toContain(`${PUBLIC_ORIGIN_ATTR}="https://moss.example"`);
  // Scripts and workers only from the pinned build's own path, never anything else bb's address serves.
  expect(policy).toContain(`script-src ${files} 'nonce-`);
  expect(policy).toContain(`worker-src ${files} blob:`);
  expect(policy).not.toMatch(/script-src[^;]*'self'/);
  expect(policy).not.toContain('unsafe-eval');
  expect(policy).toContain("connect-src 'self'");
  expect(policy).toContain("object-src 'none'");
  expect(policy).toContain("frame-ancestors 'self'");
  expect(one.headers.get('cache-control')).toBe('no-store');
  expect(one.headers.get('set-cookie')).toBeNull();
});

it('a notice runs no script and escapes what it shows', async () => {
  const page = notice('<b>', 'a & b');
  expect(page.headers.get('content-security-policy')).toMatch(/^default-src 'none'/);
  const html = await page.text();
  expect(html).not.toContain('<script');
  expect(html).toContain('&#60;b&#62;');
});
