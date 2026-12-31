// A push against the note as it is lands whole (A§17): a section moved, the note rewritten, most of it deleted. The
// note as it was is kept as a version first, and a comment whose words moved or went stays readable, orphaned. A push
// that merges with edits made since its base keeps the degenerate guard. Every push and create carries an op id: sent
// again under it, the stored answer comes back and nothing lands twice; a create that stopped part way says so, and
// sent again it is finished.
import { describe, expect, it, vi } from 'vitest';
import { DocDO } from '../../src/doc-do.ts';
import type { ProjectionTarget } from '../../src/doc/projections.ts';
import { sha256Hex } from '../../src/doc/bases.ts';
import { OP_TTL_MS } from '../../src/doc/op-answers.ts';
import { VersionStore } from '../../src/doc/versions.ts';
import { liveUnits, positionItem } from '@moss-multi/core/anchor-frame';
import { captureRestoreBase } from '../../src/restore-base.ts';
import { openDoc, start } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';

const AGENT = { id: 'agent-1', name: 'Scribe' };
const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const section = (head: string, n: number) => `## ${head}\n\n` + Array.from({ length: n }, (_, i) => `${head} paragraph ${i} with some words in it.`).join('\n\n');
const BODY = [
  section('Alpha', 3), '- one item\n- two item\n- three item', section('Bravo', 3), '```js\nconst x = 1;\n```',
  `${section('Charlie', 2)}\n\nCharlie has a %%m:c1:start%%marked phrase%%m:c1:end%% here.`, '| a | b |\n| --- | --- |\n| 1 | 2 |', section('Delta', 3),
].join('\n\n');
const SIDECAR = { c1: { text: 'a comment', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user' } };

async function note(markdown = BODY) {
  const opened = await start(openDoc());
  const created = await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown, comments: SIDECAR });
  const push = async (base: string, newText: string, extra: { opId?: string; suggest?: boolean; who?: string } = {}) => opened.dobj.push({
    newText, baseHash: await sha256Hex(base), baseText: base, force: false, ...(extra.opId ? { opId: extra.opId } : {}), suggest: extra.suggest === true,
    reviewer: { id: extra.who ?? AGENT.id, role: 'editor' }, authorName: AGENT.name,
    actor: { kind: 'agent', principalId: extra.who ?? AGENT.id, sessionId: null, shareToken: null },
  });
  /** Whether a saved version holds exactly `markdown`. */
  const kept = async (markdown: string) => {
    const listed = await opened.dobj.listVersions(OWNER);
    for (const version of 'versions' in listed ? listed.versions : []) {
      const one = await opened.dobj.getVersion({ id: version.id, ...OWNER });
      if ('version' in one && one.version.markdown === markdown) return true;
    }
    return false;
  };
  const comment = async () => {
    const listed = await opened.dobj.listComments(OWNER);
    return 'comments' in listed ? listed.comments.map((c) => ({ text: c.text, status: c.status })) : [];
  };
  return { opened, created, push, kept, comment, now: () => opened.dobj.exportMarkdown() };
}

/** The markdown with the section headed `from` moved to just before the one headed `before`. */
function move(text: string, from: string, before: string): string {
  const start = text.indexOf(`## ${from}`);
  const end = text.indexOf('\n\n## ', start + 3);
  const block = text.slice(start, end < 0 ? text.length : end);
  const rest = text.slice(0, start).replace(/\n\n$/, '') + (end < 0 ? '' : text.slice(end));
  const at = rest.indexOf(`## ${before}`);
  return `${rest.slice(0, at)}${block}\n\n${rest.slice(at)}`;
}

describe('a push against the note as it is lands whole', () => {
  it('moves a section that holds a comment: the note reads as pushed, the note before is a version, the comment moves with it', async () => {
    const doc = await note();
    const next = move(doc.created, 'Charlie', 'Alpha');
    expect(await doc.push(doc.created, next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    expect(await doc.kept(doc.created), 'the note as it was is a version').toBe(true);
    expect(await doc.comment()).toEqual([{ text: 'a comment', status: 'anchored' }]);
  });

  it('a comment in a moved block that was reworded detaches', async () => {
    const doc = await note();
    const next = move(doc.created, 'Charlie', 'Alpha').replace('Charlie has a', 'Charlie now has a');
    expect(await doc.push(doc.created, next)).toMatchObject({ ok: true });
    expect(await doc.now()).toBe(next);
    expect(await doc.comment()).toEqual([{ text: 'a comment', status: 'orphaned' }]);
  });

  it('a section moved past two others, unchanged, keeps its two comments and its picture comment on the same words and picture', async () => {
    const echo = '## Echo\n\nEcho opens on %%m:e1:start%%the first words%%m:e1:end%% here.\n\n%%m:e2:start%%\n![The site](assets/site.png)\n%%m:e2:end%%\n\nEcho closes on %%m:e3:start%%the last words%%m:e3:end%% there.';
    const markdown = [section('Alpha', 2), section('Bravo', 2), echo].join('\n\n');
    const sidecar = Object.fromEntries(['e1', 'e2', 'e3'].map((id) => [id, { ...SIDECAR.c1, text: id }]));
    const opened = await start(openDoc());
    const created = await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown, comments: sidecar });
    const quotes = async () => {
      const listed = await opened.dobj.listComments(OWNER);
      return Object.fromEntries(('comments' in listed ? listed.comments : []).map((c) => [c.text, { status: c.status, quote: c.quote, picture: (c as { picture?: { src: string } }).picture?.src ?? null }]));
    };
    const was = await quotes();
    expect(Object.values(was).every((c) => c.status === 'anchored')).toBe(true);
    const next = move(created, 'Echo', 'Alpha');
    expect(next.indexOf('## Echo')).toBeLessThan(next.indexOf('## Alpha'));
    expect(await opened.dobj.push({ newText: next, baseHash: await sha256Hex(created), baseText: created, force: false, suggest: false, reviewer: { id: 'agent-1', role: 'editor' } })).toMatchObject({ ok: true, failedHunks: [] });
    expect(await opened.dobj.exportMarkdown()).toBe(next);
    expect(await quotes()).toEqual(was);
    expect(was.e2!.picture).toBe('assets/site.png');
  });

  it('moves a section across a code block and a table; a comment elsewhere keeps its place', async () => {
    const doc = await note();
    const next = move(doc.created, 'Delta', 'Bravo');
    expect(await doc.push(doc.created, next)).toMatchObject({ ok: true });
    expect(await doc.now()).toBe(next);
    expect(await doc.kept(doc.created)).toBe(true);
    expect(await doc.comment()).toEqual([{ text: 'a comment', status: 'anchored' }]);
  });

  it('rewrites the whole note, and deletes 90% of it', async () => {
    const rewrite = await note();
    const next = `## Rewritten\n\n${Array.from({ length: 10 }, (_, i) => `Entirely new text ${i}.`).join('\n\n')}`;
    expect(await rewrite.push(rewrite.created, next)).toMatchObject({ ok: true });
    expect(await rewrite.now()).toBe(next);
    expect(await rewrite.kept(rewrite.created)).toBe(true);
    expect(await rewrite.comment()).toEqual([{ text: 'a comment', status: 'orphaned' }]);

    const cut = await note();
    const paragraphs = cut.created.split('\n\n');
    const left = paragraphs.slice(0, Math.round(paragraphs.length * 0.1)).join('\n\n');
    expect(await cut.push(cut.created, left)).toMatchObject({ ok: true });
    expect(await cut.now()).toBe(left);
    expect(await cut.kept(cut.created)).toBe(true);
  });

  it('moves a section nobody touched while another section changed on the server, and keeps the note as it was before the move', async () => {
    const doc = await note();
    const peer = doc.created.replace('Bravo paragraph 1 with', 'Bravo paragraph 1 peer edit with');
    expect(await doc.push(doc.created, peer, { who: 'agent-2' })).toMatchObject({ ok: true });
    const before = await doc.now();
    expect(await doc.push(doc.created, move(doc.created, 'Delta', 'Alpha'))).toMatchObject({ ok: true });
    expect(await doc.now(), 'the move, with the other edit in it').toBe(move(peer, 'Delta', 'Alpha'));
    expect(await doc.kept(before), 'the version holds the note just before the move').toBe(true);
  });

  it('two pairs of paragraphs that swap places never exchange comments: what is not clearly the same block detaches', async () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta'];
    const line = (name: string, k: number) => `${name} project: the %%m:c${k}:start%%budget%%m:c${k}:end%% is approved for spring.`;
    const sidecar = Object.fromEntries(names.map((_, k) => [`c${k}`, { ...SIDECAR.c1, text: names[k]! }]));
    const opened = await start(openDoc());
    const created = await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown: names.map(line).join('\n\n'), comments: sidecar });
    const [a, b, c, d] = created.split('\n\n');
    // The items of the words each comment is on.
    const key = (unit: { item: { id: { client: number; clock: number } }; off: number }) => `${unit.item.id.client}:${unit.item.id.clock + unit.off}`;
    const before = liveUnits(opened.dobj.document);
    const marked = new Map(names.map((name) => {
      const at = before.text.indexOf('budget', before.text.indexOf(name));
      return [name, new Set(before.units.slice(at, at + 'budget'.length).map(key))];
    }));
    const next = [b, a, d, c].join('\n\n');
    expect(await opened.dobj.push({ newText: next, baseHash: await sha256Hex(created), baseText: created, force: false, suggest: false, reviewer: { id: 'agent-1', role: 'editor' } })).toMatchObject({ ok: true });
    expect(await opened.dobj.exportMarkdown()).toBe(next);
    const listed = await opened.dobj.listComments(OWNER);
    const after = liveUnits(opened.dobj.document);
    for (const comment of 'comments' in listed ? listed.comments : []) {
      if (comment.status !== 'anchored') continue;
      // Wherever it is anchored, it is in its own paragraph: never on another paragraph's words.
      const anchor = opened.dobj.document.getMap<{ start: string }>('comments').get(`a:${comment.id}`)!;
      const item = positionItem(anchor.start)!;
      const found = after.units.findIndex((unit) => unit.item.id.client === item.client && unit.item.id.clock + unit.off === item.clock);
      expect(found, `${comment.text}: anchored in the note`).toBeGreaterThanOrEqual(0);
      const start = after.text.lastIndexOf(' project', found);
      expect(after.text.slice(Math.max(0, start - comment.text.length), start), `${comment.text}'s comment`).toBe(comment.text);
    }
    void marked;
  });

  it('keeps the note as it was before anything lands; when that cannot be stored, the push is refused and the note is unchanged', async () => {
    const doc = await note();
    const cut = doc.created.split('\n\n').slice(0, 2).join('\n\n');
    const insert = vi.spyOn(VersionStore.prototype, 'insert').mockImplementation(() => {
      throw new Error('storage is full');
    });
    try {
      expect(await doc.push(doc.created, cut)).toEqual({ ok: false, status: 503, reason: 'unstored' });
      expect(await doc.push(doc.created, move(doc.created, 'Charlie', 'Alpha'))).toEqual({ ok: false, status: 503, reason: 'unstored' });
    } finally {
      insert.mockRestore();
    }
    expect(await doc.now(), 'nothing landed').toBe(doc.created);
    expect(await doc.push(doc.created, cut)).toMatchObject({ ok: true });
    expect(await doc.kept(doc.created)).toBe(true);
  });

  it('the version kept before a move restores it, and a restore never takes away what was typed in a moved block since', async () => {
    const doc = await note();
    const ada = await LiveClient.open(doc.opened, { id: 'ada', role: 'editor' });
    try {
      const moved = move(doc.created, 'Delta', 'Alpha');
      expect(await doc.push(doc.created, moved)).toMatchObject({ ok: true });
      await syncAll(ada);
      await syncAll(ada);
      const listed = await doc.opened.dobj.listVersions(OWNER);
      let id = '';
      for (const version of 'versions' in listed ? listed.versions : []) {
        const one = await doc.opened.dobj.getVersion({ id: version.id, ...OWNER });
        if ('version' in one && one.version.markdown === doc.created) id = version.id;
      }
      expect(id, 'the note before the move is a version').not.toBe('');
      const base = { ...captureRestoreBase(ada.doc, ada.payloads), age: 0 };
      // Words typed into the moved section that the restoring client has not seen: the restore keeps them, or is refused.
      await doc.push(moved, moved.replace('Delta paragraph 1 with', 'Delta paragraph 1 typed since with'), { who: 'agent-2' });
      const refused = await doc.opened.dobj.restoreVersion({ id, reviewer: { id: 'ada', role: 'editor' }, base });
      if (refused.ok) expect(await doc.now()).toContain('typed since');
      else expect(refused).toMatchObject({ ok: false, reason: 'restore-unverified' });
      await syncAll(ada);
      await syncAll(ada);
      const restored = await doc.opened.dobj.restoreVersion({ id, reviewer: { id: 'ada', role: 'editor' }, base: { ...captureRestoreBase(ada.doc, ada.payloads), age: 0 } });
      expect(restored).toMatchObject({ ok: true });
      expect(await doc.now(), 'the blocks are back where they were').toBe(doc.created);
    } finally {
      ada.dispose();
    }
  });

  it('still refuses a push that deletes most of a note edited since its base', async () => {
    const doc = await note();
    await doc.push(doc.created, doc.created.replace('Bravo paragraph 1 with', 'Bravo paragraph 1 peer edit with'), { who: 'agent-2' });
    const edited = await doc.now();
    expect(await doc.push(doc.created, doc.created.split('\n\n').slice(0, 2).join('\n\n'))).toMatchObject({ ok: false, reason: 'degenerate' });
    expect(await doc.now()).toBe(edited);
  });
});

describe('op ids', () => {
  it('answers a push sent again under its op id as it was first answered, and lands it once', async () => {
    const doc = await note();
    const next = doc.created.replace('Alpha paragraph 0', 'Alpha paragraph zero');
    const first = await doc.push(doc.created, next, { opId: 'push-op-0001' });
    expect(first).toMatchObject({ ok: true });
    const later = (await doc.now()).replace('Delta paragraph 2', 'Delta paragraph two');
    await doc.push(await doc.now(), later, { who: 'agent-2' });
    expect(await doc.push(doc.created, next, { opId: 'push-op-0001' })).toEqual(first);
    expect(await doc.now(), 'nothing landed again').toBe(later);
  });

  it('records a suggestion once, however often it is sent', async () => {
    const doc = await note();
    const next = doc.created.replace('Bravo paragraph 2', 'Bravo paragraph two');
    const first = await doc.push(doc.created, next, { opId: 'suggest-op-01', suggest: true });
    expect(first).toMatchObject({ ok: true, suggestionId: expect.any(String) });
    expect(await doc.push(doc.created, next, { opId: 'suggest-op-01', suggest: true })).toEqual(first);
    const open = await doc.opened.dobj.listSuggestions(OWNER as never);
    expect('suggestions' in open ? open.suggestions.length : open, 'one open suggestion').toBe(1);
  });

  it('answers a push that changed nothing as it was, so a resend after later edits never lands it', async () => {
    const doc = await note();
    const next = doc.created.replace('Alpha paragraph 0', 'Alpha paragraph zero');
    const first = await doc.push(doc.created, next, { opId: 'push-op-0010' });
    // Someone undoes it; the push sent again is answered, and the undo stays.
    await doc.push(next, doc.created, { who: 'agent-2' });
    expect(await doc.push(doc.created, next, { opId: 'push-op-0010' })).toEqual(first);
    expect(await doc.now()).toBe(doc.created);
    // A push that changed nothing is answered as it was too.
    const same = await doc.push(doc.created, doc.created, { opId: 'push-op-0011' });
    expect(same).toMatchObject({ ok: true, applied: 0 });
    const later = doc.created.replace('Delta paragraph 2', 'Delta paragraph two');
    await doc.push(doc.created, later, { who: 'agent-2' });
    expect(await doc.push(doc.created, doc.created, { opId: 'push-op-0011' })).toEqual(same);
    expect(await doc.now()).toBe(later);
  });

  it('once an answer has expired, the op id is answered as done and never run again', async () => {
    const doc = await note();
    const next = doc.created.replace('Alpha paragraph 0', 'Alpha paragraph zero');
    expect(await doc.push(doc.created, next, { opId: 'push-op-0020' })).toMatchObject({ ok: true });
    await doc.push(next, doc.created, { who: 'agent-2' });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + OP_TTL_MS + 60_000);
    try {
      expect(await doc.push(doc.created, next, { opId: 'push-op-0020' })).toEqual({ ok: false, status: 409, reason: 'op-done' });
      expect(await doc.now()).toBe(doc.created);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps an answer past a storage row\'s size in pieces, and answers it exactly', async () => {
    const doc = await note(Array.from({ length: 4 }, (_, i) => `Part ${i} ends here.`).join('\n\n'));
    // They change every part; this push writes a long run into the same place of each: every part is a failed hunk the
    // answer holds, and a character JSON writes as six.
    await doc.push(doc.created, Array.from({ length: 4 }, (_, i) => `Part ${i} theirs ends here.`).join('\n\n'), { who: 'agent-2' });
    const mine = Array.from({ length: 4 }, (_, i) => `Part ${i} ${'\u0007'.repeat(100_000)} ends here.`).join('\n\n');
    // Storage refuses a value past a row's limit, as SQLite in a Durable Object does.
    const sql = doc.opened.state.storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = (query: string, ...bindings: unknown[]) => {
      if (bindings.some((value) => typeof value === 'string' && value.length > 2_000_000)) throw new Error('SQLITE_TOOBIG: string or blob too big');
      return exec(query, ...bindings);
    };
    const first = await doc.push(doc.created, mine, { opId: 'push-op-0030' });
    expect(first).toMatchObject({ ok: true });
    expect(JSON.stringify(first).length, 'larger than one storage row holds').toBeGreaterThan(2_000_000);
    expect(await doc.push(doc.created, mine, { opId: 'push-op-0030' })).toEqual(first);
  });

  it('refuses an op id used for another request or by someone else, and stores no refusal', async () => {
    const doc = await note();
    const next = doc.created.replace('Alpha paragraph 0', 'Alpha paragraph zero');
    await doc.push(doc.created, next, { opId: 'push-op-0002' });
    expect(await doc.push(doc.created, `${next}\n\nMore.`, { opId: 'push-op-0002' })).toEqual({ ok: false, status: 409, reason: 'op-reused' });
    expect(await doc.push(doc.created, next, { opId: 'push-op-0002', who: 'agent-2' })).toEqual({ ok: false, status: 409, reason: 'op-reused' });
    // A refused push changed nothing: sent again, it runs again.
    const now = await doc.now();
    const cut = now.split('\n\n').slice(0, 2).join('\n\n');
    await doc.push(doc.created, doc.created.replace('Delta paragraph 0', 'Delta paragraph zero'), { who: 'agent-2' });
    expect(await doc.push(now, cut, { opId: 'push-op-0003' })).toMatchObject({ ok: false, reason: 'degenerate' });
    expect(await doc.push(now, cut, { opId: 'push-op-0003' })).toMatchObject({ ok: false, reason: 'degenerate' });
  });
});

describe('a create that stopped part way', () => {
  let failing = true;
  class StoppingDocDO extends DocDO {
    static override projectionTarget = (): ProjectionTarget => ({
      title: async () => {
        if (failing) throw new Error('the projection write failed');
      },
      touch: async () => undefined,
      commented: async () => undefined,
    });
  }

  it('is partial until it is sent again, which finishes it with the note and its comment once; its op id answers after', async () => {
    const opened = await start(openDoc(undefined, StoppingDocDO as never));
    expect(await opened.dobj.createState()).toEqual({ state: 'empty', opId: null, opFingerprint: null });
    const input = { folderId: 'f', ownerId: 'ada', author: 'ada', title: 'A title', markdown: 'One %%m:c1:start%%line%%m:c1:end%%.\n\nTwo line.\n', comments: SIDECAR, opId: 'create-op-01', opFingerprint: 'fp-1' };
    failing = true;
    await expect(opened.dobj.create(input)).rejects.toThrow('the projection write failed');
    expect((await opened.dobj.createState()).state).toBe('partial');
    failing = false;
    const made = await opened.dobj.create(input);
    expect(made).toBe('One line.\n\nTwo line.');
    expect(await opened.dobj.exportMarkdown(), 'the note once').toBe(made);
    const comments = await opened.dobj.listComments(OWNER);
    expect('comments' in comments ? comments.comments.map((c) => c.text) : comments, 'its comment once').toEqual(['a comment']);
    expect(await opened.dobj.createState()).toEqual({ state: 'created', opId: 'create-op-01', opFingerprint: 'fp-1' });
    expect(await opened.dobj.createdUnder('create-op-01', 'fp-1')).toEqual({ content: made });
    expect(await opened.dobj.createdUnder('create-op-01', 'fp-2'), 'another request').toBeNull();
    expect(await opened.dobj.createdUnder('create-op-02', 'fp-1')).toBeNull();
  });

  it('sent again, finishes only what is left: words typed since it was written stay, and its first answer comes back', async () => {
    const opened = await start(openDoc(undefined, StoppingDocDO as never));
    const input = { folderId: 'f', ownerId: 'ada', author: 'ada', title: 'A title', markdown: 'One line.\n\nTwo line.\n', opId: 'create-op-03', opFingerprint: 'fp-3' };
    failing = true;
    await expect(opened.dobj.create(input)).rejects.toThrow('the projection write failed');
    const written = await opened.dobj.exportMarkdown();
    const typed = written.replace('Two line.', 'Two line, typed since.');
    expect(await opened.dobj.push({ newText: typed, baseHash: await sha256Hex(written), baseText: written, force: false, suggest: false, reviewer: { id: 'ada', role: 'owner' } })).toMatchObject({ ok: true });
    failing = false;
    expect(await opened.dobj.create(input), 'the first answer').toBe(written);
    expect(await opened.dobj.exportMarkdown(), 'what was typed stays').toBe(typed);
    // Past the eight bases the cache keeps, the first answer is still its own.
    let now = typed;
    for (let i = 0; i < 10; i++) {
      const next = now.replace(/\.$/, ` ${i}.`);
      await opened.dobj.push({ newText: next, baseHash: await sha256Hex(now), baseText: now, force: false, suggest: false, reviewer: { id: 'ada', role: 'owner' } });
      now = next;
    }
    expect(await opened.dobj.createdUnder('create-op-03', 'fp-3')).toEqual({ content: written });
  });
});
