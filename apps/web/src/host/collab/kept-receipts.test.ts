// The window's side of the keep rule's receipts (T9.57, A§10.12): a mark is answered once the server has acked what the
// window typed before it heard the mark, and the text a refusal would lose is gathered block by block.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { newWindowId, Receipts, retireWindow, takeRetired, unackedText } from './kept-receipts.ts';

function windowOf() {
  const doc = new Y.Doc();
  doc.clientID = 7;
  const sent: unknown[] = [];
  let open = true;
  const receipts = new Receipts(doc, (text) => {
    if (!open) return false;
    sent.push(JSON.parse(text));
    return true;
  });
  const root = doc.get('root', Y.XmlText);
  const line = new Y.XmlText();
  root.insertEmbed(0, line);
  /** The window's own clock: what the server must have acked. */
  const clock = () => Y.getState(doc.store, doc.clientID);
  return { doc, root, line, sent, receipts, clock, setOpen: (value: boolean) => { open = value; } };
}

const seen = (n: number) => ({ t: 'seen', n });

describe('Receipts', () => {
  it('answers a mark once the server has acked the clock the window had when it heard it', () => {
    const { line, sent, receipts, clock } = windowOf();
    line.insert(0, 'typed');
    const heardAt = clock();
    receipts.heard(5);
    receipts.settle(heardAt - 1);
    expect(sent).toEqual([]);
    receipts.settle(heardAt);
    expect(sent).toEqual([seen(5)]);
    receipts.settle(heardAt + 10);
    expect(sent, 'once').toEqual([seen(5)]);
  });

  it('is not held back by words typed after the mark', () => {
    const { line, sent, receipts, clock } = windowOf();
    line.insert(0, 'before');
    const heardAt = clock();
    receipts.heard(3);
    line.insert(line.length, ' after');
    expect(clock()).toBeGreaterThan(heardAt);
    receipts.settle(heardAt);
    expect(sent).toEqual([seen(3)]);
  });

  it('answers a newer mark for the larger clock, and keeps a newer due mark over an older one', () => {
    const { line, sent, receipts, clock } = windowOf();
    line.insert(0, 'ab');
    const first = clock();
    receipts.heard(3);
    line.insert(2, 'cd');
    const second = clock();
    receipts.heard(4);
    receipts.heard(2);
    receipts.settle(first);
    expect(sent).toEqual([]);
    receipts.settle(second);
    expect(sent).toEqual([seen(4)]);
  });

  it('keeps a mark due while the socket cannot send, and answers it at the next ack', () => {
    const { sent, receipts, clock, setOpen } = windowOf();
    receipts.heard(8);
    setOpen(false);
    receipts.settle(clock());
    expect(sent).toEqual([]);
    setOpen(true);
    receipts.settle(clock());
    expect(sent).toEqual([seen(8)]);
  });

  it('forgets the due mark on reset, a new socket', () => {
    const { sent, receipts, clock } = windowOf();
    receipts.heard(8);
    receipts.reset();
    receipts.settle(clock() + 100);
    expect(sent).toEqual([]);
  });

  it('ignores a mark that is not a non-negative integer', () => {
    const { sent, receipts, clock } = windowOf();
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) receipts.heard(n);
    receipts.settle(clock() + 100);
    expect(sent).toEqual([]);
  });
});

describe('retired windows', () => {
  it('hands the next session of a note the window a refusal retired, once', () => {
    retireWindow('note-a', 'w-1');
    expect(takeRetired('note-b')).toBeNull();
    expect(takeRetired('note-a')).toBe('w-1');
    expect(takeRetired('note-a')).toBeNull();
    expect(newWindowId()).not.toBe(newWindowId());
  });
});

describe('unackedText', () => {
  it("groups this window's text the server has not acked by block, in document order", () => {
    const { doc, root, line, clock } = windowOf();
    line.insert(0, 'saved part');
    const acked = clock();
    line.insert(line.length, ' lost words');
    const second = new Y.XmlText();
    root.insertEmbed(1, second);
    second.insert(0, 'second block');
    expect(unackedText(doc, acked)).toEqual(['lost words', 'second block']);
    expect(unackedText(doc, clock())).toEqual([]);
  });

  it('cuts a piece of text at the acked clock', () => {
    const { doc, line, clock } = windowOf();
    line.insert(0, 'abcdef');
    expect(unackedText(doc, clock() - 3)).toEqual(['def']);
  });

  it("leaves out another window's text and blank text", () => {
    const { doc, line, clock } = windowOf();
    const acked = clock();
    const peer = new Y.Doc();
    peer.clientID = 8;
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    (peer.get('root', Y.XmlText).toDelta()[0].insert as Y.XmlText).insert(0, 'theirs');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
    line.insert(line.length, '   ');
    expect(unackedText(doc, acked)).toEqual([]);
  });

  it('leaves out text deleted since', () => {
    const { doc, line, clock } = windowOf();
    const acked = clock();
    line.insert(0, 'keep these words');
    line.delete(0, 'keep '.length);
    expect(unackedText(doc, acked)).toEqual(['these words']);
  });

  it('leaves out text deleted since while an undo manager holds it for undo', () => {
    const { doc, root, line, clock } = windowOf();
    new Y.UndoManager(root, { captureTimeout: 0 });
    const acked = clock();
    line.insert(0, 'keep these words');
    line.delete(0, 'keep '.length);
    expect(unackedText(doc, acked)).toEqual(['these words']);
  });
});
