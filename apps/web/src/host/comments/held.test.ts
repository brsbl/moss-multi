// Text typed in a comment thread is handed back, never moved (comments.md §12). The rule compares one record with
// itself at two moments, and the store keeps each text once, per note, until the person dismisses it.
import { expect, it } from 'vitest';
import { unsavedHere } from '../collab/unacked.ts';
import {
  dismissHeld, followedHead, followOpen, handBack, heldNotice, heldOf, lostUnder, sameRecord, shownText, stillConfirming, threadChange, threadHead, threadOf, type Stamped,
} from './held.ts';

const UNWRITTEN = Number.MAX_SAFE_INTEGER;
const root = (over: Partial<Stamped> = {}): Stamped => ({ id: 'a', author: 'ada', seq: 4, createdAt: 100, ...over });

it('a record is the same record through an edit, a reaction, a resolve and a promotion, which keep its marks', () => {
  const edited = { ...root(), text: 'edited', updatedAt: 200 };
  const reacted = { ...root(), reactions: { '👍': ['ben'] } };
  const resolved = { ...root(), resolvedAt: 150 };
  const promoted = { ...root(), parentId: undefined };
  for (const now of [edited, reacted, resolved, promoted]) expect(sameRecord(root(), now)).toBe(true);
});

it('a record that is gone, or written again under its deleted id, is not the same record', () => {
  expect(sameRecord(root(), undefined)).toBe(false);
  expect(sameRecord(root(), root({ seq: 9 })), 'another write order').toBe(false);
  expect(sameRecord(root(), root({ createdAt: 101 })), 'the same write order after the DocDO restarted').toBe(false);
  expect(sameRecord(root(), root({ author: 'cara' })), 'another author').toBe(false);
  expect(sameRecord(root(), root({ id: 'b' }))).toBe(false);
});

it("this window's own comment, shown before the server wrote it, is the same record once written, never under another author", () => {
  expect(sameRecord(root({ seq: UNWRITTEN, createdAt: 99 }), root())).toBe(true);
  expect(sameRecord(root({ seq: undefined, createdAt: 99 }), root())).toBe(true);
  expect(sameRecord(root({ seq: UNWRITTEN }), root({ author: 'cara' }))).toBe(false);
  expect(sameRecord(root({ seq: UNWRITTEN }), undefined), 'a refused comment is gone').toBe(false);
});

it('nothing is taken while the first comment is still the same record and the person can comment', () => {
  expect(lostUnder(root(), root(), true, true)).toBe(null);
  expect(lostUnder(root(), { ...root(), text: 'edited' } as Stamped, true, true)).toBe(null);
  expect(lostUnder(root(), root(), false, false), 'a viewer from the start has nothing to lose').toBe(null);
  expect(lostUnder(root(), root(), false, true), 'raised to comment').toBe(null);
});

it('the texts are taken when the first comment is gone, whatever took its place', () => {
  expect(lostUnder(root(), undefined, true, true)).toBe('deleted');
  expect(lostUnder(root(), root({ seq: 9 }), true, true), 'the id used again').toBe('deleted');
  expect(lostUnder(root(), undefined, true, false), 'gone and lowered at once').toBe('deleted');
});

it('the view showed no record of its first comment, so nothing is taken twice', () => {
  expect(lostUnder(undefined, undefined, true, true)).toBe(null);
  expect(lostUnder(undefined, root(), true, true)).toBe(null);
});

it('the texts are taken when the person can no longer comment', () => {
  expect(lostUnder(root(), root(), true, false)).toBe('read-only');
  expect(lostUnder(undefined, undefined, true, false)).toBe('read-only');
});

it('a handed-back text is kept once, per note, as typed, until it is dismissed; a blank text is not kept', () => {
  expect(handBack('doc-1', 'deleted', '   ', ''), 'nothing to take').toBe(false);
  expect(heldOf('doc-1')).toEqual([]);
  expect(handBack('doc-1', 'deleted', ' a reply\n\non two lines ', 'an edit')).toBe(true);
  expect(handBack('doc-2', 'read-only', 'elsewhere', '')).toBe(true);
  expect(heldOf('doc-1').map(({ kind, cause, text }) => ({ kind, cause, text }))).toEqual([
    { kind: 'edit', cause: 'deleted', text: 'an edit' },
    { kind: 'reply', cause: 'deleted', text: ' a reply\n\non two lines ' },
  ]);
  const [edit, reply] = heldOf('doc-1');
  dismissHeld('doc-1', edit!.id);
  expect(heldOf('doc-1'), 'Dismiss drops only its own text').toEqual([reply]);
  expect(heldOf('doc-2').map((entry) => entry.text), "another note's text is its own").toEqual(['elsewhere']);
  dismissHeld('doc-1', reply!.id);
  dismissHeld('doc-2', heldOf('doc-2')[0]!.id);
  expect(heldOf('doc-1')).toEqual([]);
  expect(heldOf('doc-2')).toEqual([]);
});

it('each cause and kind has its one sentence', () => {
  expect(heldNotice({ cause: 'deleted', kind: 'reply' })).toBe('The comment you were replying to was deleted, so your reply was not added.');
  expect(heldNotice({ cause: 'deleted', kind: 'edit' })).toBe('A comment in this thread was deleted while you were editing, so your changes were not saved.');
  expect(heldNotice({ cause: 'read-only', kind: 'reply' })).toBe('You can’t comment on this note now, so your reply was not added.');
  expect(heldNotice({ cause: 'read-only', kind: 'edit' })).toBe('You can’t comment on this note now, so your changes to your comment were not saved.');
});

it('the text is shown and copied as a person reads it: a mention as its name', () => {
  const stored = 'can you check ⁣@person:Ben Ito⁢p_0123⁤ and ⁣@A note⁤?';
  expect(shownText(stored)).toBe('can you check @Ben Ito and @A note?');
  expect(shownText('plain\ntext ')).toBe('plain\ntext ');
  expect(shownText('typed\u00a0in WebKit'), 'a space WebKit left as a no-break space reads as the space typed').toBe('typed in WebKit');
});

type Rec = Stamped & { parentId?: string; resolvedAt?: number; thread?: string };
const rec = (id: string, over: Partial<Rec> = {}): Rec => ({ id, author: 'ada', seq: 1, createdAt: 100, ...over });
const records = (...list: Rec[]): Record<string, Rec> => Object.fromEntries(list.map((r) => [r.id, r]));

it('an open thread stays while the comment it is open on is the same record, or was not shown', () => {
  const reply = rec('b', { parentId: 'a', seq: 2, author: 'ben' });
  const before = records(rec('a'), reply);
  expect(followOpen(before, records(rec('a', { resolvedAt: 120 }), reply), 'a'), 'a resolve keeps it').toBe(null);
  expect(followOpen(records(), before, 'a'), 'the previous records did not have it').toBe(null);
});

it('a root deleted with replies is followed to its oldest reply that is still the same record', () => {
  const before = records(rec('a'), rec('c', { parentId: 'a', seq: 3, createdAt: 101 }), rec('b', { parentId: 'a', seq: 2, createdAt: 101, author: 'ben' }));
  const promoted = rec('b', { seq: 2, createdAt: 101, author: 'ben' });
  expect(followOpen(before, records(promoted, rec('c', { parentId: 'b', seq: 3, createdAt: 101 })), 'a')).toBe(promoted);
});

it('a reply deleted is followed to its parent while that is still the same record', () => {
  const before = records(rec('a'), rec('b', { parentId: 'a', seq: 2 }));
  const after = records(rec('a'));
  expect(followOpen(before, after, 'b')).toBe(after.a);
  expect(followOpen(before, records(rec('a', { seq: 7 })), 'b'), 'the parent written again is another record').toBe('close');
});

it('a thread deleted whole closes, and an id used again for another thread is never followed', () => {
  const before = records(rec('a'), rec('b', { parentId: 'a', seq: 2, author: 'ben' }));
  expect(followOpen(before, records(), 'a'), 'gone whole').toBe('close');
  expect(followOpen(before, records(rec('a', { seq: 9, createdAt: 300, author: 'cara' })), 'a'), 'the first comment id used again').toBe('close');
  expect(followOpen(before, records(rec('b', { seq: 9, createdAt: 300, author: 'cara' })), 'a'), "a reply's id used again").toBe('close');
});

it('while a note has a text offered back, a reload or a closed tab asks first; dismissing the last one lets go', () => {
  expect(unsavedHere(), 'nothing kept yet').toBe(null);
  handBack('doc-kept', 'deleted', 'a reply', 'an edit');
  expect(unsavedHere(), 'a text offered back is kept').toBe('kept');
  const [first, second] = heldOf('doc-kept');
  dismissHeld('doc-kept', first!.id);
  expect(unsavedHere(), 'one left is still kept').toBe('kept');
  dismissHeld('doc-kept', second!.id);
  expect(unsavedHere(), 'the last one dismissed lets go').toBe(null);
});

it('a delete confirmation follows the record it was opened on, not its id', () => {
  const reply = rec('b', { parentId: 'a', seq: 2, createdAt: 101 });
  expect(stillConfirming(reply, { ...reply, text: 'edited', updatedAt: 150 } as Rec), 'an edit keeps it').toBe(true);
  expect(stillConfirming(reply, undefined), 'the reply deleted closes it').toBe(false);
  // Deleted in her other window, and another comment written under the same id by the same author.
  const written = rec('b', { parentId: 'a', seq: 5, createdAt: 140 });
  expect(stillConfirming(reply, written), 'the confirmation is closed: Confirm cannot send for another record').toBe(false);
});

// T9.66: a thread's own id, on its first comment, says which first comment leads the same thread now.
const T = 'thread-1';

it('the head of a thread is the one first comment carrying its id', () => {
  expect(threadOf(rec('a', { thread: T }))).toBe(T);
  expect(threadOf(rec('a'))).toBeUndefined();
  expect(threadOf(rec('a', { thread: '' })), 'an empty id is none').toBeUndefined();
  expect(threadHead(undefined, records(rec('a', { thread: T }))), 'no id: no head').toBeUndefined();
  expect(threadHead(T, records(rec('a', { thread: 'other' }))), 'none carries it').toBeUndefined();
  const head = rec('b', { thread: T, seq: 2 });
  expect(threadHead(T, records(rec('a', { thread: 'other' }), head))).toBe(head);
  expect(threadHead(T, records(rec('a', { thread: T }), head)), 'two carry it: no head').toBeUndefined();
  expect(threadHead(T, records(rec('b', { parentId: 'a', thread: T }))), 'a reply is never a head').toBeUndefined();
});

it('a thread view keeps its texts while its first comment is the same record, and follows the thread id when it is not', () => {
  const led = rec('a', { thread: T });
  expect(threadChange(led, records(led), true, true)).toBe(null);
  expect(threadChange(undefined, records(), true, true), 'nothing was shown').toBe(null);
  const promoted = rec('b', { thread: T, seq: 2, author: 'ben' });
  expect(threadChange(led, records(promoted), true, true), 'promoted: followed').toEqual({ follow: promoted });
  expect(threadChange(led, records(promoted), false, false), 'a viewer from the start follows too').toEqual({ follow: promoted });
});

it('while the old and the new first comment both carry the id (a catch-up in pieces), nothing changes until the old leaves', () => {
  const led = rec('a', { thread: T });
  const promoted = rec('b', { thread: T, seq: 2 });
  expect(threadChange(led, records(led, promoted), true, true)).toBe(null);
  expect(threadChange(led, records(promoted), true, true)).toEqual({ follow: promoted });
});

it('a record under the same id carrying another thread id, or none, is not followed under that id', () => {
  const led = rec('a', { thread: T });
  expect(threadChange(led, records(rec('a', { thread: 'other', seq: 9, createdAt: 300 })), true, true)).toEqual({ handBack: 'deleted' });
  expect(threadChange(led, records(rec('a', { seq: 9, createdAt: 300 })), true, true)).toEqual({ handBack: 'deleted' });
  const promoted = rec('b', { thread: T, seq: 2 });
  expect(threadChange(led, records(rec('a', { thread: 'other', seq: 9, createdAt: 300 }), promoted), true, true), 'the thread lives on elsewhere').toEqual({ follow: promoted });
});

it('a first comment that never had an id always gets lostUnder\'s answer', () => {
  const led = rec('a');
  const promoted = rec('b', { seq: 2 });
  for (const [now, could, can] of [[records(promoted), true, true], [records(), true, true], [records(led), true, false], [records(led), true, true], [records(promoted), true, false]] as const) {
    const answer = threadChange(led, now, could, can);
    const cause = lostUnder(led, now[led.id], could, can);
    expect(answer).toEqual(cause ? { handBack: cause } : null);
  }
});

it('deleted and lowered in one commit hands back as read-only when the thread lives on, as deleted when it does not', () => {
  const led = rec('a', { thread: T });
  expect(threadChange(led, records(rec('b', { thread: T, seq: 2 })), true, false)).toEqual({ handBack: 'read-only' });
  expect(threadChange(led, records(), true, false)).toEqual({ handBack: 'deleted' });
  expect(threadChange(led, records(led), true, false), 'lowered alone').toEqual({ handBack: 'read-only' });
});

it('an open thread follows its thread id to a head it never saw, promoted twice, and past its old id given to another thread', () => {
  const before = records(rec('a', { thread: T }));
  const unseen = rec('n', { thread: T, seq: 5, author: 'ada' });
  expect(followOpen(before, records(unseen), 'a'), 'a head it never saw').toBe(unseen);
  const twice = rec('m', { thread: T, seq: 6 });
  const was = records(rec('a', { thread: T }), rec('b', { parentId: 'a', seq: 2 }), rec('m', { parentId: 'a', seq: 6 }));
  expect(followOpen(was, records(twice), 'a'), 'promoted twice').toBe(twice);
  const reused = rec('a', { thread: 'other', seq: 9, createdAt: 300, author: 'cara' });
  const kept = rec('b', { thread: T, seq: 2 });
  expect(followOpen(records(rec('a', { thread: T }), rec('b', { parentId: 'a', seq: 2 })), records(reused, kept), 'a'), 'its old id given to another thread').toBe(kept);
  expect(followOpen(records(rec('a', { thread: T }), rec('b', { parentId: 'a', seq: 2 })), records(reused, kept), 'b'), 'open on a reply that now leads').toBe(null);
  expect(followOpen(before, records(rec('x', { thread: 'other' })), 'a'), 'no head: as before').toBe('close');
});

it('a thread view draws the first comment that carries the thread id once its own is no longer the same record', () => {
  const led = rec('a', { thread: T });
  const promoted = rec('b', { thread: T, seq: 2 });
  expect(followedHead(led, records(led)), 'the same record: its own').toBeUndefined();
  expect(followedHead(undefined, records(promoted)), 'nothing shown').toBeUndefined();
  expect(followedHead(led, records(promoted)), 'promoted').toBe(promoted);
  expect(followedHead(led, records(led, promoted)), 'both carry it: its own until it leaves').toBeUndefined();
  const reused = rec('a', { thread: 'other', seq: 9, createdAt: 300, author: 'cara' });
  expect(followedHead(led, records(reused, promoted)), 'its id given to another thread').toBe(promoted);
  expect(followedHead(rec('a'), records(rec('b', { seq: 2 }))), 'no thread id: as before').toBeUndefined();
  expect(followedHead(led, records()), 'the thread gone').toBeUndefined();
});
