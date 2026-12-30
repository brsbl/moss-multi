// The DocDO core in the Node harness (BUILDPLAN T0.7; A§5.1): replay, chunking, compaction identity, the seed,
// admission, the write classifier with loud refusal, acks, limits and the RPC guard.
import * as decoding from 'lib0/decoding';
import { $createParagraphNode, $createTextNode, $getNodeByKey, $getRoot, $isElementNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { base64ToBytes, CLOSE } from '@moss-multi/protocol/sync';
import { exportMarkdown, importMarkdown } from '../../src/converter/index.ts';
import { DocDO, type DocLimits } from '../../src/doc-do.ts';
import { readFrontmatter, updateFrontmatter, writeFrontmatterKey } from '@moss-multi/core/frontmatter';
import { keepLeanKeys, repairWork } from '../../src/lean-defaults.ts';
import { structFloor, TextCount } from '../../src/note-size.ts';
import { serverLeanDefaults, serverWrite } from '../../src/server-doc.ts';
import { interleavedChains } from './answer-shapes.ts';
import { Backing, bindLexical, blockTypes, connect, counts, openDoc, start, step1, syncFrame, wake, type Opened, type TestClient } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';

const CHUNK = 1.5 * 1024 * 1024;
/** Wall time, taken before the fake timers replace the clock. */
const clock = performance.now.bind(performance);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** D1's view of the doc for the DocDO's liveness reads: trashed or not, and whether it answers. */
function liveness(): { deleted: boolean; fails: boolean; reads: number } {
  const d1 = { deleted: false, fails: false, reads: 0 };
  const original = DocDO.liveness;
  DocDO.liveness = () => async () => {
    d1.reads += 1;
    if (d1.fails) throw new Error('D1 unavailable');
    return d1.deleted;
  };
  onTestFinished(() => { DocDO.liveness = original; });
  return d1;
}

async function editorOn(opened: Opened): Promise<TestClient> {
  const client = await connect(opened, { role: 'editor' });
  await client.hello();
  return client;
}

async function typeTitle(client: TestClient, text: string, at = client.doc.getText('title').length): Promise<void> {
  client.doc.getText('title').insert(at, text);
  await client.flush();
}

describe('seed', () => {
  it('seeds one empty paragraph once, and never title text', async () => {
    const first = await start(openDoc());
    expect(blockTypes(first.dobj.document)).toEqual(['paragraph']);
    expect(first.dobj.document.getText('title').toString()).toBe('');
    expect(readFrontmatter(first.dobj.document)).toBeNull();
    const stored = counts(first.backing);
    expect(stored.updates + stored.state, 'the seed is persisted').toBeGreaterThan(0);

    const second = await start(wake(first));
    expect(blockTypes(second.dobj.document)).toEqual(['paragraph']);
    expect(counts(second.backing), 'a wake replays the seed and writes nothing').toEqual(stored);

    await second.dobj.create({ folderId: 'folder-1', ownerId: 'user-1' });
    await second.dobj.create({ folderId: 'folder-1', ownerId: 'user-1' });
    expect(blockTypes(second.dobj.document)).toEqual(['paragraph']);
    expect(second.dobj.document.getText('title').length).toBe(0);
    expect(counts(second.backing)).toEqual(stored);
  });

  it('binds as one empty paragraph in a client editor', async () => {
    const opened = await start(openDoc());
    const client = await connect(opened, { role: 'editor' });
    const lexical = bindLexical(client.doc);
    await client.hello();
    expect(lexical.blocks()).toEqual(['paragraph']);
    expect(lexical.text()).toBe('');
  });
});

describe('server writes', () => {
  it('exports current dependent formula results after an author edits the source and after wake', async () => {
    const opened = await start(openDoc(new Backing('1d0c7f3b-5b65-4eb7-b510-8c3b2e170caa')));
    const noteId = opened.state.id.name;
    const priceId = '7bea9c0f-317a-48a1-83a7-9a1e4e7b36aa';
    const doubleId = 'd787ef71-6050-45e0-8a24-dbb8190880dc';
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown:
      `{{2|2|id=${priceId};name=price}} and {{@(price#${noteId}#${priceId})*2|4|id=${doubleId};name=double}}` });
    expect(await opened.dobj.exportMarkdown()).toContain(`)*2|4|id=${doubleId};name=double}}`);
    serverWrite(opened.dobj.document, 'author-edit', () => {
      const formula = $getRoot().getChildren().flatMap(node => $isElementNode(node) ? node.getChildren() : []).find(node => node.getType() === 'formula');
      if (!formula) throw new Error('missing price formula');
      const price = formula as typeof formula & { setFormula(value: string): void; setResult(value: string): void };
      price.setFormula('3');
      price.setResult('3');
    });
    const before = Y.encodeStateAsUpdate(opened.dobj.document);
    expect(await opened.dobj.exportMarkdown()).toContain(`)*2|6|id=${doubleId};name=double}}`);
    expect(Y.encodeStateAsUpdate(opened.dobj.document)).toEqual(before);
    const reopened = await start(wake(opened));
    expect(await reopened.dobj.exportMarkdown()).toContain(`)*2|6|id=${doubleId};name=double}}`);
  });

  const MARKDOWN = '## Plan\n\nA *first* paragraph with a [link](https://example.invalid).\n\n- one\n- two\n';

  it('hydrates the persisted tree before a server write without normalizing its formatting', () => {
    const doc = new Y.Doc();
    const lexical = bindLexical(doc);
    lexical.editor.update(() => {
      $getRoot().append($createParagraphNode().append($createTextNode(' padded ').toggleFormat('bold')));
    }, { discrete: true });
    const before = Y.encodeStateAsUpdate(doc);
    let hydrated: { text: string; bold: boolean }[] = [];
    serverWrite(doc, 'probe', () => {
      hydrated = $getRoot().getAllTextNodes().map((node) => ({ text: node.getTextContent(), bold: node.hasFormat('bold') }));
    });
    expect(hydrated).toEqual([{ text: ' padded ', bold: true }]);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    doc.destroy();
  });

  it('imports a created body through the one converter, once', async () => {
    const opened = await start(openDoc());
    await opened.dobj.create({ folderId: 'folder-1', ownerId: 'user-1', markdown: MARKDOWN });
    const reference = importMarkdown(MARKDOWN);
    expect(await opened.dobj.exportMarkdown()).toBe(exportMarkdown(reference));

    const client = await connect(opened, { role: 'viewer' });
    const lexical = bindLexical(client.doc);
    await client.hello();
    expect(lexical.blocks()).toEqual(reference.getEditorState().read(() => $getRoot().getChildren().map((node) => node.getType())));

    const stored = counts(opened.backing);
    await opened.dobj.create({ folderId: 'folder-1', ownerId: 'user-1', markdown: 'Something else' });
    expect(counts(opened.backing), 'a repeated create writes nothing').toEqual(stored);
    expect(await opened.dobj.exportMarkdown()).toBe(exportMarkdown(reference));
  });

  it('imports canonical frontmatter separately and keeps the leading H1 in the body', async () => {
    const opened = await start(openDoc());
    const frontmatter = '---\r\ntag: "keep these quotes"\r\n---\r\n';
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', title: 'File name', markdown: `${frontmatter}# Body heading\n\nText` });
    expect(opened.dobj.document.getText('title').toString()).toBe('File name');
    expect(readFrontmatter(opened.dobj.document)).toEqual({ tag: 'keep these quotes' });
    expect(blockTypes(opened.dobj.document)).toEqual(['heading', 'paragraph']);
    expect(await opened.dobj.exportMarkdown()).toBe('---\ntag: keep these quotes\n---\n# Body heading\n\nText');
  });

  it('reads a property whose value holds ": " as its text, and keeps the line as written until a property changes', async () => {
    const opened = await start(openDoc());
    const frontmatter = '---\ntype: plan\ndescription: How the board is made: specs first, a small engine next\n---\n';
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', title: 'Plan', markdown: `${frontmatter}Text` });
    expect(readFrontmatter(opened.dobj.document)).toEqual({ type: 'plan', description: 'How the board is made: specs first, a small engine next' });
    expect(blockTypes(opened.dobj.document)).toEqual(['paragraph']);
    expect(await opened.dobj.exportMarkdown()).toBe(`${frontmatter}Text`);
    writeFrontmatterKey(opened.dobj.document, 'type', 'spec', 'test');
    expect(await opened.dobj.exportMarkdown()).toBe('---\ntype: spec\ndescription: "How the board is made: specs first, a small engine next"\n---\nText');
  });

  it('reads only the broken line as text: a line that is YAML by itself keeps its value beside it', async () => {
    const opened = await start(openDoc());
    const frontmatter = '---\npublished: false # old: true\ndescription: How it is made: specs first\ncount: 3\n---\n';
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', title: 'Plan', markdown: `${frontmatter}Text` });
    expect(readFrontmatter(opened.dobj.document)).toEqual({ published: false, description: 'How it is made: specs first', count: 3 });
    expect(await opened.dobj.exportMarkdown()).toBe(`${frontmatter}Text`);
  });

  it('duplicates a snapshot without a markdown round trip, keeps anchors, persists and remains independent', async () => {
    const source = await start(openDoc());
    await source.dobj.create({ folderId: 'source', ownerId: 'owner', title: 'Original', markdown: MARKDOWN });
    writeFrontmatterKey(source.dobj.document, 'tag', 'keep', 'test');
    const root = source.dobj.document.get('root', Y.XmlText);
    const anchor = Y.createRelativePositionFromTypeIndex(root, 1);
    const snapshot = await source.dobj.snapshotForDuplicate();
    const target = await start(openDoc());
    await target.dobj.createFromSnapshot({ folderId: 'target', ownerId: 'other', title: 'Original copy' }, snapshot.state);
    expect(await target.dobj.exportMarkdown()).toBe(await source.dobj.exportMarkdown());
    expect(blockTypes(target.dobj.document)).toEqual(blockTypes(source.dobj.document));
    expect(Y.createAbsolutePositionFromRelativePosition(anchor, target.dobj.document)?.index).toBe(1);
    // Comments stay with the source, as moss's duplicate drops them (comments-docdo.test.ts covers the records).
    expect(target.dobj.document.getMap('comments').size).toBe(0);
    expect(source.dobj.document.getText('title').toString()).toBe('Original');
    expect(target.dobj.document.getText('title').toString()).toBe('Original copy');
    await target.dobj.createFromSnapshot({ folderId: 'target', ownerId: 'other' }, snapshot.state);
    const woken = await start(wake(target));
    expect(await woken.dobj.exportMarkdown()).toBe(await source.dobj.exportMarkdown());
    writeFrontmatterKey(woken.dobj.document, 'tag', 'independent', 'test');
    expect(readFrontmatter(source.dobj.document)).toEqual({ tag: 'keep' });
  });

  it('replays legacy YAML into the map, persists its upgrade, and exports after a second wake', async () => {
    const legacy = await start(openDoc());
    await legacy.dobj.create({ folderId: 'folder', ownerId: 'owner', title: 'Old note', markdown: MARKDOWN });
    // The pre-map server's persisted wire shape, including its fenced YAML and CRLFs, written by a peer: create's
    // in-place export already read the field here as a map.
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(legacy.dobj.document));
    peer.getText('frontmatter').insert(0, '---\r\nstatus: draft\r\ntags: [keep, both]\r\n---\r\n');
    Y.applyUpdate(legacy.dobj.document, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(legacy.dobj.document)));
    peer.destroy();
    await legacy.dobj.onSave();
    const restored = await start(wake(legacy));
    expect(readFrontmatter(restored.dobj.document)).toEqual({ status: 'draft', tags: ['keep', 'both'] });
    writeFrontmatterKey(restored.dobj.document, 'status', undefined, 'test');
    await restored.dobj.onSave();
    const again = await start(wake(restored));
    expect(readFrontmatter(again.dobj.document)).toEqual({ tags: ['keep', 'both'] });
    expect(await again.dobj.exportMarkdown()).toBe(`---\ntags:\n  - keep\n  - both\n---\n${exportMarkdown(importMarkdown(MARKDOWN))}`);
    expect(again.dobj.document.getText('title').toString()).toBe('Old note');
  });

  it('refuses an import past the state cap and keeps the seed', async () => {
    class SmallDoc extends DocDO {
      static override limits = { ...DocDO.limits, stateCapBytes: 4 * 1024 };
    }
    const opened = await start(openDoc(new Backing(), SmallDoc as never));
    await expect(opened.dobj.create({ folderId: 'folder-1', ownerId: 'user-1', markdown: 'word '.repeat(4_000) })).rejects.toThrow('doc-cap');
    expect(blockTypes(opened.dobj.document)).toEqual(['paragraph']);
    expect((await opened.dobj.exportMarkdown()).trim()).toBe('');
  });

  it('counts imported frontmatter in admission and refuses the entire file together', async () => {
    class SmallDoc extends DocDO {
      static override limits = { ...DocDO.limits, stateCapBytes: 4 * 1024 };
    }
    const opened = await start(openDoc(new Backing(), SmallDoc as never));
    const before = Y.encodeStateAsUpdate(opened.dobj.document);
    const markdown = `---\nlarge: ${'x'.repeat(5_000)}\n---\n\nSmall body`;
    await expect(opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown })).rejects.toThrow('doc-cap');
    expect(Y.encodeStateAsUpdate(opened.dobj.document)).toEqual(before);
  });

  // YAML aliases share one parsed node: 400 bytes naming 262,144 leaves, and anchors that name themselves.
  const aliasBomb = ['l0: &l0 [1, 1, 1, 1]', ...Array.from({ length: 9 }, (_, i) => `l${i + 1}: &l${i + 1} [${Array(4).fill(`*l${i}`).join(', ')}]`)].join('\n');
  // 98 KB naming 8,192 copies of one 64 KB string (512 MB), as a value and as a flow-sequence key js-yaml joins in load.
  const longString = `blob: &b ${'x'.repeat(65_536)}`;
  const aliases = Array(8_192).fill('*b').join(', ');
  it.each([
    ['an exponential alias graph', aliasBomb],
    ['a self-referencing sequence', 'self: &s [*s]'],
    ['a self-referencing mapping', 'map: &m {k: *m}'],
    ['8,192 aliases of one 64 KB string', `${longString}\ncopies: [${aliases}]`],
    ['a flow-sequence key of 8,192 aliases of one 64 KB string', `${longString}\n? [${aliases}]\n: v`],
  ])(
    'refuses frontmatter of %s promptly as doc-cap and writes nothing', { timeout: 20_000 }, async (_, yaml) => {
      const opened = await start(openDoc());
      const before = Y.encodeStateAsUpdate(opened.dobj.document);
      const started = clock();
      await expect(opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown: `---\n${yaml}\n---\n\nBody` })).rejects.toThrow('doc-cap');
      expect(clock() - started).toBeLessThan(2_000);
      expect(Y.encodeStateAsUpdate(opened.dobj.document)).toEqual(before);
      expect(readFrontmatter(opened.dobj.document)).toBeNull();
      // Nothing was recorded as created: an ordinary create still lands.
      await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown: 'Body' });
      expect(await opened.dobj.exportMarkdown()).toBe(exportMarkdown(importMarkdown('Body')));
    });

  it('imports benign aliases and dates in frontmatter unchanged', async () => {
    const opened = await start(openDoc());
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown: '---\nbase: &b {x: 1, tags: [a, b]}\ncopy: *b\ndue: 2026-11-01\n---\nBody' });
    const base = { x: 1, tags: ['a', 'b'] };
    expect(readFrontmatter(opened.dobj.document)).toEqual({ base, copy: base, due: '2026-11-01' });
  });
});

describe('frontmatter at scale', () => {
  // A server import or an editor's push of many flat keys is admitted or refused in time linear in the keys: for
  // 4x the keys, well under the 16x a quadratic step would cost.
  const flat = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${String(i).padStart(6, '0')}`, 0]));
  const capped = (bytes: number) => class extends DocDO {
    static override limits = { ...DocDO.limits, stateCapBytes: bytes };
  };
  /** The encoded state of `count` flat keys alone; a cap a little above it fits them, a little below refuses them. */
  function stateOf(count: number): number {
    const doc = new Y.Doc();
    updateFrontmatter(doc, null, flat(count), 'measure');
    const bytes = Y.encodeStateAsUpdate(doc).byteLength;
    doc.destroy();
    return bytes;
  }

  async function imported(count: number, cap: number): Promise<{ ms: number; refused: boolean }> {
    const opened = await start(openDoc(new Backing(), capped(cap) as never));
    const markdown = `---\n${Object.keys(flat(count)).map((key) => `${key}: 0`).join('\n')}\n---\n\nBody`;
    let refused = false;
    const started = clock();
    try {
      await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown });
    } catch (error) {
      expect(String(error)).toContain('doc-cap');
      refused = true;
    }
    const ms = clock() - started;
    expect(Object.keys(readFrontmatter(opened.dobj.document) ?? {})).toHaveLength(refused ? 0 : count);
    return { ms, refused };
  }

  async function pushed(count: number, cap: number): Promise<{ ms: number; refused: boolean }> {
    const opened = openDoc(new Backing(), capped(cap) as never);
    const editor = await editorOn(opened);
    const started = clock();
    updateFrontmatter(editor.doc, readFrontmatter(editor.doc), flat(count), 'test');
    await editor.flush();
    const ms = clock() - started;
    const refused = editor.events.some((event) => event.t === 'write-refused' && event.reason === 'doc-cap');
    expect(Object.keys(readFrontmatter(opened.dobj.document) ?? {})).toHaveLength(refused ? 0 : count);
    return { ms, refused };
  }

  it.each([
    ['imports', imported, 1.25, false],
    ['refuses an import of', imported, 0.9, true],
    ['admits a push of', pushed, 1.25, false],
    ['refuses a push of', pushed, 0.9, true],
  ] as const)('%s tens of thousands of flat keys near the state cap in time linear in the keys', { timeout: 600_000 }, async (_, run, factor, refused) => {
    await run(2_000, Math.round(stateOf(2_000) * factor));
    const small = await run(8_000, Math.round(stateOf(8_000) * factor));
    const large = await run(32_000, Math.round(stateOf(32_000) * factor));
    expect([small.refused, large.refused]).toEqual([refused, refused]);
    expect(large.ms, `8,000 keys took ${small.ms.toFixed(0)} ms, 32,000 took ${large.ms.toFixed(0)} ms`).toBeLessThanOrEqual(7 * small.ms + 250);
  });
});

describe('persistence', () => {
  it('chunks compacted state at 1.5 MB', async () => {
    const opened = openDoc();
    const editor = await editorOn(opened);
    await typeTitle(editor, 'a'.repeat(3_300_000));
    const chunks = opened.backing.query<{ idx: number; n: number }>('SELECT idx, length(data) AS n FROM ystate ORDER BY idx');
    const state = Y.encodeStateAsUpdate(opened.dobj.document).byteLength;
    expect(chunks.length).toBe(Math.ceil(state / CHUNK));
    expect(chunks.slice(0, -1).every((c) => c.n === CHUNK)).toBe(true);
    expect(chunks.reduce((sum, c) => sum + c.n, 0)).toBe(state);
    expect(chunks.map((c) => c.idx)).toEqual(chunks.map((_, i) => i));
  });

  it('replays the state chunks, then the update log in order, before it answers any frame', async () => {
    const opened = openDoc();
    const editor = await editorOn(opened);
    await typeTitle(editor, 'b'.repeat(3_300_000));
    await typeTitle(editor, ' tail-1');
    await typeTitle(editor, ' tail-2');
    const stored = counts(opened.backing);
    expect(stored.state, 'compacted state spans several chunks').toBeGreaterThan(1);
    expect(stored.updates, 'later writes stay in the log').toBe(2);
    const sv = Y.encodeStateVector(opened.dobj.document);
    const text = opened.dobj.document.getText('title').toString();

    const woken = wake(opened);
    const fresh = await connect(woken, { role: 'viewer' });
    await fresh.hello();
    expect(fresh.doc.getText('title').toString(), 'the first frame after a wake sees the whole doc').toBe(text);
    expect(Y.encodeStateVector(woken.dobj.document)).toEqual(sv);
    expect(counts(woken.backing), 'replay re-persists nothing').toEqual(stored);
  });

  it('keeps RelativePositions valid through compaction and a wake', async () => {
    const opened = openDoc();
    const editor = await editorOn(opened);
    await typeTitle(editor, 'hello world');
    const title = editor.doc.getText('title');
    const anchor = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(title, 6));
    for (let i = 0; i < 520; i += 1) {
      await typeTitle(editor, 'x', 0);
      vi.advanceTimersByTime(20);
    }
    await typeTitle(editor, '!');
    const stored = counts(opened.backing);
    expect(stored.state, 'compaction ran').toBeGreaterThan(0);
    expect(stored.updates).toBeLessThan(520);

    const woken = await start(wake(opened));
    const live = woken.dobj.document.getText('title');
    const position = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(anchor), woken.dobj.document);
    expect(position?.type).toBe(live);
    expect(position?.index).toBe(526);
    expect(live.toString().slice(position?.index)).toBe('world!');
  });
});

describe('admission and the write classifier', () => {
  async function sharedDoc() {
    const opened = openDoc();
    const editor = await editorOn(opened);
    await typeTitle(editor, 'shared');
    const viewer = await connect(opened, { role: 'viewer' });
    await viewer.hello();
    return { opened, editor, viewer };
  }

  it("accepts a viewer's connect and post-wake step 2 frames silently", async () => {
    const { opened, editor, viewer } = await sharedDoc();
    expect(viewer.doc.getText('title').toString()).toBe('shared');
    expect(viewer.closed).toBeNull();
    expect(viewer.events).toEqual([]);
    const stored = counts(opened.backing);
    const sv = Y.encodeStateVector(opened.dobj.document);

    const woken = wake(opened);
    viewer.opened = woken;
    editor.opened = woken;
    // The viewer's periodic step 1 wakes the DO, which replays and sends every socket a step 1; the viewer's
    // provider answers with a step 2.
    await viewer.hello();
    expect(viewer.closed).toBeNull();
    expect(viewer.events).toEqual([]);
    expect(Y.encodeStateVector(woken.dobj.document)).toEqual(sv);
    expect(counts(woken.backing)).toEqual(stored);
  });

  it('refuses a viewer frame that would change the doc, out loud, and closes 4403', async () => {
    const { opened, viewer } = await sharedDoc();
    const stored = counts(opened.backing);
    await typeTitle(viewer, 'sneaky ', 0);
    expect(viewer.events).toEqual([{ t: 'write-refused', reason: 'role' }]);
    expect(viewer.closed?.code).toBe(CLOSE.revoked);
    expect(opened.dobj.document.getText('title').toString()).toBe('shared');
    expect(counts(opened.backing)).toEqual(stored);
  });

  it('refuses a viewer frame that only deletes', async () => {
    const { opened, viewer } = await sharedDoc();
    viewer.doc.getText('title').delete(0, 1);
    await viewer.flush();
    expect(viewer.events).toEqual([{ t: 'write-refused', reason: 'role' }]);
    expect(viewer.closed?.code).toBe(CLOSE.revoked);
    expect(opened.dobj.document.getText('title').toString()).toBe('shared');
  });

  it("lands an editor's writes and acks them once per 250 ms", async () => {
    const { opened, editor } = await sharedDoc();
    const before = counts(opened.backing).updates;
    await typeTitle(editor, ' one');
    await typeTitle(editor, ' two');
    expect(opened.dobj.document.getText('title').toString()).toBe('shared one two');
    expect(counts(opened.backing).updates).toBe(before + 2);
    expect(editor.events.filter((e) => e.t === 'ack')).toEqual([]);
    vi.advanceTimersByTime(250);
    await editor.pump();
    const acks = editor.events.filter((e) => e.t === 'ack');
    expect(acks).toHaveLength(1);
    const acked = Y.decodeStateVector(base64ToBytes(acks[0].t === 'ack' ? acks[0].sv : ''));
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(editor.doc))) {
      expect(acked.get(client) ?? 0).toBeGreaterThanOrEqual(clock);
    }
  });

  it("acks a reconnecting editor's step 2 even when the doc already holds it, so an ack lost with its socket comes back", async () => {
    const { opened, editor } = await sharedDoc();
    vi.advanceTimersByTime(250);
    await typeTitle(editor, ' lost');
    // The socket drops inside the ack window: the DocDO holds the edit, and the drop cancels its ack.
    await editor.drop();
    vi.advanceTimersByTime(250);
    expect(opened.dobj.document.getText('title').toString()).toBe('shared lost');
    const stored = counts(opened.backing);

    // The provider reconnects with the same Y.Doc; its step 2 brings nothing the doc lacks.
    const again = await connect(opened, { role: 'editor' }, editor.doc);
    await again.hello();
    vi.advanceTimersByTime(250);
    await again.pump();
    const acks = again.events.filter((e) => e.t === 'ack');
    expect(acks, 'the reconnect is acked').toHaveLength(1);
    const acked = Y.decodeStateVector(base64ToBytes(acks[0]?.t === 'ack' ? acks[0].sv : ''));
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(editor.doc))) {
      expect(acked.get(client) ?? 0, 'the ack covers the edit whose ack was lost').toBeGreaterThanOrEqual(clock);
    }
    expect(counts(opened.backing), 'an inert step 2 writes nothing').toEqual(stored);
  });

  it('names the deletes it applied in the ack, so a delete never reads as synced before it lands', async () => {
    const { opened, editor } = await sharedDoc();
    vi.advanceTimersByTime(250);
    await editor.pump();
    const local: Uint8Array[] = [];
    editor.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (typeof origin !== 'symbol') local.push(update);
    });
    editor.doc.getText('title').delete(0, 2);
    const deletion = Y.mergeUpdates(local);
    const before = editor.events.filter((e) => e.t === 'ack');
    const earlier = before[before.length - 1];
    if (earlier?.t !== 'ack') throw new Error('no earlier ack');
    // The state vector cannot tell: the earlier ack already "covers" a delete the server has not seen.
    expect(Y.snapshotContainsUpdate(Y.createSnapshot(Y.createDeleteSet(), Y.decodeStateVector(base64ToBytes(earlier.sv))), deletion)).toBe(false);

    await editor.flush();
    expect(opened.dobj.document.getText('title').toString()).toBe('ared');
    vi.advanceTimersByTime(250);
    await editor.pump();
    const acks = editor.events.filter((e) => e.t === 'ack');
    const ack = acks[acks.length - 1];
    expect(acks.length, 'the delete is acked').toBe(before.length + 1);
    if (ack?.t !== 'ack') throw new Error('no ack');
    expect(ack.ds, 'the ack carries the deletes').toEqual(expect.any(String));
    const deleted = Y.decodeSnapshot(base64ToBytes(ack.ds ?? '')).ds;
    expect(Y.snapshotContainsUpdate(Y.createSnapshot(deleted, Y.decodeStateVector(base64ToBytes(ack.sv))), deletion), 'the ack covers the delete').toBe(true);
  });

  it("keeps a socket's ack when a stale socket with the same connection id closes", async () => {
    const opened = await start(openDoc());
    const stale = await connect(opened, { role: 'editor' }, undefined, 'reused-pk');
    await stale.hello();
    const fresh = await connect(opened, { role: 'editor' }, undefined, 'reused-pk');
    await fresh.hello();
    await typeTitle(fresh, 'kept');
    // The stale socket's close finally lands inside the fresh socket's ack window.
    await stale.drop();
    vi.advanceTimersByTime(250);
    await fresh.pump();
    expect(fresh.events.filter((e) => e.t === 'ack'), "the stale close never cancels the fresh socket's ack").toHaveLength(1);
    expect(stale.events.filter((e) => e.t === 'ack'), 'the ack goes to the socket that wrote').toHaveLength(0);
  });

  it('counts the write rate per socket, not per reused connection id', async () => {
    const opened = await start(openDoc());
    const stale = await connect(opened, { role: 'editor' }, undefined, 'reused-rate');
    await stale.hello();
    for (let i = 0; i < 300; i += 1) await typeTitle(stale, 'a');
    expect(stale.closed).toBeNull();
    const fresh = await connect(opened, { role: 'editor' }, undefined, 'reused-rate');
    await fresh.hello();
    await typeTitle(fresh, 'Z');
    expect(fresh.closed, "another socket's writes never count against this one").toBeNull();
    expect(opened.dobj.document.getText('title').toString()).toBe(`${'a'.repeat(300)}Z`);
  });

  it("never acks a viewer's inert step 2", async () => {
    const { viewer } = await sharedDoc();
    await viewer.hello();
    vi.advanceTimersByTime(250);
    await viewer.pump();
    expect(viewer.events).toEqual([]);
  });

  it('closes 4420 past 300 writes in 5 s and does not apply the overflow frame', async () => {
    const opened = openDoc();
    const editor = await editorOn(opened);
    for (let i = 0; i < 300; i += 1) await typeTitle(editor, 'a');
    expect(editor.closed).toBeNull();
    await typeTitle(editor, 'Z');
    expect(editor.closed?.code).toBe(CLOSE.writeRate);
    expect(opened.dobj.document.getText('title').toString()).toBe('a'.repeat(300));
  });

  it('refuses a write past the state cap with doc-cap and closes 4409', async () => {
    class SmallDoc extends DocDO {
      static override limits = { ...DocDO.limits, stateCapBytes: 64 * 1024 };
    }
    const opened = openDoc(new Backing(), SmallDoc as never);
    const editor = await editorOn(opened);
    await typeTitle(editor, 'a'.repeat(32 * 1024));
    expect(editor.closed).toBeNull();
    await typeTitle(editor, 'b'.repeat(40 * 1024));
    expect(editor.events).toContainEqual({ t: 'write-refused', reason: 'doc-cap' });
    expect(editor.closed?.code).toBe(CLOSE.writeRefused);
    expect(opened.dobj.document.getText('title').toString()).toBe('a'.repeat(32 * 1024));
  });

  it('admits each frame of a multi-frame paste on its own (B209, a known limitation): a writer in between leaves its later frames refused with doc-cap after its earlier ones landed, and every peer converges on what landed', async () => {
    const limits = { ...DocDO.limits, stateCapBytes: 1024 * 1024 };
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened = await start(openDoc(new Backing(), Capped as never));
    const ada = await connect(opened, { id: 'ada', role: 'editor' });
    await ada.hello();
    const ben = await connect(opened, { id: 'ben', role: 'editor' });
    await ben.hello();
    await typeTitle(ada, 's'.repeat(16 * 1024));
    await ben.pump();
    // Five frames of 6,000 'a's, measured before any is sent (the client's preflight): the whole paste fits.
    const title = ada.doc.getText('title');
    for (let i = 0; i < 5; i += 1) title.insert(title.length, 'a'.repeat(6_000));
    const frames = ada.drain();
    const w = 20_000;
    limits.stateCapBytes = Y.encodeStateAsUpdate(opened.dobj.document).byteLength + frames.reduce((sum, frame) => sum + frame.byteLength, 0) + Math.floor(w / 2);
    for (const frame of frames.slice(0, 2)) await ada.deliver(frame);
    // Ben's write fits beside what landed, so it lands; the rest of Ada's paste no longer fits beside it.
    await typeTitle(ben, 'w'.repeat(w));
    expect(ben.closed).toBeNull();
    for (const frame of frames.slice(2)) if (ada.socket.readyState === 1) await ada.deliver(frame);
    await ada.pump();
    expect(ada.events).toContainEqual({ t: 'write-refused', reason: 'doc-cap' });
    expect(ada.closed?.code).toBe(CLOSE.writeRefused);
    const held = opened.dobj.document.getText('title').toString();
    const landed = held.split('a').length - 1;
    expect(landed, 'the paste is half committed').toBeGreaterThan(0);
    expect(landed).toBeLessThan(30_000);
    expect(held.split('w').length - 1).toBe(w);
    // The refused tab discards its optimistic state and binds a fresh doc (A§5.1): it and Ben hold what the DocDO holds.
    const again = await connect(opened, { id: 'ada', role: 'editor' });
    await again.hello();
    await ben.pump();
    expect(again.doc.getText('title').toString()).toBe(held);
    expect(ben.doc.getText('title').toString()).toBe(held);
    expect(again.closed).toBeNull();
  });

  it('closes 4401 without a principal and 4429 for a 51st connection', async () => {
    const opened = await start(openDoc());
    const anonymous = await connect(opened, { id: null });
    expect(anonymous.closed?.code).toBe(CLOSE.noPrincipal);
    const held: TestClient[] = [];
    for (let i = 0; i < 50; i += 1) held.push(await connect(opened));
    expect(held.every((c) => c.closed === null)).toBe(true);
    const extra = await connect(opened);
    expect(extra.closed?.code).toBe(CLOSE.connectionLimit);
  });

  it('closes 4402 for an ended session, 4403 for a revoked principal or token, 4410 for a deleted doc', async () => {
    const opened = await start(openDoc());
    const at = Date.now();
    opened.backing.query('INSERT INTO revocations (kind, id, at) VALUES (?, ?, ?)', 'session', 'session-ended', at);
    opened.backing.query('INSERT INTO revocations (kind, id, at) VALUES (?, ?, ?)', 'principal', 'user-revoked', at);
    opened.backing.query('INSERT INTO revocations (kind, id, at) VALUES (?, ?, ?)', 'token', 'token-revoked', at);
    const woken = await start(wake(opened));
    expect((await connect(woken, { session: 'session-ended' })).closed?.code).toBe(CLOSE.sessionEnded);
    expect((await connect(woken, { id: 'user-revoked' })).closed?.code).toBe(CLOSE.revoked);
    const anonymous = { kind: 'anonymous', id: 'anonymous', role: 'viewer', session: null, share: 'token-revoked' } as const;
    expect((await connect(woken, anonymous)).closed?.code).toBe(CLOSE.revoked);
    expect((await connect(woken)).closed).toBeNull();

    woken.backing.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('deleted', '1')");
    const deleted = await start(wake(woken));
    expect((await connect(deleted)).closed?.code).toBe(CLOSE.deleted);
  });
});

describe('RPC', () => {
  it('replays before an RPC reads, while probeInstance runs no onStart', async () => {
    const opened = openDoc();
    const client = await connect(opened, { role: 'editor' });
    const lexical = bindLexical(client.doc);
    await client.hello();
    lexical.type('Persisted body');
    await client.flush();
    const firstProbe = opened.dobj.probeInstance();

    const cold = wake(opened);
    const probe = cold.dobj.probeInstance();
    expect(probe.instanceId).not.toBe(firstProbe.instanceId);
    expect(probe.constructedAt).toBeGreaterThanOrEqual(firstProbe.constructedAt);
    expect(cold.dobj.document.get('root', Y.XmlText).length, 'the probe loads nothing').toBe(0);
    expect((await cold.dobj.exportMarkdown()).trim()).toBe('Persisted body');

    client.opened = cold;
    lexical.type(' and more');
    await client.flush();
    expect((await cold.dobj.exportMarkdown()).trim()).toBe('Persisted body and more');
  });

  it('trash(hold) tells every socket the doc is gone, closes them 4410 and refuses new ones, after a wake too, until the hold settles', async () => {
    const opened = await start(openDoc());
    const editor = await editorOn(opened);
    const viewer = await connect(opened, { role: 'viewer' });
    await viewer.hello();
    await opened.dobj.trash('hold-1');
    await editor.pump();
    await viewer.pump();
    for (const client of [editor, viewer]) {
      expect(client.events).toContainEqual({ t: 'doc-deleted' });
      expect(client.closed?.code).toBe(CLOSE.deleted);
    }
    await opened.dobj.trash('hold-1');
    const woken = await start(wake(opened));
    expect((await connect(woken, { role: 'editor' })).closed?.code, 'a woken doc remembers the hold').toBe(CLOSE.deleted);
  });

  it('trash(hold) inside an ack window sends the waiting ack before doc-deleted, so the window knows its write was kept', async () => {
    const opened = await start(openDoc());
    const editor = await editorOn(opened);
    vi.advanceTimersByTime(250);
    await editor.pump();
    const acks = () => editor.events.filter((e) => e.t === 'ack').length;
    const acksBefore = acks();
    await typeTitle(editor, 'kept in Trash');
    expect(acks(), 'no ack yet: the write waits in its 250 ms window').toBe(acksBefore);
    const before = editor.events.length;
    await opened.dobj.trash('hold-1');
    await editor.pump();
    const heard = editor.events.slice(before).filter((e) => e.t === 'ack' || e.t === 'doc-deleted');
    expect(heard.map((e) => e.t), 'the waiting ack, then the doc is gone').toEqual(['ack', 'doc-deleted']);
    const ack = heard[0];
    const acked = Y.decodeStateVector(base64ToBytes(ack?.t === 'ack' ? ack.sv : ''));
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(editor.doc))) {
      expect(acked.get(client) ?? 0, 'the ack covers the write').toBeGreaterThanOrEqual(clock);
    }
    expect(opened.dobj.document.getText('title').toString()).toBe('kept in Trash');
    expect(editor.closed?.code).toBe(CLOSE.deleted);
  });

  it('settle(hold) applies D1: a committed trash stays closed after a wake, and a restore committed in D1 reopens with the content intact', async () => {
    const d1 = liveness();
    const opened = await start(openDoc());
    const editor = await connect(opened, { role: 'editor' });
    const lexical = bindLexical(editor.doc);
    await editor.hello();
    lexical.type('Kept through the trash');
    await editor.flush();
    await opened.dobj.trash('hold-1');
    d1.deleted = true;
    expect(await opened.dobj.settle('hold-1')).toMatchObject({ deleted: true, open: false });
    const woken = await start(wake(opened));
    expect((await connect(woken, { role: 'editor' })).closed?.code, 'a settled trash is remembered').toBe(CLOSE.deleted);
    d1.deleted = false;
    expect(await woken.dobj.settle()).toMatchObject({ deleted: false, open: true });
    const back = await connect(await start(wake(woken)), { role: 'editor' });
    await back.hello();
    expect(back.closed, 'a restored doc admits its editors').toBeNull();
    expect((await back.opened.dobj.exportMarkdown()).trim()).toBe('Kept through the trash');
  });

  it('a trash whose D1 write failed reopens when its hold settles against the live row; another trash’s hold keeps it closed', async () => {
    const d1 = liveness();
    const opened = await start(openDoc());
    await opened.dobj.trash('hold-1');
    await opened.dobj.trash('hold-2');
    expect(await opened.dobj.settle('hold-1')).toMatchObject({ deleted: false, open: false });
    expect((await connect(opened, { role: 'editor' })).closed?.code, 'hold-2 still closes it').toBe(CLOSE.deleted);
    expect(await opened.dobj.settle(), 'a settle without its hold leaves it').toMatchObject({ deleted: false, open: false });
    expect((await connect(opened, { role: 'editor' })).closed?.code).toBe(CLOSE.deleted);
    await opened.dobj.settle('hold-2');
    const live = await connect(opened, { role: 'editor' });
    await live.hello();
    expect(live.closed).toBeNull();
    expect(d1.reads).toBeGreaterThan(0);
  });

  it('a missed settle heals on the next admission from D1, and fails closed when D1 cannot answer', async () => {
    const d1 = liveness();
    const opened = await start(openDoc());
    await opened.dobj.trash('hold-1');
    d1.deleted = true;
    await opened.dobj.settle('hold-1');
    // The restore committed in D1, but its settle never reached the doc.
    d1.deleted = false;
    d1.fails = true;
    const woken = await start(wake(opened));
    expect((await connect(woken, { role: 'editor' })).closed?.code, 'an unconfirmed doc admits nobody, and says try again').toBe(1013);
    d1.fails = false;
    const healed = await connect(woken, { role: 'editor' });
    await healed.hello();
    expect(healed.closed, 'D1 says live, so the doc reopens').toBeNull();
  });

  it('a hold left unsettled (its route died) settles on the alarm, and stays closed while D1 cannot answer', async () => {
    const d1 = liveness();
    const opened = await start(openDoc());
    await opened.dobj.trash('hold-1');
    expect(opened.backing.alarm, 'the hold schedules its own settle').not.toBeNull();
    d1.fails = true;
    vi.setSystemTime(opened.backing.alarm ?? 0);
    const woken = await start(wake(opened));
    await woken.dobj.alarm();
    expect((await connect(woken, { role: 'editor' })).closed?.code, 'still held').toBe(CLOSE.deleted);
    expect(woken.backing.alarm, 'and it tries again').toBeGreaterThan(Date.now());
    d1.fails = false;
    vi.setSystemTime(woken.backing.alarm ?? 0);
    await woken.dobj.alarm();
    const live = await connect(woken, { role: 'editor' });
    await live.hello();
    expect(live.closed, 'the trash never committed, so the doc reopens').toBeNull();
  });

  // An alarm left behind by the last socket woke the doc after a restart, before anything opened it (j04-hibernation
  // and j00-roundtrip "hibernation not induced", T3.B27).
  it('drops its alarm when the last socket closes with no hold waiting, and keeps a hold\'s', async () => {
    liveness();
    const opened = await start(openDoc());
    const ada = await connect(opened, { id: 'ada', role: 'editor' });
    const ben = await connect(opened, { id: 'ben', role: 'editor' });
    expect(opened.backing.alarm, 'an open socket schedules its close').not.toBeNull();
    await ada.drop();
    expect(opened.backing.alarm, 'one socket is still open').not.toBeNull();
    await ben.drop();
    await vi.waitFor(() => expect(opened.backing.alarm, 'no socket and no hold: nothing is due').toBeNull());

    const held = await connect(opened, { id: 'ada', role: 'editor' });
    await opened.dobj.trash('hold-1');
    await held.drop();
    await Promise.resolve();
    expect(opened.backing.alarm, 'the hold still settles on its alarm').not.toBeNull();
  });

  it("keeps a replacement socket's alarm when a stale socket with the same connection id closes", async () => {
    liveness();
    const opened = await start(openDoc());
    const stale = await connect(opened, { id: 'ada', role: 'editor' }, undefined, 'reused-alarm');
    const fresh = await connect(opened, { id: 'ada', role: 'editor' }, undefined, 'reused-alarm');
    await fresh.hello();
    expect(opened.backing.alarm).not.toBeNull();
    await stale.drop();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(fresh.closed).toBeNull();
    expect(opened.backing.alarm, 'the replacement keeps its access tick and age alarm').not.toBeNull();
  });
});

describe('answers', () => {
  // These notes pass the text limit (A§5.1); they test the answers, not admission.
  class Roomy extends DocDO {
    static override limits = { ...DocDO.limits, textCharCap: Infinity };
  }

  it('answers a step 1 far behind in frames under 256 KiB of whole blocks, updates first and the step 2 last', async () => {
    const opened = await start(openDoc(new Backing(), Roomy as never));
    const writer = await connect(opened, { role: 'editor' });
    const lexical = bindLexical(writer.doc);
    await writer.hello();
    for (let batch = 0; batch < 4; batch += 1) {
      lexical.editor.update(() => {
        for (let i = 0; i < 600; i += 1) $getRoot().append($createParagraphNode().append($createTextNode(`${batch}.${i} ${'x'.repeat(440)}`)));
      }, { discrete: true });
      await writer.flush();
    }
    expect(Y.encodeStateAsUpdate(opened.dobj.document).byteLength, 'the doc is several answer pieces').toBeGreaterThan(1024 * 1024);
    expect(blockTypes(opened.dobj.document).length).toBeGreaterThan(2_400);

    const reader = await connect(opened, { role: 'viewer' });
    const from = reader.socket.sent.length;
    await reader.hello();
    const answer = reader.socket.sent.slice(from).filter((frame): frame is Uint8Array => typeof frame !== 'string' && frame[0] === 0 && frame[1] !== 0);
    expect(answer.length, 'the answer is several frames').toBeGreaterThan(4);
    // A piece ends at the first block boundary past its budget, so it may run a block over.
    expect(Math.max(...answer.map((frame) => frame.byteLength)), 'none is past the piece size by more than a block').toBeLessThanOrEqual(260 * 1024);
    expect(answer.map((frame) => frame[1]), 'updates, then the one step 2').toEqual([...answer.slice(1).map(() => 2), 1]);
    expect(Y.encodeStateVector(reader.doc)).toEqual(Y.encodeStateVector(opened.dobj.document));
    expect(blockTypes(reader.doc)).toEqual(blockTypes(opened.dobj.document));
    expect(reader.closed).toBeNull();
  });

  it('answers a multi-author doc in dependency order: no piece leaves a peer pending where a higher client id builds on a lower one (B212)', async () => {
    const opened = await start(openDoc(new Backing(), Roomy as never));
    const lowDoc = new Y.Doc();
    lowDoc.clientID = 7;
    const low = await connect(opened, { role: 'editor' }, lowDoc);
    const lowLexical = bindLexical(low.doc);
    await low.hello();
    for (let batch = 0; batch < 4; batch += 1) {
      lowLexical.editor.update(() => {
        for (let i = 0; i < 600; i += 1) $getRoot().append($createParagraphNode().append($createTextNode(`${batch}.${i} ${'x'.repeat(440)}`)));
      }, { discrete: true });
      await low.flush();
    }
    // A second author, its client id higher (Yjs encodes higher ids first), inserts between the first's blocks.
    const highDoc = new Y.Doc();
    highDoc.clientID = 0xfffff000;
    const high = await connect(opened, { role: 'editor' }, highDoc);
    const highLexical = bindLexical(high.doc);
    await high.hello();
    highLexical.flush();
    highLexical.editor.update(() => {
      const blocks = $getRoot().getChildren();
      for (let i = 0; i < blocks.length; i += 6) blocks[i].insertAfter($createParagraphNode().append($createTextNode(`high ${i} ${'y'.repeat(300)}`)));
    }, { discrete: true });
    await high.flush();
    expect(high.closed).toBeNull();
    expect(low.closed).toBeNull();

    const reader = await connect(opened, { role: 'viewer' });
    const from = reader.socket.sent.length;
    await reader.deliver(step1(new Y.Doc()));
    const answer = reader.socket.sent.slice(from).filter((frame): frame is Uint8Array => typeof frame !== 'string' && frame[0] === 0 && frame[1] !== 0);
    expect(answer.length, 'the answer is several frames').toBeGreaterThan(4);
    const peer = new Y.Doc();
    for (const [index, frame] of answer.entries()) {
      const decoder = decoding.createDecoder(frame);
      decoding.readVarUint(decoder);
      decoding.readVarUint(decoder);
      Y.applyUpdate(peer, decoding.readVarUint8Array(decoder));
      expect(peer.store.pendingStructs, `piece ${index} of ${answer.length} needs nothing a later piece carries`).toBeNull();
      expect(peer.store.pendingDs, `piece ${index} deletes nothing it lacks`).toBeNull();
    }
    expect(answer.map((frame) => frame[1]), 'updates, then the one step 2').toEqual([...answer.slice(1).map(() => 2), 1]);
    expect(Y.encodeStateVector(peer)).toEqual(Y.encodeStateVector(opened.dobj.document));
    expect(blockTypes(peer)).toEqual(blockTypes(opened.dobj.document));
    expect(peer.get('root', Y.XmlText).toString()).toBe(opened.dobj.document.get('root', Y.XmlText).toString());
  });

  it('answers a step 1 at the 2 MB cap over 2,000 interleaved authors, in dependency order (T3.B28)', async () => {
    const opened = await start(openDoc());
    // A stored state shaped against the ordering: every author waits on one chain that advances a struct at a time.
    Y.applyUpdate(opened.dobj.document, interleavedChains(2_000, 120_000));
    const reader = await connect(opened, { role: 'viewer' });
    const from = reader.socket.sent.length;
    await reader.deliver(step1(new Y.Doc()));
    const answer = reader.socket.sent.slice(from).filter((frame): frame is Uint8Array => typeof frame !== 'string' && frame[0] === 0 && frame[1] !== 0);
    expect(answer.length, 'the answer is several frames').toBeGreaterThan(4);
    expect(answer.map((frame) => frame[1]), 'updates, then the one step 2').toEqual([...answer.slice(1).map(() => 2), 1]);
    const peer = new Y.Doc();
    for (const [index, frame] of answer.entries()) {
      const decoder = decoding.createDecoder(frame);
      decoding.readVarUint(decoder);
      decoding.readVarUint(decoder);
      Y.applyUpdate(peer, decoding.readVarUint8Array(decoder));
      expect(peer.store.pendingStructs, `piece ${index} of ${answer.length} needs nothing a later piece carries`).toBeNull();
    }
    expect(Y.encodeStateVector(peer)).toEqual(Y.encodeStateVector(opened.dobj.document));
    expect(reader.closed).toBeNull();
  });

  describe('the answer budget (T3.S14)', () => {
    const BUDGET = { docs: 4, windowMs: 10_000 };
    class Budgeted extends DocDO {
      static override limits = { ...DocDO.limits, answerBudget: BUDGET };
    }
    const CAP = 3;
    class Capped extends DocDO {
      static override limits = { ...DocDO.limits, answerBudget: BUDGET, anonymousSocketsPerAddress: CAP };
    }
    /** The full-state answers a socket was sent since `from`: each ends in exactly one step 2. */
    const answers = (client: TestClient, from: number) =>
      client.socket.sent.slice(from).filter((frame) => typeof frame !== 'string' && frame[0] === 0 && frame[1] === 1).length;
    const title = (doc: Y.Doc) => doc.getText('title').toString();

    it('bounds the encodes a viewer\'s repeated step 1 frames draw while an editor keeps writing, then answers the latest one', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Budget');
      const viewer = await connect(opened, { role: 'viewer', id: 'viewer-1' });
      await viewer.hello();
      expect(title(viewer.doc), 'a fresh connect converges').toBe('Budget');
      const from = viewer.socket.sent.length;
      const empty = step1(new Y.Doc());
      for (let i = 0; i < 256; i += 1) {
        await viewer.deliver(empty);
        if (i % 32 === 0) await typeTitle(editor, ` ${i}`);
      }
      // The budget, plus the one answer that may run it into debt.
      expect(answers(viewer, from), 'repeated step 1s draw a bounded number of encodes').toBeLessThanOrEqual(BUDGET.docs + 1);
      expect(editor.closed).toBeNull();
      expect(title(opened.dobj.document), 'the editor kept writing').toContain(' 224');
      expect(viewer.closed, 'an over-budget step 1 waits; the socket stays').toBeNull();
      const before = answers(viewer, from);
      await vi.advanceTimersByTimeAsync(BUDGET.windowMs);
      expect(answers(viewer, from) - before, 'the waiting step 1s coalesce into one answer').toBe(1);
      await viewer.pump();
      expect(title(viewer.doc)).toBe(title(opened.dobj.document));
    });

    it('a reconnect past the budget and a resync still converge', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Start');
      const viewer = await connect(opened, { role: 'viewer', id: 'viewer-2' });
      await viewer.hello();
      await typeTitle(editor, ' more');
      // A resync on the same socket: a step 1 within the budget is answered at once.
      await viewer.hello();
      expect(title(viewer.doc), 'a resync converges').toBe('Start more');
      const empty = step1(new Y.Doc());
      for (let i = 0; i < 64; i += 1) await viewer.deliver(empty);
      await viewer.drop();
      await typeTitle(editor, ' again');
      // The same principal, budget spent, on a fresh doc: its step 1 waits for the budget, and is never dropped.
      const back = await connect(opened, { role: 'viewer', id: 'viewer-2' });
      await back.hello();
      await vi.advanceTimersByTimeAsync(BUDGET.windowMs);
      await back.pump();
      expect(back.closed).toBeNull();
      expect(title(back.doc), 'the reconnect converges').toBe('Start more again');
      expect(Y.encodeStateVector(back.doc)).toEqual(Y.encodeStateVector(opened.dobj.document));
    });

    it('anonymous link viewers at different addresses each get their own budget, and their up-to-date resyncs cost little', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Shared by link');
      const anonymous = { kind: 'anonymous', id: 'anonymous', role: 'viewer', session: null, share: 'tok-1' } as const;
      const viewers: TestClient[] = [];
      for (let i = 0; i < 6; i += 1) {
        const viewer = await connect(opened, { ...anonymous, address: `198.51.100.${i + 1}` });
        await viewer.hello();
        viewers.push(viewer);
      }
      // The client's 4 s heartbeat resync: a step 1 from a synced doc, whose answer is only the delete set.
      for (let round = 0; round < 10; round += 1) for (const viewer of viewers) await viewer.hello();
      for (const viewer of viewers) expect(answers(viewer, 0), 'every step 1 answered at once').toBe(11);
      const stranger = await connect(opened, { ...anonymous, address: '203.0.113.9' });
      await stranger.hello();
      expect(title(stranger.doc), 'a new stranger opens the note at once').toBe('Shared by link');
    });

    it('an anonymous viewer reconnecting within the window draws a bounded number of encodes, then converges (T3.B25)', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Reconnect');
      const anonymous = { kind: 'anonymous', id: 'anonymous', role: 'viewer', session: null, share: 'tok-1', address: '198.51.100.7' } as const;
      let encodes = 0;
      for (let i = 0; i < 24; i += 1) {
        const viewer = await connect(opened, anonymous);
        await viewer.hello();
        encodes += answers(viewer, 0);
        await viewer.drop();
      }
      // The budget, plus the one answer that may run it into debt.
      expect(encodes, 'reconnecting does not refill the budget').toBeLessThanOrEqual(BUDGET.docs + 1);
      // An honest viewer's first sync is late, never unanswered, and a resync on it converges.
      const honest = await connect(opened, anonymous);
      await honest.hello();
      await vi.advanceTimersByTimeAsync(BUDGET.windowMs);
      await honest.pump();
      expect(honest.closed).toBeNull();
      expect(title(honest.doc), 'the first sync converges').toBe('Reconnect');
      await typeTitle(editor, ' again');
      await honest.hello();
      expect(title(honest.doc), 'a resync converges').toBe('Reconnect again');
    });

    it('parallel anonymous sockets from one address share one budget, and their number is capped (T3.B25)', async () => {
      const opened = await start(openDoc(new Backing(), Capped as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Parallel');
      const anonymous = { kind: 'anonymous', id: 'anonymous', role: 'viewer', session: null, share: 'tok-1', address: '2001:db8:1:2::/64' } as const;
      const sockets: TestClient[] = [];
      for (let i = 0; i < CAP; i += 1) sockets.push(await connect(opened, anonymous));
      for (const socket of sockets) expect(socket.closed).toBeNull();
      const extra = await connect(opened, anonymous);
      expect(extra.closed?.code, 'past the cap a socket from that link and address is refused').toBe(CLOSE.connectionLimit);
      const empty = step1(new Y.Doc());
      for (let round = 0; round < 4; round += 1) for (const socket of sockets) await socket.deliver(empty);
      const encodes = sockets.reduce((sum, socket) => sum + answers(socket, 0), 0);
      expect(encodes, 'one budget across the sockets').toBeLessThanOrEqual(BUDGET.docs + 1);
      // Another address, and the same address on another link, have budgets and sockets of their own.
      for (const other of [{ ...anonymous, address: '203.0.113.5' }, { ...anonymous, share: 'tok-2' }]) {
        const viewer = await connect(opened, other);
        expect(viewer.closed).toBeNull();
        await viewer.hello();
        expect(title(viewer.doc), 'answered at once').toBe('Parallel');
      }
      // A closed socket frees its place; the budget it spent stays spent.
      await sockets[0].drop();
      const next = await connect(opened, anonymous);
      expect(next.closed).toBeNull();
      await next.hello();
      expect(answers(next, 0), 'still over budget, it waits').toBe(0);
      await vi.advanceTimersByTimeAsync(BUDGET.windowMs);
      await next.pump();
      expect(title(next.doc)).toBe('Parallel');
    });

    it('signed-in readers keep one budget across sockets, uncapped by address (T3.B25)', async () => {
      const opened = await start(openDoc(new Backing(), Capped as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Members');
      const tabs: TestClient[] = [];
      for (let i = 0; i < CAP + 2; i += 1) tabs.push(await connect(opened, { role: 'viewer', id: 'reader-many', address: '198.51.100.8' }));
      for (const tab of tabs) expect(tab.closed).toBeNull();
      const empty = step1(new Y.Doc());
      for (const tab of tabs) await tab.deliver(empty);
      expect(tabs.reduce((sum, tab) => sum + answers(tab, 0), 0), 'one principal, one budget').toBeLessThanOrEqual(BUDGET.docs + 1);
      const other = await connect(opened, { role: 'viewer', id: 'reader-other', address: '198.51.100.8' });
      await other.hello();
      expect(title(other.doc), 'another principal at that address is answered at once').toBe('Members');
    });

    /** Rows of the persisted answer budgets (0 before the table exists). */
    const budgetRows = (backing: Backing) => {
      const tables = backing.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'answer_budgets'");
      return tables.length ? Number(backing.query<{ n: number }>('SELECT COUNT(*) AS n FROM answer_budgets')[0].n) : 0;
    };
    /** A wake with the sockets kept: every client now delivers to the fresh instance. */
    const hibernate = async (opened: Opened, clients: TestClient[]) => {
      const woken = await start(wake(opened));
      for (const client of clients) client.opened = woken;
      return woken;
    };

    it.each([
      ['a signed-in principal', { role: 'viewer', id: 'viewer-wake' }],
      ['an anonymous link and address', { kind: 'anonymous', id: 'anonymous', role: 'viewer', session: null, share: 'tok-1', address: '198.51.100.9' }],
    ] as const)('%s\'s spent budget survives hibernation (T3.B26)', async (_name, who) => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Hibernate');
      const viewer = await connect(opened, who);
      const empty = step1(new Y.Doc());
      for (let i = 0; i < 16; i += 1) await viewer.deliver(empty);
      expect(answers(viewer, 0)).toBeLessThanOrEqual(BUDGET.docs + 1);
      const woken = await hibernate(opened, [editor, viewer]);
      const from = viewer.socket.sent.length;
      await viewer.deliver(empty);
      expect(answers(viewer, from), 'a wake does not refill a spent budget: the step 1 waits').toBe(0);
      await vi.advanceTimersByTimeAsync(BUDGET.windowMs);
      expect(answers(viewer, from), 'answered once the budget refills').toBe(1);
      await viewer.pump();
      expect(title(viewer.doc)).toBe(title(woken.dobj.document));
      expect(viewer.closed).toBeNull();
    });

    it('an honest client with a full budget is answered at once after a wake (T3.B26)', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Honest');
      const viewer = await connect(opened, { role: 'viewer', id: 'viewer-honest' });
      await viewer.hello();
      await hibernate(opened, [editor, viewer]);
      await typeTitle(editor, ' again');
      const from = viewer.socket.sent.length;
      await viewer.hello();
      expect(answers(viewer, from), 'answered with no added delay').toBe(1);
      expect(title(viewer.doc)).toBe('Honest again');
    });

    it('persisted budgets stay bounded across many keys and wakes (T3.B26)', async () => {
      let opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Bounded');
      const empty = step1(new Y.Doc());
      const KEYS = 6;
      const t0 = Date.now();
      for (let round = 0; round < 5; round += 1) {
        const clients: TestClient[] = [editor];
        for (let i = 0; i < KEYS; i += 1) {
          const viewer = await connect(opened, { kind: 'anonymous', id: 'anonymous', role: 'viewer', session: null, share: 'tok-1', address: `198.51.${round}.${i}` });
          for (let j = 0; j < 8; j += 1) await viewer.deliver(empty);
          await viewer.drop();
          clients.push(viewer);
        }
        expect(budgetRows(opened.backing), 'spent budgets are persisted').toBeGreaterThan(0);
        // The editor's own small charges are persisted too.
        expect(budgetRows(opened.backing), 'only budgets spent since they last refilled').toBeLessThanOrEqual(KEYS + 1);
        opened = await hibernate(opened, clients);
        // Every budget refills, with debt to spare. A harness wake resets the fake clock, so set it forward.
        vi.setSystemTime(t0 + (round + 1) * 3 * BUDGET.windowMs);
      }
    });

    it('a signed-in reader\'s visible tabs resyncing up to date stay answered at once', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Tabs');
      const tabs = [await connect(opened, { role: 'viewer', id: 'reader-tabs' }), await connect(opened, { role: 'viewer', id: 'reader-tabs' })];
      for (const tab of tabs) await tab.hello();
      for (let round = 0; round < 16; round += 1) for (const tab of tabs) await tab.hello();
      for (const tab of tabs) expect(answers(tab, 0), 'every resync answered at once').toBe(17);
      await typeTitle(editor, ' more');
      await tabs[0].hello();
      expect(title(tabs[0].doc)).toBe('Tabs more');
    });

    it('a waiting step 1 too large for the socket\'s allowance waits as a fixed-size request: answered whole, its vector not kept', async () => {
      const opened = await start(openDoc(new Backing(), Budgeted as never));
      const editor = await editorOn(opened);
      await typeTitle(editor, 'Kept small');
      const viewer = await connect(opened, { role: 'viewer', id: 'viewer-big' });
      await viewer.hello();
      const empty = step1(new Y.Doc());
      for (let i = 0; i < 8; i += 1) await viewer.deliver(empty);
      const from = viewer.socket.sent.length;
      // Claims every clock the doc holds, padded with clients it has never seen: about 200 KB, under the frame cap.
      const claim = Y.decodeStateVector(Y.encodeStateVector(opened.dobj.document));
      for (let client = 1; client <= 30_000; client += 1) claim.set(2 ** 31 + client, 2 ** 20);
      await viewer.deliver(syncFrame(0, Y.encodeStateVector(claim)));
      expect(answers(viewer, from), 'over budget, it waits').toBe(0);
      await vi.advanceTimersByTimeAsync(BUDGET.windowMs);
      expect(answers(viewer, from)).toBe(1);
      const fresh = new Y.Doc();
      for (const frame of viewer.socket.sent.slice(from)) {
        if (typeof frame === 'string' || frame[0] !== 0 || (frame[1] !== 1 && frame[1] !== 2)) continue;
        const decoder = decoding.createDecoder(frame);
        decoding.readVarUint(decoder);
        decoding.readVarUint(decoder);
        Y.applyUpdate(fresh, decoding.readVarUint8Array(decoder));
      }
      expect(title(fresh), 'the vector was not kept, so the answer is the whole state').toBe('Kept small');
      expect(viewer.closed).toBeNull();
    });
  });
});

describe('lean layout (A§10.11)', () => {
  const block = (doc: Y.Doc) => (doc.get('root', Y.XmlText).toDelta() as { insert: unknown }[])[0]!.insert as Y.XmlText;
  const PLAIN = { __type: 'paragraph', __indent: 0, __format: 0 };

  it("writes a node class's default back when a client on the earlier binding deletes a key, as its undo of a first write does", async () => {
    const opened = await start(openDoc());
    const ben = await editorOn(opened);
    const ada = await editorOn(opened);
    expect(block(ben.doc).getAttributes(), "the seed stores the paragraph's type alone").toEqual({ __type: 'paragraph' });
    block(ben.doc).setAttribute('__indent', 1);
    block(ben.doc).setAttribute('__format', 2);
    await ben.flush();
    block(ben.doc).removeAttribute('__indent');
    block(ben.doc).removeAttribute('__format');
    await ben.flush();
    await ada.pump();
    for (const [who, doc] of [['the server', opened.dobj.document], ['Ben', ben.doc], ['Ada', ada.doc]] as const) {
      expect(block(doc).getAttributes(), `${who} holds the defaults, not empty keys`).toEqual(PLAIN);
    }
    const woken = await start(wake(opened));
    expect(block(woken.dobj.document).getAttributes(), 'the defaults are persisted').toEqual(PLAIN);
  });
});

// T3.B33: a body property a client frame writes with the wrong type for its class default (or a non-finite number) is
// put back to the default, counted with the frame against the limits, never over a concurrent valid write.
describe('wrong-typed body properties (A§10.11)', () => {
  const block = (doc: Y.Doc, at = 0) => (doc.get('root', Y.XmlText).toDelta() as { insert: unknown }[])[at]!.insert as Y.XmlText;
  const structsOf = (doc: Y.Doc) => [...doc.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);
  const refused = (client: TestClient) => client.events.filter((event) => event.t === 'write-refused');

  function capped(caps: Partial<DocLimits>): { Doc: typeof DocDO; limits: DocLimits } {
    const limits = { ...DocDO.limits, ...caps } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    return { Doc: Capped, limits };
  }

  /** `count` more paragraphs, each with `attributes`, written by `client` in one frame. */
  async function paragraphs(client: TestClient, count: number, attributes: Record<string, unknown> = {}): Promise<void> {
    const root = client.doc.get('root', Y.XmlText);
    client.doc.transact(() => {
      for (let i = 0; i < count; i += 1) {
        const paragraph = new Y.XmlText();
        root.insertEmbed(root.length, paragraph);
        paragraph.setAttribute('__type', 'paragraph');
        for (const [key, value] of Object.entries(attributes)) paragraph.setAttribute(key, value as never);
      }
    });
    await client.flush();
  }

  /** Sets `key` on the first `count` paragraphs of `client`'s doc, in one transaction. */
  function setOn(client: TestClient, key: string, value: unknown, count = Number.POSITIVE_INFINITY): void {
    const blocks = (client.doc.get('root', Y.XmlText).toDelta() as { insert: Y.XmlText }[]).slice(0, count);
    client.doc.transact(() => {
      for (const op of blocks) op.insert.setAttribute(key, value as never);
    });
  }

  it.each([
    ['__indent', Number.NaN, 0],
    ['__format', 'x', 0],
    ['__style', 7, ''],
    ['__indent', Number.POSITIVE_INFINITY, 0],
  ] as const)('a client frame writing %s %s is put back to the default, and every peer reads it', async (key, wrong, fallback) => {
    const opened = await start(openDoc());
    const ben = await editorOn(opened);
    const ada = await editorOn(opened);
    block(ben.doc).setAttribute(key, wrong as never);
    await ben.flush();
    await ada.pump();
    for (const [who, doc] of [['the server', opened.dobj.document], ['Ben', ben.doc], ['Ada', ada.doc]] as const) {
      expect(block(doc).getAttribute(key), `${who} holds the default`).toBe(fallback);
    }
    expect(ben.closed, 'the writer stays connected').toBeNull();
    const woken = await start(wake(opened));
    expect(block(woken.dobj.document).getAttribute(key), 'the default is persisted').toBe(fallback);
  });

  it('leaves a valid write, a key whose default is null, and `__type` alone, writing nothing', async () => {
    const opened = await start(openDoc());
    const ben = await editorOn(opened);
    const values = { __indent: 2, __format: 1, __style: 'color: red', __dir: 5 };
    for (const [key, value] of Object.entries(values)) block(ben.doc).setAttribute(key, value as never);
    await ben.flush();
    expect(block(opened.dobj.document).getAttributes()).toEqual({ __type: 'paragraph', ...values });
    expect(Y.encodeStateVector(opened.dobj.document), 'the server wrote nothing of its own').toEqual(Y.encodeStateVector(ben.doc));
  });

  for (const repair of ['a wrong-typed value', 'an emptied key'] as const) {
    for (const [order, id] of [['lower', 1], ['higher', 2 ** 32 - 2]] as const) {
      it(`a peer's concurrent valid write survives the repair of ${repair} on every peer, its client id ${order}`, async () => {
        const opened = await start(openDoc());
        const ben = await editorOn(opened);
        const adaDoc = new Y.Doc();
        adaDoc.clientID = id;
        const ada = await connect(opened, { role: 'editor' }, adaDoc);
        await ada.hello();
        if (repair === 'an emptied key') {
          block(ben.doc).setAttribute('__indent', 1 as never);
          await ben.flush();
          await ada.pump();
          block(ben.doc).removeAttribute('__indent');
        } else {
          block(ben.doc).setAttribute('__indent', Number.NaN as never);
        }
        // Ada has Ben's write, and not yet the server's repair, when she indents.
        const bens = Y.encodeStateAsUpdate(ben.doc, Y.encodeStateVector(ada.doc));
        await ben.flush();
        expect(block(opened.dobj.document).getAttribute('__indent'), 'the server repaired it').toBe(0);
        Y.applyUpdate(ada.doc, bens);
        ada.drain();
        block(ada.doc).setAttribute('__indent', 2 as never);
        await ada.flush();
        await ben.pump();
        for (const [who, doc] of [['the server', opened.dobj.document], ['Ben', ben.doc], ['Ada', ada.doc]] as const) {
          expect(block(doc).getAttribute('__indent'), `${who} holds Ada's write`).toBe(2);
        }
      });
    }
  }

  it('a repair runs only while the key still holds the value it repairs', () => {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlText();
    doc.transact(() => {
      doc.get('root', Y.XmlText).insertEmbed(0, paragraph);
      paragraph.setAttribute('__type', 'paragraph');
    }, 'seed');
    const detach = keepLeanKeys(doc, serverLeanDefaults(), 'lean-keys', (origin) => origin === 'peer');
    // Another write lands after the peer's and before the repair would run.
    doc.on('afterTransaction', (transaction: Y.Transaction) => {
      if (transaction.origin === 'peer') doc.transact(() => paragraph.setAttribute('__indent', 3 as never), 'other');
    });
    doc.transact(() => paragraph.setAttribute('__indent', Number.NaN as never), 'peer');
    expect(paragraph.getAttribute('__indent')).toBe(3);
    detach();
    doc.destroy();
  });

  it('a small frame emptying many keys on a note near its state cap is refused whole when its repair would pass the cap', async () => {
    const { Doc, limits } = capped({});
    const opened = await start(openDoc(new Backing(), Doc as never));
    const ben = await editorOn(opened);
    const ada = await editorOn(opened);
    await paragraphs(ben, 400, { __indent: 1 });
    await ada.pump();
    const root = ben.doc.get('root', Y.XmlText);
    const before = Y.encodeStateVector(ben.doc);
    ben.doc.transact(() => {
      for (const op of root.toDelta() as { insert: Y.XmlText }[]) op.insert.removeAttribute('__indent');
    });
    // What the note would hold once the frame and its repair landed.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(opened.dobj.document));
    const detach = keepLeanKeys(copy, serverLeanDefaults(), 'lean-keys', (origin) => origin === 'frame');
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ben.doc, before), 'frame');
    detach();
    expect(block(copy, 399).getAttribute('__indent'), 'the copy holds the repair').toBe(0);
    const after = Y.encodeStateAsUpdate(copy).byteLength;
    const stored = Y.encodeStateAsUpdate(opened.dobj.document);
    expect(after, 'the repair adds bytes').toBeGreaterThan(stored.byteLength);
    limits.stateCapBytes = after - 1;
    await ben.flush();
    expect(refused(ben)).toContainEqual({ t: 'write-refused', reason: 'doc-cap' });
    expect(ben.closed?.code).toBe(CLOSE.writeRefused);
    expect(Y.encodeStateAsUpdate(opened.dobj.document), 'the server keeps what it had').toEqual(stored);
    expect(stored.byteLength, 'and stays within the cap').toBeLessThanOrEqual(limits.stateCapBytes);
    await ada.pump();
    expect(block(ada.doc, 399).getAttribute('__indent'), 'the peer keeps what it had').toBe(1);
  });

  it('a frame whose repair would pass the structure limit is refused whole; within it, it lands repaired', async () => {
    const { Doc, limits } = capped({ structHeadroom: 0 });
    const opened = await start(openDoc(new Backing(), Doc as never));
    const ben = await editorOn(opened);
    await paragraphs(ben, 199, { __indent: 1 });
    setOn(ben, '__indent', 1, 1);
    await ben.flush();
    const now = structsOf(opened.dobj.document);
    // The frame adds a struct per paragraph and its repair another: room for the frame alone.
    limits.structCap = now + 300;
    setOn(ben, '__indent', Number.NaN);
    await ben.flush();
    expect(refused(ben)).toContainEqual({ t: 'write-refused', reason: 'doc-cap', limit: 'structure' });
    expect(structsOf(opened.dobj.document), 'the server keeps what it had').toBe(now);
    expect(block(opened.dobj.document, 199).getAttribute('__indent')).toBe(1);

    limits.structCap = now + 400;
    const carl = await editorOn(opened);
    setOn(carl, '__indent', Number.NaN);
    await carl.flush();
    expect(carl.closed).toBeNull();
    expect(block(carl.doc, 199).getAttribute('__indent'), 'repaired on the writer').toBe(0);
    expect(structsOf(opened.dobj.document)).toBeLessThanOrEqual(limits.structCap);
  });

  it('repairs per frame are bounded: past the bound the frame is refused whole', async () => {
    const { Doc } = capped({ repairsPerFrame: 3 });
    const opened = await start(openDoc(new Backing(), Doc as never));
    const ben = await editorOn(opened);
    await paragraphs(ben, 3);
    setOn(ben, '__indent', Number.NaN, 3);
    await ben.flush();
    expect(ben.closed, 'three repairs land').toBeNull();
    expect(block(opened.dobj.document, 2).getAttribute('__indent')).toBe(0);
    const carl = await editorOn(opened);
    setOn(carl, '__indent', Number.NaN, 4);
    await carl.flush();
    expect(refused(carl)).toContainEqual({ t: 'write-refused', reason: 'doc-cap', limit: 'structure' });
    expect(block(opened.dobj.document, 3).getAttribute('__indent'), 'none of the frame applied').toBeUndefined();
  });

  it('costs the same on a small note and on a note near its limits (steps, not wall time)', async () => {
    const steps = async (extra: number): Promise<number> => {
      const { Doc, limits } = capped({ structHeadroom: 0 });
      const opened = await start(openDoc(new Backing(), Doc as never));
      const ben = await editorOn(opened);
      if (extra) await paragraphs(ben, extra, { __indent: 1 });
      limits.structCap = structsOf(opened.dobj.document) + 4;
      const from = repairWork.steps;
      block(ben.doc).setAttribute('__indent', Number.NaN as never);
      await ben.flush();
      expect(block(opened.dobj.document).getAttribute('__indent')).toBe(0);
      return repairWork.steps - from;
    };
    const small = await steps(0);
    expect(small).toBeGreaterThan(0);
    expect(await steps(20_000)).toBe(small);
  });
});

describe("the window's struct floor (T9.63)", () => {
  it('a client with the body undo stack never counts a struct floor above the DocDO\'s count, and counts its text exactly', async () => {
    let opened = await start(openDoc());
    const ada = await LiveClient.open(opened, { id: 'ada' });
    const text = new TextCount(ada.doc);
    const steps: string[] = [];
    const check = async (step: string): Promise<void> => {
      await syncAll(ada);
      const size = await opened.dobj.noteSize();
      steps.push(step);
      expect(structFloor(ada.doc), `${step}: the floor is at or under the DocDO's structs`).toBeLessThanOrEqual(size.structs);
      expect(size.chars, `${step}: the DocDO counts the client's text`).toBe(text.chars);
    };
    let typed = '';
    /** Removes `count` characters at `at` of the typed line and inserts `insert` there, as one undo step. */
    const splice = (at: number, count: number, insert = ''): void => {
      ada.editor.update(() => {
        // Found by its key, as the line's text changes under the edits.
        const line = $getNodeByKey(typed);
        if (!$isElementNode(line)) throw new Error('no typed line');
        // The run holding offset `at` (typing and undo can leave the line in several runs).
        let offset = at;
        for (const run of line.getAllTextNodes()) {
          const size = run.getTextContentSize();
          if (offset <= size && (offset + count <= size || run === line.getAllTextNodes().at(-1))) {
            run.spliceText(offset, Math.min(count, size - offset), insert);
            return;
          }
          offset -= size;
        }
        throw new Error(`no run at ${at}`);
      }, { discrete: true });
      ada.undo.stopCapturing();
    };
    try {
      ada.insertParagraph('Typing line.');
      ada.insertParagraph('A second line to delete.');
      ada.undo.stopCapturing();
      typed = ada.editor.getEditorState().read(() => $getRoot().getChildren().find((node) => node.getTextContent() === 'Typing line.')?.getKey() ?? '');
      await check('opened');
      for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
        ada.appendToParagraph('Typing', letter);
        ada.undo.stopCapturing();
      }
      await check('typed at the end');
      for (const at of [13, 19, 25, 30]) splice(at, 0, 'xy');
      await check('typed in the middle');
      for (const at of [30, 24, 18, 13]) splice(at, 1);
      splice(20, 6);
      await check('deleted');
      for (let undo = 0; undo < 7; undo += 1) ada.undo.undo();
      await check('undone');
      for (let redo = 0; redo < 4; redo += 1) ada.undo.redo();
      await check('redone');
      splice(15, 3, 'replaced');
      ada.undo.undo();
      ada.undo.redo();
      ada.undo.undo();
      await check('replaced, undone, redone and undone');
      ada.editor.update(() => {
        $getRoot().getChildren().find((node) => node.getTextContent() === 'A second line to delete.')?.remove();
      }, { discrete: true });
      ada.undo.stopCapturing();
      await check('a line deleted');
      ada.undo.undo();
      await check('the deleted line undone');
      opened = await start(wake(opened));
      await ada.reconnect(opened);
      await check('after a wake');
      for (const letter of 'more') {
        ada.appendToParagraph('Typing', letter);
        ada.undo.stopCapturing();
      }
      ada.undo.undo();
      ada.undo.undo();
      await check('typed, then undone, after the wake');
      expect(steps).toHaveLength(11);
    } finally {
      text.dispose();
      ada.dispose();
    }
  });
});
