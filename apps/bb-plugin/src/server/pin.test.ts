import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadPinnedClient, sha256 } from './pin.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function packaged(files: Record<string, string>, pinned: Record<string, string> = files, dirty: boolean | 'omit' = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'moss-next-pin-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'client/assets'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'client', name), text);
  const hashes = Object.fromEntries(Object.entries(pinned).map(([name, text]) => [name, sha256(text)]));
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ commit: 'c', ...(dirty === 'omit' ? {} : { dirty }), protocol: 2, files: hashes, frame: { document: '<p>', policy: 'sandbox allow-scripts' } }));
  return dir;
}

it('serves the build it was packaged with', () => {
  const client = loadPinnedClient(packaged({ '_shell.html': '<html>', 'assets/a.js': 'x' }));
  expect(client.shell).toBe('<html>');
  expect([...client.files.keys()]).toEqual(['assets/a.js']);
  expect(client.files.get('assets/a.js')?.type).toBe('text/javascript; charset=utf-8');
});

it('refuses a build that differs from its pin, or carries a file the pin does not name', () => {
  expect(() => loadPinnedClient(packaged({ '_shell.html': '<html>', 'assets/a.js': 'changed' }, { '_shell.html': '<html>', 'assets/a.js': 'x' }))).toThrow('assets/a.js differs from its pin');
  expect(() => loadPinnedClient(packaged({ '_shell.html': '<html>', 'assets/a.js': 'x', 'assets/extra.js': 'y' }, { '_shell.html': '<html>', 'assets/a.js': 'x' }))).toThrow('files outside the pin');
  expect(() => loadPinnedClient(packaged({ 'assets/a.js': 'x' }))).toThrow('no page shell');
});

it('refuses a build made from a working tree with changes, or not marked either way', () => {
  const files = { '_shell.html': '<html>', 'assets/a.js': 'x' };
  expect(() => loadPinnedClient(packaged(files, files, true))).toThrow('not from one commit');
  expect(() => loadPinnedClient(packaged(files, files, 'omit'))).toThrow('not from one commit');
});
