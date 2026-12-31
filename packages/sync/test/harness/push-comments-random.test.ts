// Two sides at once, at random (comments.md §13): the app adds threads, replies, edits, resolves and deletes while the
// file adds threads on words and pictures, replies, edits, resolves, deletes, swaps the pictures and adds lines; then the
// file is pushed. No words the file wrote are lost, a thread the file placed is on the same words or the same picture, a
// thread the file deleted is resolved, nothing else is erased, and the same push sent again adds nothing.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodePosition, liveUnits } from '@moss-multi/core/anchor-frame';
import { sha256Hex } from '../../src/doc/bases.ts';
import { renderMarkers, splitMarkers, type MarkerRange } from '../../src/moss-markers.ts';
import { openDoc, start } from './do-harness.ts';

const T = 1_700_000_000;
const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const PICS = ['![pic](assets/a.png)', '![pic](assets/b.png)'];
const PARAS = Array.from({ length: 4 }, (_, i) => `Paragraph ${i} has words alpha${i} beta${i} gamma${i}.`);
const BODY = [PARAS[0], PICS[0], PARAS[1], PARAS[2], PICS[1], PARAS[3]].join('\n\n');
type Entry = Record<string, unknown> & { text: string };

const op = fc.record({ kind: fc.nat(7), pick: fc.nat(5), word: fc.nat(2) });
const round = fc.record({ app: fc.array(op, { maxLength: 3 }), file: fc.array(op, { maxLength: 4 }) });

type Round = { app: Step[]; file: Step[] };
type Step = { kind: number; pick: number; word: number };
type Seen = Record<'kept' | 'placed' | 'moved' | 'swapped' | 'resolved' | 'removed', number>;

/** Plays `rounds` on a fresh note, checking every push, and counts the cases it met in `seen`. */
async function play(rounds: readonly Round[], seen: Seen): Promise<void> {
      const opened = await start(openDoc());
      await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown: BODY });
      const first = await opened.dobj.mossFiles(OWNER);
      if (!first.ok) throw new Error('no files');
      let agreed = { text: first.text, base: first.base, comments: first.comments as Record<string, Entry> };
      let n = 0;
      const listed = async () => {
        const out = await opened.dobj.listComments(OWNER);
        return 'comments' in out ? out.comments : [];
      };
      for (const [r, { app, file }] of rounds.entries()) {
        // The app's side.
        for (const step of app) {
          const all = await listed();
          const roots = all.filter((c) => !c.parentId);
          const any = all[step.pick % Math.max(1, all.length)];
          const root = roots[step.pick % Math.max(1, roots.length)];
          if (step.kind <= 1) {
            const { text, units } = liveUnits(opened.dobj.document);
            const word = `${['alpha', 'beta', 'gamma'][step.word]}${step.pick % 4}`;
            const at = text.indexOf(word);
            if (at < 0) continue;
            await opened.dobj.createComment({ author: 'ada', id: `app${(n += 1)}`, text: `app note ${n}`, anchor: { kind: 'text', start: encodePosition(units[at]!, 0), end: encodePosition(units[at + word.length - 1]!, -1) } });
          } else if (step.kind === 2 && root) await opened.dobj.createComment({ author: 'ada', id: `appr${(n += 1)}`, text: `app reply ${n}`, parentId: root.id });
          else if (step.kind === 3 && any) await opened.dobj.editComment({ id: any.id, author: any.author, text: `app edit ${(n += 1)}` });
          else if (step.kind === 4 && root) await opened.dobj.resolveComment({ id: root.id, resolved: !root.resolved, by: 'user' });
          else if (step.kind === 5 && any) await opened.dobj.deleteComment({ id: any.id, author: any.author, scope: 'thread' });
          else if (step.kind >= 6) {
            // Someone else edits the text meanwhile, so what lands is not the file's text.
            const before = await opened.dobj.exportMarkdown();
            const next = step.word === 0 ? `Written in the app ${(n += 1)}.\n\n${before}` : before.replace(/Paragraph (\d) has/, 'Paragraph $1 now has');
            await opened.dobj.push({
              newText: next, baseHash: await sha256Hex(before), baseText: before, force: false, suggest: false,
              reviewer: { id: 'ada', role: 'owner' }, authorName: 'Ada', actor: { kind: 'user', principalId: 'ada', sessionId: null, shareToken: null },
            });
          }
        }
        // The file's side, saved as moss saves it: a clean text, its ranges, and comments.json.
        let { clean, ranges } = splitMarkers(agreed.text, (id) => Object.hasOwn(agreed.comments, id));
        const comments: Record<string, Entry> = structuredClone(agreed.comments);
        for (const step of file) {
          const ids = Object.keys(comments);
          const roots = ids.filter((id) => !comments[id]!.parentId);
          if (step.kind <= 1) {
            const id = `file${r}x${(n += 1)}`;
            const target = step.kind === 0 ? `${['alpha', 'beta', 'gamma'][step.word]}${step.pick % 4}` : PICS[step.pick % 2]!;
            const at = clean.indexOf(target);
            if (at < 0) continue;
            ranges = [...ranges, { id, from: at, to: at + target.length, block: step.kind === 1 }];
            comments[id] = { text: `file note ${n}`, createdAt: T + n, updatedAt: T + n, source: 'agent' };
          } else if (step.kind === 2 && roots.length) {
            const id = `filer${r}x${(n += 1)}`;
            comments[id] = { text: `file reply ${n}`, createdAt: T + n, updatedAt: T + n, source: 'agent', parentId: roots[step.pick % roots.length] };
          } else if (step.kind === 3 && ids.length) {
            const id = ids[step.pick % ids.length]!;
            comments[id] = { ...comments[id]!, text: `file edit ${(n += 1)}` };
          } else if (step.kind === 4 && roots.length) {
            const id = roots[step.pick % roots.length]!;
            const entry = { ...comments[id]! };
            if (entry.resolvedAt === undefined) Object.assign(entry, { resolvedAt: T + (n += 1), resolvedBy: 'agent' });
            else { delete entry.resolvedAt; delete entry.resolvedBy; }
            comments[id] = entry;
          } else if (step.kind === 7 && ids.length) {
            // Deleted in moss: a thread goes with its replies and markers.
            const id = ids[step.pick % ids.length]!;
            const gone = new Set([id, ...(comments[id]!.parentId ? [] : ids.filter((other) => comments[other]!.parentId === id))]);
            for (const other of gone) delete comments[other];
            ranges = ranges.filter((range) => !gone.has(range.id));
          } else if (step.kind >= 5) {
            // Swap the pictures, their markers with them; or add a line at the top.
            const a = clean.indexOf(PICS[0]!);
            const b = clean.indexOf(PICS[1]!);
            if (step.word === 0 && a >= 0 && b >= 0) {
              seen.swapped += 1;
              const len = PICS[0]!.length;
              const move = (x: number) => (x >= a && x <= a + len ? x - a + b : x >= b && x <= b + len ? x - b + a : x);
              clean = clean.slice(0, Math.min(a, b)) + clean.slice(Math.max(a, b), Math.max(a, b) + len) + clean.slice(Math.min(a, b) + len, Math.max(a, b)) + clean.slice(Math.min(a, b), Math.min(a, b) + len) + clean.slice(Math.max(a, b) + len);
              ranges = ranges.map((range) => (range.from >= a && range.to <= a + len) || (range.from >= b && range.to <= b + len) ? { ...range, from: move(range.from), to: move(range.to) } : range);
            } else {
              const line = `A line added ${(n += 1)}.\n\n`;
              clean = line + clean;
              ranges = ranges.map((range) => ({ ...range, from: range.from + line.length, to: range.to + line.length }));
            }
          }
        }
        const text = renderMarkers(clean, ranges);
        const words = (rs: readonly MarkerRange[], body: string, id: string) => rs.filter((range) => range.id === id).map((range) => body.slice(range.from, range.to)).join('|');
        const request = {
          newText: text, baseHash: await sha256Hex(agreed.base), baseText: agreed.base, force: false, suggest: false,
          comments, baseComments: agreed.comments, keepsSource: false, opId: `random-op-${r}-${n}`,
          reviewer: { id: 'agent-1', role: 'editor' as const }, authorName: 'Scribe',
          actor: { kind: 'agent' as const, principalId: 'agent-1', sessionId: null, shareToken: null },
        };
        const pre = await listed();
        const verdict = await opened.dobj.push(request);
        expect(verdict).toMatchObject({ ok: true });
        if (!verdict.ok || !verdict.moss) throw new Error('no moss');
        const after = await listed();
        const texts = new Set(after.map((c) => c.text));
        if (verdict.moss.base !== clean) seen.moved += 1;
        // Nothing erased but the pusher's own unchanged reply the file dropped from a thread it kept; a dropped thread
        // the note left as agreed is resolved. A file with no comments drops nothing.
        const dropped = (id: string) => Object.keys(comments).length > 0 && agreed.comments[id] !== undefined && comments[id] === undefined;
        for (const comment of pre) {
          const now = after.find((c) => c.id === comment.id);
          const asAgreed = agreed.comments[comment.id]?.text === comment.text;
          if (!now) {
            expect(comment.parentId !== null && comment.author === 'agent-1' && dropped(comment.id) && asAgreed && comments[comment.parentId] !== undefined, `${comment.id} was erased`).toBe(true);
            seen.removed += 1;
          } else if (!comment.parentId && dropped(comment.id) && asAgreed && !comment.resolved && agreed.comments[comment.id]?.resolvedAt === undefined
            && !pre.some((reply) => reply.parentId === comment.id && agreed.comments[reply.id] === undefined)) {
            expect(now.resolved, `${comment.id}, dropped from the file, is resolved`).toBe(true);
            seen.resolved += 1;
          }
        }
        // No words missing: everything the file wrote or changed is somewhere in the doc.
        for (const [id, entry] of Object.entries(comments)) {
          if (JSON.stringify(entry.text) === JSON.stringify(agreed.comments[id]?.text)) continue;
          expect(texts.has(entry.text), `the file's words for ${id}: ${entry.text}`).toBe(true);
          if (!after.some((c) => c.id === id && c.text === entry.text)) seen.kept += 1;
        }
        // Not on the wrong words or picture: a thread the file placed is, in the answer, where the file had it.
        const answered = splitMarkers(verdict.moss.text, (id) => Object.hasOwn(verdict.moss!.comments, id));
        for (const id of new Set(ranges.map((range) => range.id))) {
          if (agreed.comments[id] || !after.some((c) => c.id === id && c.status === 'anchored')) continue;
          expect(words(answered.ranges, answered.clean, id), `thread ${id}`).toBe(words(ranges, clean, id));
          seen.placed += 1;
        }
        // Sent again, under its op id and under a new one: nothing more.
        expect(await opened.dobj.push(request)).toMatchObject({ ok: true });
        expect(await opened.dobj.push({ ...request, opId: `${request.opId}-again` })).toMatchObject({ ok: true });
        expect((await listed()).length).toBe(after.length);
        const now = await opened.dobj.mossFiles(OWNER);
        if (!now.ok) throw new Error('no files');
        agreed = { text: now.text, base: now.base, comments: now.comments as Record<string, Entry> };
      }
}

const step = (kind: number, pick = 0, word = 0): Step => ({ kind, pick, word });
const zero = (): Seen => ({ kept: 0, placed: 0, moved: 0, swapped: 0, resolved: 0, removed: 0 });

describe('random comments from both sides', () => {
  it('keeps every word the file wrote, on the words or picture it was on, and adds nothing when sent again', async () => {
    await fc.assert(fc.asyncProperty(fc.array(round, { minLength: 1, maxLength: 4 }), (rounds) => play(rounds, zero())), {
      numRuns: 40,
      // An edit and a resolve of one comment in one push: both land.
      examples: [[[{ app: [], file: [step(0)] }, { app: [], file: [step(3), step(4)] }]]],
    });
  }, 120_000);

  // Each case the property must meet, played on purpose so no run depends on luck.
  it.each<[keyof Seen, Round[]]>([
    ['placed', [{ app: [], file: [step(0)] }]],
    ['kept', [{ app: [], file: [step(0)] }, { app: [step(3)], file: [step(3)] }]],
    ['moved', [{ app: [step(6)], file: [step(0)] }]],
    ['swapped', [{ app: [], file: [step(1), step(5)] }]],
    // Two threads, one deleted in moss: a file left with no comments would drop nothing.
    ['resolved', [{ app: [], file: [step(0), step(0, 1)] }, { app: [], file: [step(7)] }]],
    ['removed', [{ app: [], file: [step(0), step(2)] }, { app: [], file: [step(7, 1)] }]],
  ])('meets the %s case', async (counter, rounds) => {
    const seen = zero();
    await play(rounds, seen);
    expect(seen[counter], JSON.stringify(seen)).toBeGreaterThan(0);
  });
});
