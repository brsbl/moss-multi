// Pictures both ways for the notes sync (media.ts): a picture an agent replaces goes up under a free name, and one the
// doc holds under a name another file has here comes down beside it; the note follows the new name and no file is
// ever overwritten.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from './api.ts';
import { noteMedia } from './media.ts';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const png = (tag: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(tag)]);

/** A doc's media as the server binds them: a name keeps its bytes, and a taken name gets the first free -n. */
function fakeAssets() {
  const held = new Map<string, Uint8Array>();
  const client = {
    assetHash: async (_id: string, name: string) => (held.has(name) ? hash(held.get(name)!) : null),
    asset: async (_id: string, name: string) => held.get(name)!,
    uploadAsset: async (_id: string, name: string, bytes: Uint8Array) => {
      const dot = name.lastIndexOf('.');
      for (let n = 1; ; n += 1) {
        const candidate = n === 1 ? name : name.slice(0, dot) + '-' + n + name.slice(dot);
        const there = held.get(candidate);
        if (!there || hash(there) === hash(bytes)) {
          held.set(candidate, new Uint8Array(bytes));
          return candidate;
        }
      }
    },
  };
  return { held, client: client as unknown as Api };
}

let dir: string;
let root: string;
let server: ReturnType<typeof fakeAssets>;
const FILE = 'Coat/Coat.md';
const step = () => noteMedia({ root, client: server.client, upload: true, download: true, stateDir: join(dir, 'state') }, 'doc-1', FILE);
const read = (rel: string) => readFileSync(join(root, rel));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-media-names-'));
  root = join(dir, 'notes');
  mkdirSync(join(root, 'Coat/assets'), { recursive: true });
  server = fakeAssets();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('pictures both ways keep every file @p:agt-2', () => {
  it('uploads a picture an agent replaced under a free name, and the note follows it', async () => {
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('old'));
    await step();
    expect(hash(server.held.get('coat.png')!)).toBe(hash(png('old')));
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('new'));
    const replaced = await step();
    expect(replaced.renames.get('coat.png')).toBe('coat-2.png');
    expect(hash(server.held.get('coat-2.png')!)).toBe(hash(png('new')));
    expect(read(FILE).toString()).toBe('# Coat\n\n![Coat](assets/coat-2.png)\n');
    expect(read('Coat/assets/coat-2.png').equals(png('new'))).toBe(true);
    expect(read('Coat/assets/coat.png').equals(png('new'))).toBe(true);
    expect((await step()).results).toEqual([]);
  });

  it('brings a picture down beside another file of the same name here, and never overwrites that file', async () => {
    writeFileSync(join(root, 'Coat/assets/photo.png'), png('mine'));
    server.held.set('photo.png', png('phone'));
    writeFileSync(join(root, FILE), '# Coat\n\n![Phone](assets/photo.png)\n');
    const first = await step();
    const moved = first.renames.get('photo.png')!;
    expect(moved).toBe('photo-2.png');
    expect(read('Coat/assets/photo.png').equals(png('mine'))).toBe(true);
    expect(read('Coat/assets/' + moved).equals(png('phone'))).toBe(true);
    expect(hash(server.held.get(moved)!)).toBe(hash(png('phone')));
    expect(read(FILE).toString()).toBe('# Coat\n\n![Phone](assets/photo-2.png)\n');
    expect((await step()).results).toEqual([]);
  });
});
