// A comment following its picture's file through an agent's edit (docs/design/comments.md §15) costs one walk of
// the note per edit, however many commented pictures the edit moves. Counted by the anchor engine, not timed.
// @p:tech-3
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { CommentsHost } from './doc/comments-host.ts';
import { bodyState, reconcileBody } from './reconcile.ts';
import { importBody } from './server-doc.ts';

function pictures(doc: Y.Doc): Y.Item[] {
  const out: Y.Item[] = [];
  const visit = (type: Y.AbstractType<unknown>): void => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      const inner = item.content.type;
      if (inner instanceof Y.XmlElement && inner.getAttribute('__type') === 'image') out.push(item);
      visit(inner as Y.AbstractType<unknown>);
    }
  };
  visit(doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>);
  return out;
}

const blockOn = (item: Y.Item) => {
  const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  return { kind: 'block' as const, start: at, end: at, status: 'anchored' as const, quote: '\ufffc' };
};

/** The engine's tree visits for an edit that moves `moved` of 12 commented pictures past their captions. */
function visits(moved: number): number {
  const filler = Array.from({ length: 300 }, (_, i) => `Filler line ${i} with a few words.`);
  const block = (i: number, after: boolean) => {
    const pic = `![Picture ${i}${after ? ', moved' : ''}](assets/p${i}.png)`;
    const caption = `Caption ${i}.`;
    return after ? [caption, pic] : [pic, caption];
  };
  const note = (k: number) => [...filler, ...Array.from({ length: 12 }, (_, i) => block(i, i < k)).flat()].join('\n\n');
  const server = new Y.Doc();
  importBody(server, note(0));
  const host = new CommentsHost(server);
  pictures(server).forEach((item, i) => host.create(`c${i}`, blockOn(item)));
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
  const target = new Y.Doc();
  importBody(target, note(moved));
  const before = Y.encodeStateVector(server);
  expect(reconcileBody(client, bodyState(target), 'agent-push')).toBe(true);
  const start = host.engine.stats.structs;
  host.receive(Y.encodeStateAsUpdate(client, before));
  const kept = [...host.records()].filter(([, anchor]) => anchor.status === 'anchored').length;
  expect(kept, 'every comment follows its file').toBe(12);
  return host.engine.stats.structs - start;
}

describe('following pictures costs one walk per edit @p:tech-3', () => {
  it('moving eight commented pictures costs about what moving one does', () => {
    const one = visits(1);
    const eight = visits(8);
    expect(eight).toBeLessThan(one * 2);
  });
});
