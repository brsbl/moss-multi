import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { asideWhile, changedDuring } from './checks.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('refuses a package whose commit moved or whose clean tree changed while it was built', () => {
  expect(changedDuring({ commit: 'a'.repeat(40), dirty: false }, { commit: 'a'.repeat(40), dirty: false })).toBeNull();
  expect(changedDuring({ commit: 'a'.repeat(40), dirty: false }, { commit: 'b'.repeat(40), dirty: false })).toMatch(/commit changed/);
  expect(changedDuring({ commit: 'a'.repeat(40), dirty: false }, { commit: 'a'.repeat(40), dirty: true })).toMatch(/working tree changed/);
  // A build asked for from a dirty tree is marked so already.
  expect(changedDuring({ commit: 'a'.repeat(40), dirty: true }, { commit: 'a'.repeat(40), dirty: true })).toBeNull();
});

it("leaves the web app's own build as it was, whether the build works or fails", () => {
  const root = mkdtempSync(join(tmpdir(), 'moss-next-package-'));
  roots.push(root);
  const dist = join(root, 'dist');
  mkdirSync(join(dist, 'client'), { recursive: true });
  writeFileSync(join(dist, 'client', 'site.html'), 'the site');
  asideWhile(dist, () => {
    expect(existsSync(join(dist, 'client', 'site.html')), 'the build starts from nothing').toBe(false);
    mkdirSync(join(dist, 'client'), { recursive: true });
    writeFileSync(join(dist, 'client', '_shell.html'), 'the plugin');
  });
  expect(readFileSync(join(dist, 'client', 'site.html'), 'utf8')).toBe('the site');
  expect(existsSync(join(dist, 'client', '_shell.html'))).toBe(false);
  expect(() => asideWhile(dist, () => {
    mkdirSync(dist, { recursive: true });
    throw new Error('the client build failed');
  })).toThrow('the client build failed');
  expect(readFileSync(join(dist, 'client', 'site.html'), 'utf8')).toBe('the site');
});
