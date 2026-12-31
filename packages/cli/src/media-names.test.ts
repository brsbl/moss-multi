// Pictures both ways for the notes sync (media.ts): a picture an agent replaces goes up under a free name, and one the
// doc holds under a name another file has here comes down beside it; the note follows the new name and no file is
// ever overwritten. And which picture names a note's links hold: names with apostrophes, brackets and spaces, a
// title after the name, and a long line of links read in time linear in the line.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from './api.ts';
import { CliError } from './errors.ts';
import { mediaFilename } from '@moss-multi/protocol/media';
import { noteMedia } from './media.ts';
import { mediaRefs } from './workspace.ts';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const png = (tag: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(tag)]);

/** A doc's media as the server binds them: under its folded name, a name keeps its bytes, and a taken name gets the first free -n. */
function fakeAssets() {
  const held = new Map<string, Uint8Array>();
  // Uploads left in the server's window; Infinity is no limit.
  const limit = { left: Infinity, uploads: 0 };
  const client = {
    assetHash: async (_id: string, name: string) => (held.has(mediaFilename(name)!) ? hash(held.get(mediaFilename(name)!)!) : null),
    asset: async (_id: string, name: string) => held.get(mediaFilename(name)!)!,
    uploadAsset: async (_id: string, raw: string, bytes: Uint8Array) => {
      const name = mediaFilename(raw)!;
      if (limit.left <= 0) throw new CliError(1, 'Too many uploads. Wait a minute and try again.', 429);
      limit.left -= 1;
      limit.uploads += 1;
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
  return { held, limit, client: client as unknown as Api };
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
  it('keeps up with a picture replaced again and again, quickly, and shows the last one', async () => {
    const shown = () => /assets\/([^)]+)\)/.exec(read(FILE).toString())![1]!;
    const showsLast = (bytes: Buffer) => {
      expect(read('Coat/assets/' + shown()).equals(bytes)).toBe(true);
      expect(hash(server.held.get(shown())!)).toBe(hash(bytes));
    };
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('v'));
    await step();
    // In place under the first name, as an agent's tool writes it, pass after pass.
    for (let i = 1; i <= 3; i += 1) {
      writeFileSync(join(root, 'Coat/assets/coat.png'), png('v'.repeat(i + 1)));
      await step();
      showsLast(png('v'.repeat(i + 1)));
    }
    // Replaced again while its upload is on the way: the note waits, and the next pass takes the newest.
    const upload = server.client.uploadAsset;
    const racing = { ...server.client, uploadAsset: async (...args: Parameters<Api['uploadAsset']>) => {
      const stored = await upload(...args);
      writeFileSync(join(root, 'Coat/assets/coat.png'), png('newest'));
      return stored;
    } } as Api;
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('almost'));
    const before = shown();
    await noteMedia({ root, client: racing, upload: true, download: true, stateDir: join(dir, 'state') }, 'doc-1', FILE);
    expect(shown()).toBe(before);
    await step();
    showsLast(png('newest'));
    // Under the name the note shows now.
    writeFileSync(join(root, 'Coat/assets/' + shown()), png('last one'));
    await step();
    showsLast(png('last one'));
    expect((await step()).results).toEqual([]);
    showsLast(png('last one'));
  });

  it('brings the original back for a later reference to its name, not the picture that replaced it', async () => {
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('old'));
    await step();
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('new'));
    await step();
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat-2.png)\n\n![Old](assets/coat.png)\n');
    await step();
    const old = /!\[Old\]\(assets\/([^)]+)\)/.exec(read(FILE).toString())![1]!;
    expect(old).not.toBe('coat.png');
    expect(read('Coat/assets/' + old).equals(png('old'))).toBe(true);
    expect(read('Coat/assets/coat-2.png').equals(png('new'))).toBe(true);
    expect(read('Coat/assets/coat.png').equals(png('new'))).toBe(true);
  });
  it('takes a replacement under any name the picture had, after it was replaced under another', async () => {
    const shown = () => /assets\/([^)]+)\)/.exec(read(FILE).toString())![1]!;
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('a'));
    await step();
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('bb'));
    await step();
    writeFileSync(join(root, 'Coat/assets/' + shown()), png('ccc'));
    await step();
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('dddd'));
    await step();
    expect(read('Coat/assets/' + shown()).equals(png('dddd'))).toBe(true);
    expect(hash(server.held.get(shown())!)).toBe(hash(png('dddd')));
  });
  it('takes every picture of a first sync up across the passes the upload limit refuses, and the last replacement shows', async () => {
    const names = Array.from({ length: 200 }, (_, i) => 'shot-' + i + '.png');
    const text = '# Coat\n\n' + names.map((name) => '![Shot](assets/' + name + ')\n').join('\n');
    writeFileSync(join(root, FILE), text);
    for (const name of names) writeFileSync(join(root, 'Coat/assets/' + name), png(name));
    // The sync's loop: a refused pass waits out the window, then the next one goes on where it stopped.
    const untilDone = async () => {
      for (let pass = 0; pass < 10; pass += 1) {
        server.limit.left = 60;
        try {
          return await step();
        } catch (error) {
          expect((error as CliError).status).toBe(429);
        }
      }
      throw new Error('never done');
    };
    await untilDone();
    for (const name of names) expect(hash(server.held.get(name)!)).toBe(hash(png(name)));
    expect(read(FILE).toString()).toBe(text);
    // A sprite replaced faster than the limit allows: the last one shows once the window opens again.
    server.limit.left = 0;
    writeFileSync(join(root, 'Coat/assets/shot-0.png'), png('second'));
    await expect(step()).rejects.toMatchObject({ status: 429 });
    writeFileSync(join(root, 'Coat/assets/shot-0.png'), png('third'));
    await untilDone();
    const shown = /assets\/(shot-0[^)]*)\)/.exec(read(FILE).toString())![1]!;
    expect(read('Coat/assets/' + shown).equals(png('third'))).toBe(true);
    expect(hash(server.held.get(shown)!)).toBe(hash(png('third')));
    server.limit.left = 60;
    expect((await step()).results).toEqual([]);
  });
  it('takes a newer picture under its old name when the note went back to that name', async () => {
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('a'));
    await step();
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('bb'));
    await step();
    // The note's rewrite was undone (a pull put the doc's text back) while an agent wrote the picture again.
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('ccc'));
    await step();
    const shown = /assets\/([^)]+)\)/.exec(read(FILE).toString())![1]!;
    expect(read('Coat/assets/' + shown).equals(png('ccc'))).toBe(true);
    expect(hash(server.held.get(shown)!)).toBe(hash(png('ccc')));
  });
  it('sends each of a batch of replacements once when the upload limit stops the pass partway', async () => {
    const names = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'];
    writeFileSync(join(root, FILE), '# Coat\n\n' + names.map((name) => '![Shot](assets/' + name + ')\n').join('\n'));
    for (const name of names) writeFileSync(join(root, 'Coat/assets/' + name), png(name));
    await step();
    for (const name of names) writeFileSync(join(root, 'Coat/assets/' + name), png('new ' + name));
    server.limit.uploads = 0;
    for (let pass = 0; pass < 5; pass += 1) {
      server.limit.left = 2;
      try {
        await step();
        break;
      } catch (error) {
        expect((error as CliError).status).toBe(429);
      }
    }
    expect(server.limit.uploads).toBe(names.length);
    const text = read(FILE).toString();
    for (const name of names) {
      const shown = new RegExp('assets/(' + name.slice(0, 1) + '[^)]*)\\)').exec(text)![1]!;
      expect(shown).not.toBe(name);
      expect(hash(server.held.get(shown)!)).toBe(hash(png('new ' + name)));
    }
  });
  it('keeps a spaced picture name that went up, and moves it when it is replaced, in the same note', async () => {
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n\n![Shot](assets/Screen shot.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('old'));
    writeFileSync(join(root, 'Coat/assets/Screen shot.png'), png('shot'));
    await step();
    expect(hash(server.held.get('Screen-shot.png')!)).toBe(hash(png('shot')));
    expect(read(FILE).toString()).toContain('](assets/Screen shot.png)');
    writeFileSync(join(root, 'Coat/assets/Screen shot.png'), png('shot 2'));
    const replaced = await step();
    const moved = replaced.renames.get('Screen shot.png')!;
    expect(moved, JSON.stringify(replaced.results)).toBeDefined();
    expect(read(FILE).toString()).toContain('](assets/' + moved + ')');
    expect(read(FILE).toString()).toContain('](assets/coat.png)');
    expect(hash(server.held.get(mediaFilename(moved)!)!)).toBe(hash(png('shot 2')));
    expect((await step()).results).toEqual([]);
  });

  it('leaves the note alone when the picture changes again while it goes up, and the newest one shows', async () => {
    writeFileSync(join(root, FILE), '# Coat\n\n![Coat](assets/coat.png)\n');
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('old'));
    await step();
    writeFileSync(join(root, 'Coat/assets/coat.png'), png('new'));
    const upload = server.client.uploadAsset;
    server.client.uploadAsset = async (...args: Parameters<Api['uploadAsset']>) => {
      const stored = await upload(...args);
      writeFileSync(join(root, 'Coat/assets/coat.png'), png('newest'));
      return stored;
    };
    await step();
    expect(read(FILE).toString()).toBe('# Coat\n\n![Coat](assets/coat.png)\n');
    server.client.uploadAsset = upload;
    await step();
    const name = /assets\/([^)]+)\)/.exec(read(FILE).toString())![1]!;
    expect(hash(server.held.get(name)!)).toBe(hash(png('newest')));
    expect(read('Coat/assets/' + name).equals(png('newest'))).toBe(true);
  });
});

const names = (text: string) => mediaRefs(text).map((ref) => ref.name);

describe('mediaRefs', () => {
  it('reads names with an apostrophe, a bracket without a space before it, and spaces before a title', () => {
    expect(names("![p](assets/Sam's photo.png)")).toEqual(["Sam's photo.png"]);
    expect(names('![p](assets/Screenshot(1) copy.png)')).toEqual(['Screenshot(1) copy.png']);
    expect(names('![p](assets/Screenshot (1).png)')).toEqual(['Screenshot (1).png']);
    expect(names('![p](assets/board shot.png "The board")')).toEqual(['board shot.png']);
    expect(names("![p](assets/board shot.png 'The board')")).toEqual(['board shot.png']);
    expect(names('![p](<assets/board shot.png> "The board")')).toEqual(['board shot.png']);
    expect(names('![p](assets/a%20b.png) and ![q](./assets/c.jpg)')).toEqual(['a b.png', 'c.jpg']);
  });

  it('marks the span of the name in the text', () => {
    const text = '![p](assets/board shot.png "The board")';
    const [ref] = mediaRefs(text);
    expect(text.slice(ref!.start, ref!.end)).toBe('board shot.png');
  });

  it('reads a long line of titled spaced names in time linear in the line', () => {
    const line = (count: number) => Array.from({ length: count }, (_, i) => `![p](assets/shot ${i}.png "Shot ${i}")`).join(' ');
    const time = (text: string) => {
      const from = performance.now();
      expect(mediaRefs(text)).toHaveLength(text.split('](').length - 1);
      return performance.now() - from;
    };
    time(line(500));
    const small = Math.max(time(line(2_000)), 1);
    const large = time(line(8_000));
    expect(large, `2,000 links took ${small.toFixed(1)} ms, 8,000 took ${large.toFixed(1)} ms`).toBeLessThan(small * 4 * 3);
  });
});
