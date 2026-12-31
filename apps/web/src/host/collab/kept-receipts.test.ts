// The window's side of the keep rule's receipts (T9.57, A§10.12): a mark is answered once the server has acked what the
// window typed before it heard the mark, and the text a refusal would lose is gathered block by block.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { newWindowId, Receipts, retireWindow, takeRetired } from './kept-receipts.ts';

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
  receipts.synced(0);
  const root = doc.get('root', Y.XmlText);
  const line = new Y.XmlText();
  root.insertEmbed(0, line);
  /** The window's own clock: what the server must have acked. */
  const clock = () => Y.getState(doc.store, doc.clientID);
  return { doc, root, line, sent, receipts, clock, setOpen: (value: boolean) => { open = value; } };
}

const seen = (n: number) => ({ t: 'seen', n });

describe('Receipts', () => {
  it('names the release it answers, so a mark\'s answer never stands for it', () => {
    const { sent, receipts, clock } = windowOf();
    receipts.heard(4);
    receipts.heard(4, 2);
    receipts.settle(clock());
    expect(sent).toEqual([{ t: 'seen', n: 4, r: 2 }]);
  });

  it('answers a mark heard on a new socket only once that socket\'s first sync is in', () => {
    const { sent, receipts, clock } = windowOf();
    receipts.reset();
    receipts.heard(6);
    receipts.settle(clock());
    expect(sent, 'the removals before the mark may still be on their way').toEqual([]);
    receipts.synced(clock());
    expect(sent).toEqual([seen(6)]);
  });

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
