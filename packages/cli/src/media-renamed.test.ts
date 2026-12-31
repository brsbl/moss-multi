// The notes sync's pictures rule: changed contents under a name the server holds, or one it gave, go up under a name of
// their own, known by their contents, and the note follows it; the server's name keeps its file.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApi } from './api.ts';
import { contentName, noteMedia } from './media.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-media-names-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A doc's assets by name, as the server binds them: a name keeps the bytes it first got. */
function server(held: Map<string, Uint8Array>) {
  const uploads: string[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const named = /\/assets\/([^/]+)$/.exec(url.pathname);
    if (named) {
      const bytes = held.get(decodeURIComponent(named[1]!));
      if (!bytes) return new Response(null, { status: 404 });
      return init.method === 'HEAD' ? new Response(null, { status: 200, headers: { etag: '"' + sha(bytes) + '"' } }) : new Response(bytes);
    }
    if (url.pathname.endsWith('/assets') && init.method === 'POST') {
      const name = url.searchParams.get('filename')!;
      uploads.push(name);
      if (!held.has(name)) held.set(name, new Uint8Array(await new Response(init.body as ConstructorParameters<typeof Response>[0]).arrayBuffer()));
      return Response.json({ filename: name });
    }
    return new Response('not here', { status: 404 });
  }) as typeof fetch;
  return { uploads, client: createApi({ serverUrl: 'http://notes.invalid', token: 'mm_sk_' + 'f'.repeat(64), fetchImpl }) };
}

it('a picture replaced here, again and again, goes up each time under a name of its own, and the note follows the last', async () => {
  mkdirSync(join(dir, 'Pics', 'assets'), { recursive: true });
  const note = join(dir, 'Pics', 'Pics.md');
  writeFileSync(note, '# Pics\n\n![](assets/sprite.png)\n');
  const held = new Map([['sprite.png', new TextEncoder().encode('first sprite')]]);
  const { uploads, client } = server(held);
  const step = (fromServer: (name: string) => boolean) =>
    noteMedia({ root: dir, client, download: true, upload: true, newNames: true, fromServer }, 'doc-1', 'Pics/Pics.md');
  let name = 'sprite.png';
  for (const contents of ['second sprite', 'third sprite', 'fourth sprite']) {
    writeFileSync(join(dir, 'Pics', 'assets', name), contents);
    const done = await step((n) => n === 'sprite.png');
    const next = contentName('sprite.png', sha(contents));
    expect(done.renames.get(name)).toBe(next);
    expect(readFileSync(note, 'utf8')).toBe('# Pics\n\n![](assets/' + next + ')\n');
    expect(readFileSync(join(dir, 'Pics', 'assets', next), 'utf8')).toBe(contents);
    expect(new TextDecoder().decode(held.get(next)), 'the new name holds the new contents').toBe(contents);
    name = next;
  }
  expect(new TextDecoder().decode(held.get('sprite.png')), 'the server\'s name keeps its file').toBe('first sprite');
  expect(uploads, 'never sent under the server\'s name').not.toContain('sprite.png');
  expect(contentName(name, sha('x'))).toBe(contentName('sprite.png', sha('x')));
});

it('a name the server gave and does not hold is never sent under it', async () => {
  mkdirSync(join(dir, 'Pics', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'Pics', 'Pics.md'), '# Pics\n\n![](assets/given.png)\n');
  writeFileSync(join(dir, 'Pics', 'assets', 'given.png'), 'made here');
  const { uploads, client } = server(new Map());
  const done = await noteMedia({ root: dir, client, download: true, upload: true, newNames: true, fromServer: (n) => n === 'given.png' }, 'doc-1', 'Pics/Pics.md');
  expect(uploads).toEqual([contentName('given.png', sha('made here'))]);
  expect(done.renames.size).toBe(1);
});

it('without new names, a changed picture under a name the server holds is reported and left as it is', async () => {
  mkdirSync(join(dir, 'Pics', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'Pics', 'Pics.md'), '# Pics\n\n![](assets/sprite.png)\n');
  writeFileSync(join(dir, 'Pics', 'assets', 'sprite.png'), 'changed');
  const { uploads, client } = server(new Map([['sprite.png', new TextEncoder().encode('first')]]));
  const done = await noteMedia({ root: dir, client, download: true, upload: true }, 'doc-1', 'Pics/Pics.md');
  expect(uploads).toEqual([]);
  expect(done.results).toEqual([expect.objectContaining({ action: 'failed', message: expect.stringMatching(/Save it under a new name/) })]);
  expect(existsSync(join(dir, 'Pics', 'assets', contentName('sprite.png', sha('changed'))))).toBe(false);
});
