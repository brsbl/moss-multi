// T6.1: the identity-preserving reconcile (A§14, SP12). Properties over generated bodies: the result exports the
// target; untouched blocks keep their Yjs items; a peer's concurrent insert into an untouched block survives; comment
// anchors on untouched text survive. Plus the edited-block, payload and verify-or-refuse cases.
import fc from 'fast-check';
import { $getRoot, $isElementNode, $isTextNode, $parseSerializedNode, type ElementNode, type LexicalNode, type SerializedEditorState, type TextNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { anchorText, liveUnits, mintAnchor, type Anchor } from '@moss-multi/core/anchor-frame';
import { stableStringify } from '@moss-multi/core/reconcile';
import { payloadDocsFor, payloadText } from './payload-docs.ts';
import { bodyState, reconcileBody, ReconcileRefused } from './reconcile.ts';
import { stateToMarkdown } from './converter/index.ts';
import { exportDocMarkdown, importBody, mirrorOf, serverWrite } from './server-doc.ts';

const RESTORE = 'test-restore';

function docOf(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return doc;
}

/** Note and payload states from `from` into `to`, both ways being two calls. */
function share(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
  const target = payloadDocsFor(to);
  for (const [id, doc] of payloadDocsFor(from).docs) {
    const held = target.hold(id);
    Y.applyUpdate(held, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(held)), 'remote');
  }
}

function fork(live: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  share(live, peer);
  return peer;
}

/** The live root's block items, in tree order. */
function blockItems(doc: Y.Doc): Y.Item[] {
  const items: Y.Item[] = [];
  for (let item = doc.get('root', Y.XmlText)._start; item; item = item.right) {
    if (!item.deleted && item.content instanceof Y.ContentType) items.push(item);
  }
  return items;
}

/** The inline decorators' own items (Y.XmlElement) nested in each block's text, in tree order. */
function inlineItems(doc: Y.Doc): Y.Item[] {
  const items: Y.Item[] = [];
  for (const block of blockItems(doc)) {
    for (let item = (block.content as Y.ContentType).type._start; item; item = item.right) {
      if (!item.deleted && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement) items.push(item);
    }
  }
  return items;
}

const children = (state: SerializedEditorState) => state.root.children as unknown as Record<string, unknown>[];

function $firstText(node: LexicalNode | null): TextNode | null {
  if (!node) return null;
  if ($isTextNode(node)) return node;
  if ($isElementNode(node)) for (const child of node.getChildren()) {
    const found = $firstText(child);
    if (found) return found;
  }
  return null;
}

/** The first text node's text of block `index`, or null when it has none. */
function firstTextOf(live: Y.Doc, index: number): string | null {
  const mirror = mirrorOf(live);
  try {
    return mirror.editor.getEditorState().read(() => $firstText($getRoot().getChildAtIndex(index))?.getTextContent() ?? null);
  } finally {
    mirror.dispose();
  }
}

/** The payload id of the block at `index`. */
function regIdAt(doc: Y.Doc, index: number): string {
  const mirror = mirrorOf(doc);
  try {
    return mirror.editor.getEditorState().read(() => ($getRoot().getChildAtIndex(index) as unknown as { __regId: string }).__regId);
  } finally {
    mirror.dispose();
  }
}

/** The first payload node's id, in tree order. */
function payloadIdOf(doc: Y.Doc): string {
  const mirror = mirrorOf(doc);
  try {
    return mirror.editor.getEditorState().read(() => {
      const find = (node: LexicalNode): string | undefined => {
        const id = (node as unknown as { __regId?: string }).__regId;
        if (id) return id;
        if ($isElementNode(node)) for (const child of node.getChildren()) {
          const found = find(child);
          if (found) return found;
        }
        return undefined;
      };
      return find($getRoot())!;
    });
  } finally {
    mirror.dispose();
  }
}

/** The Yjs id of the visible character at `index` of `text`. */
function itemIdAt(text: Y.Text, index: number): { client: number; clock: number } | undefined {
  let left = index;
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    if (left < item.length) return { client: item.id.client, clock: item.id.clock + left };
    left -= item.length;
  }
  return undefined;
}

/** Anchors a comment on the first occurrence of `quote`. */
function anchorOn(live: Y.Doc, quote: string): Anchor {
  const { text, units } = liveUnits(live);
  const at = text.indexOf(quote);
  expect(at, `"${quote}" is in the body`).toBeGreaterThanOrEqual(0);
  return mintAnchor(units[at]!, units[at + quote.length - 1]!);
}

/** Anchors a comment on the first occurrence of `quote` after `token`. */
function anchorAfter(live: Y.Doc, token: string, quote: string): Anchor {
  const { text, units } = liveUnits(live);
  const at = text.indexOf(quote, text.indexOf(token));
  expect(at, `"${quote}" follows ${token}`).toBeGreaterThan(text.indexOf(token));
  return mintAnchor(units[at]!, units[at + quote.length - 1]!);
}

// Generated bodies: every block carries a unique token, so an untouched block is recognisable on both sides.
type Kind = 'p' | 'h' | 'ul' | 'code' | 'q';
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'echo'];
/** Inserted blocks use other words, so an edited block is plainly more like its old self than like an insert. */
const NEW_WORDS = ['golf', 'hotel', 'kilo'];

/** An edit changes a block at both ends (`mid` after its token, `extra` at its end) and keeps its words between. */
function render(kind: Kind, token: string, words: string[], extra: string, mid = ''): string {
  const lead = mid ? [mid, ...words] : words;
  const body = [token, ...lead].join(' ') + extra;
  switch (kind) {
    case 'p': return body;
    case 'h': return `## ${body}`;
    case 'ul': return `- ${token}a ${lead.join(' ')}\n- ${token}b${extra}`;
    case 'code': return `\`\`\`js\n${body}\n\`\`\``;
    case 'q': return `> ${body}`;
  }
}

const block = fc.record({
  kind: fc.constantFrom<Kind>('p', 'p', 'h', 'ul', 'code', 'q'),
  words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 4 }),
});
const inserted = fc.record({
  kind: fc.constantFrom<Kind>('p', 'p', 'h', 'ul', 'code', 'q'),
  words: fc.array(fc.constantFrom(...NEW_WORDS), { minLength: 1, maxLength: 3 }),
});
const scenario = fc.record({
  base: fc.array(block, { minLength: 1, maxLength: 7 }),
  fates: fc.array(fc.constantFrom('keep', 'keep', 'edit', 'drop'), { minLength: 7, maxLength: 7 }),
  inserts: fc.array(fc.record({ at: fc.nat(8), block: inserted }), { maxLength: 3 }),
});
type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

const SENTINEL = 'sentinel zq closing words';

function build({ base, fates, inserts }: Scenario): { before: string; after: string } {
  const before = base.map((b, i) => render(b.kind, `k${i}x`, b.words, ''));
  const after: string[] = [];
  base.forEach((b, i) => {
    const fate = fates[i];
    if (fate === 'keep') after.push(before[i]!);
    else if (fate === 'edit') after.push(render(b.kind, `k${i}x`, b.words, ` zz${i}`, 'QQ'));
  });
  inserts.forEach(({ at, block: b }, j) => after.splice(Math.min(at, after.length), 0, render(b.kind, `n${j}x`, b.words, '')));
  return { before: [...before, SENTINEL].join('\n\n'), after: [...after, SENTINEL].join('\n\n') };
}

describe('T6.1 identity-preserving reconcile @p:mean-3 @p:tech-5', () => {
  it('lands the target, keeps untouched blocks, their anchors and a concurrent peer insert', () => {
    fc.assert(fc.property(scenario, fc.nat(), (s, pickSeed) => {
      const { before, after } = build(s);
      const live = docOf(before);
      const targetDoc = docOf(after);
      const target = bodyState(targetDoc);
      const expected = exportDocMarkdown(targetDoc);

      // Untouched: a live block whose whole subtree occurs once in the target.
      const liveState = bodyState(live);
      const targetSigs = children(target).map(stableStringify);
      const items = blockItems(live);
      expect(items.length).toBe(children(liveState).length);
      const untouched = children(liveState)
        .map((json, index) => ({ index, sig: stableStringify(json) }))
        .filter(({ sig }) => targetSigs.filter((other) => other === sig).length === 1)
        .map(({ index }) => index);
      expect(untouched.length).toBeGreaterThan(0);

      const anchors = untouched.map((index) => {
        const text = firstTextOf(live, index);
        return text ? { quote: text, anchor: anchorOn(live, text) } : null;
      }).filter((entry) => entry !== null);

      // An edited text block keeps the words between its two edits, when its kind pairs it unambiguously: the only
      // live block of that kind, with no insert of that kind, and no block dropped on one side of it while one is added
      // on the other. Across such a pair the reconcile keeps the dropped block's item for the added one, by place, and
      // makes the edited block anew (T9.64 D8).
      const placed = after.split('\n\n');
      s.base.forEach((b, i) => {
        if (s.fates[i] !== 'edit' || b.kind === 'code') return;
        if (s.base.filter((other) => other.kind === b.kind).length > 1) return;
        if (s.inserts.some(({ block: other }) => other.kind === b.kind)) return;
        const at = placed.findIndex((text) => text.includes(`k${i}x`));
        const added = (from: number, to: number) => placed.slice(from, to).some((text) => /\bn\d+x/.test(text));
        const dropped = (from: number, to: number) => s.fates.slice(from, Math.min(to, s.base.length)).includes('drop');
        if ((dropped(0, i) && added(at + 1, placed.length)) || (dropped(i + 1, s.base.length) && added(0, at))) return;
        const quote = b.words.join(' ');
        anchors.push({ quote, anchor: anchorAfter(live, `k${i}x`, quote) });
      });

      // A peer inserts into one untouched block's text while the reconcile runs.
      const withText = untouched.filter((index) => firstTextOf(live, index) !== null);
      const peerBlock = withText[pickSeed % withText.length]!;
      const peerText = firstTextOf(live, peerBlock)!;
      const peerEdited = `${peerText.slice(0, 3)}PEER${peerText.slice(3)}`;
      const peer = fork(live);
      serverWrite(peer, 'peer', () => {
        const node = $firstText($getRoot().getChildAtIndex(peerBlock));
        node!.setTextContent(peerEdited);
      });

      reconcileBody(live, target, RESTORE);
      expect(exportDocMarkdown(live)).toBe(expected);
      for (const index of untouched) expect(items[index]!.deleted, `block ${index} keeps its item`).toBe(false);
      for (const { quote, anchor } of anchors) expect(anchorText(live, anchor)).toBe(quote);

      share(peer, live);
      share(live, peer);
      const merged = expected.replace(peerText, peerEdited);
      expect(exportDocMarkdown(live)).toBe(merged);
      expect(exportDocMarkdown(peer)).toBe(merged);
    }), { numRuns: 40 });
  });

  it('an edited block keeps its own items: an anchor and a peer insert in its retained text survive', () => {
    const live = docOf('Intro line here.\n\nThe quick brown fox jumps.\n\nTail line.');
    const targetDoc = docOf('Intro line here.\n\nA brand new line.\n\nThe quick brown fox jumps over.\n\nTail line.');
    const anchor = anchorOn(live, 'quick brown');
    const peer = fork(live);
    serverWrite(peer, 'peer', () => {
      const node = $firstText($getRoot().getChildAtIndex(1))!;
      node.setTextContent('The very quick brown fox jumps.');
    });
    expect(reconcileBody(live, bodyState(targetDoc), RESTORE)).toBe(true);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
    expect(anchorText(live, anchor)).toBe('quick brown');
    share(peer, live);
    share(live, peer);
    expect(exportDocMarkdown(live)).toBe('Intro line here.\n\nA brand new line.\n\nThe very quick brown fox jumps over.\n\nTail line.');
    expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
  });

  it('a changed code block keeps its node and payload id, and a peer edit to its payload survives', () => {
    const live = docOf('Para one.\n\n```js\nconst a = 1;\n```');
    const targetDoc = docOf('Para one.\n\n```js\nconst a = 2;\nconst b = 3;\n```');
    const regIdOf = (doc: Y.Doc) => {
      const mirror = mirrorOf(doc);
      try {
        return mirror.editor.getEditorState().read(() => ($getRoot().getChildAtIndex(1) as unknown as { __regId: string }).__regId);
      } finally {
        mirror.dispose();
      }
    };
    const id = regIdOf(live);
    const codeItem = blockItems(live)[1]!;
    const peer = fork(live);
    payloadText(payloadDocsFor(peer).hold(id)).insert(0, '// hi\n');

    reconcileBody(live, bodyState(targetDoc), RESTORE);
    expect(regIdOf(live)).toBe(id);
    expect(codeItem.deleted).toBe(false);
    expect(payloadText(payloadDocsFor(live).hold(id)).toString()).toBe('const a = 2;\nconst b = 3;');
    share(peer, live);
    share(live, peer);
    expect(payloadText(payloadDocsFor(live).hold(id)).toString()).toBe('// hi\nconst a = 2;\nconst b = 3;');
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf('Para one.\n\n```js\n// hi\nconst a = 2;\nconst b = 3;\n```')));
  });

  it('a text node changed at both ends keeps the items between: an anchor and a peer insert there survive', () => {
    const live = docOf('Intro.\n\nAlpha middle words stay Zulu');
    const targetDoc = docOf('Intro.\n\nBravo middle words stay Yankee');
    const anchor = anchorOn(live, 'middle words');
    const peer = fork(live);
    serverWrite(peer, 'peer', () => {
      $firstText($getRoot().getChildAtIndex(1))!.setTextContent('Alpha middle PEERwords stay Zulu');
    });
    expect(reconcileBody(live, bodyState(targetDoc), RESTORE)).toBe(true);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
    expect(anchorText(live, anchor)).toBe('middle words');
    share(peer, live);
    share(live, peer);
    expect(exportDocMarkdown(live)).toBe('Intro.\n\nBravo middle PEERwords stay Yankee');
    expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
  });

  it('a long text node changed at both ends keeps the items between, past the character table, by code point and by word', () => {
    // 302 code points a side is past the server's 256 × 256 table; 90,000 characters is past a code-point search too.
    const cases = [
      { before: `A${'x'.repeat(300)}Z`, after: `B${'x'.repeat(300)}Y`, quote: 'x'.repeat(40), cut: 150 },
      {
        before: `Alpha ${Array.from({ length: 8000 }, (_, i) => `w${i}`).join(' ')} Zulu`,
        after: `Bravo ${Array.from({ length: 8000 }, (_, i) => `w${i}`).join(' ')} Yankee`,
        quote: 'w4000 w4001',
        cut: 30_000,
      },
    ];
    for (const { before, after, quote, cut } of cases) {
      const live = docOf(`Intro.\n\n${before}`);
      const targetDoc = docOf(`Intro.\n\n${after}`);
      const anchor = anchorOn(live, quote);
      const peer = fork(live);
      serverWrite(peer, 'peer', () => {
        $firstText($getRoot().getChildAtIndex(1))!.setTextContent(`${before.slice(0, cut)}PEER${before.slice(cut)}`);
      });
      expect(reconcileBody(live, bodyState(targetDoc), RESTORE)).toBe(true);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
      expect(anchorText(live, anchor)).toBe(quote);
      share(peer, live);
      share(live, peer);
      expect(firstTextOf(live, 1)).toBe(`${after.slice(0, cut)}PEER${after.slice(cut)}`);
      expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
    }
  });

  it('a code block whose language changed keeps its node and payload id, and a peer edit to its payload survives', () => {
    const live = docOf('Para one.\n\n```js\nconst a = 1;\n```');
    const targetDoc = docOf('Para one.\n\n```python\nconst a = 2;\n```');
    const id = regIdAt(live, 1);
    const codeItem = blockItems(live)[1]!;
    const peer = fork(live);
    payloadText(payloadDocsFor(peer).hold(id)).insert(0, '// hi\n');

    reconcileBody(live, bodyState(targetDoc), RESTORE);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
    expect(regIdAt(live, 1)).toBe(id);
    expect(codeItem.deleted).toBe(false);
    share(peer, live);
    share(live, peer);
    expect(payloadText(payloadDocsFor(live).hold(id)).toString()).toBe('// hi\nconst a = 2;');
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf('Para one.\n\n```python\n// hi\nconst a = 2;\n```')));
    expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
  });

  it('a formula whose text and result changed keeps its node and payload id, and a peer edit to its payload survives', () => {
    const live = docOf('Total {{2+3|5}} here.');
    const targetDoc = docOf('Total {{2+4|6}} here.');
    const formulaOf = (doc: Y.Doc) => {
      const mirror = mirrorOf(doc);
      try {
        return mirror.editor.getEditorState().read(() => {
          const node = ($getRoot().getFirstChild() as ElementNode).getChildren().find((child) => child.getType() === 'formula');
          const fields = node as unknown as { __regId: string; __result: string } | undefined;
          return { id: fields?.__regId, result: fields?.__result };
        });
      } finally {
        mirror.dispose();
      }
    };
    const before = formulaOf(live);
    expect(before.id).toBeTruthy();
    const [formulaItem] = inlineItems(live);
    expect(formulaItem).toBeDefined();
    const peer = fork(live);
    payloadText(payloadDocsFor(peer).hold(before.id!)).insert(0, '1+');

    reconcileBody(live, bodyState(targetDoc), RESTORE);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
    expect(formulaItem!.deleted, 'the formula keeps its own item').toBe(false);
    expect(inlineItems(live)[0] === formulaItem).toBe(true);
    const after = formulaOf(live);
    expect(after.id).toBe(before.id);
    expect(after.result).toBe('6');
    share(peer, live);
    share(live, peer);
    expect(payloadText(payloadDocsFor(live).hold(before.id!)).toString()).toBe('1+2+4');
    expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
  });

  it('a code block pairs with the target block whose payload it most resembles, not the first of its kind', () => {
    const live = docOf('Para one.\n\n```js\nconst a = 1;\n```');
    const targetDoc = docOf('Para one.\n\n```js\nunrelated\n```\n\n```js\nconst a = 2;\n```');
    const id = regIdAt(live, 1);
    const peer = fork(live);
    payloadText(payloadDocsFor(peer).hold(id)).insert(0, '// hi\n');

    reconcileBody(live, bodyState(targetDoc), RESTORE);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
    expect(regIdAt(live, 2)).toBe(id);
    expect(regIdAt(live, 1)).not.toBe(id);
    share(peer, live);
    share(live, peer);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf('Para one.\n\n```js\nunrelated\n```\n\n```js\n// hi\nconst a = 2;\n```')));
    expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
  });

  it('a refused write after the mutation leaves the note and its payloads unchanged', () => {
    const live = docOf('Para one.\n\n```js\nconst a = 1;\n```');
    const id = (() => {
      const mirror = mirrorOf(live);
      try {
        return mirror.editor.getEditorState().read(() => ($getRoot().getChildAtIndex(1) as unknown as { __regId: string }).__regId);
      } finally {
        mirror.dispose();
      }
    })();
    const vector = Y.encodeStateVector(live);
    const payloadVector = Y.encodeStateVector(payloadDocsFor(live).hold(id));
    let seen: [string, Uint8Array][] = [];
    const refuse = (diff: Uint8Array, payloads: [string, Uint8Array][]) => {
      seen = payloads;
      expect(diff.byteLength).toBeGreaterThan(0);
      throw new ReconcileRefused('mismatch', 'refused by admission');
    };
    expect(() => reconcileBody(live, bodyState(docOf('Para two.\n\n```js\nconst a = 2;\n```')), RESTORE, refuse)).toThrow(ReconcileRefused);
    expect(seen.map(([payloadId]) => payloadId)).toContain(id);
    expect(Y.encodeStateVector(live)).toEqual(vector);
    expect(Y.encodeStateVector(payloadDocsFor(live).hold(id))).toEqual(payloadVector);
    expect(payloadText(payloadDocsFor(live).hold(id)).toString()).toBe('const a = 1;');
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf('Para one.\n\n```js\nconst a = 1;\n```')));

    // A verify that fails after the mirror changed refuses the same way.
    expect(() => serverWrite(live, RESTORE, () => {
      $firstText($getRoot().getFirstChild())!.setTextContent('Changed.');
    }, undefined, () => {
      throw new ReconcileRefused('mismatch', 'refused by verify');
    })).toThrow(ReconcileRefused);
    expect(Y.encodeStateVector(live)).toEqual(vector);
  });

  it('a no-op target writes nothing', () => {
    const live = docOf('Same text.\n\n- one\n- two');
    const vector = Y.encodeStateVector(live);
    expect(reconcileBody(live, bodyState(docOf('Same text.\n\n- one\n- two')), RESTORE)).toBe(false);
    expect(Y.encodeStateVector(live)).toEqual(vector);
  });

  it('verify or refuse: a target it cannot land exactly is refused with 409 and writes nothing', () => {
    const good = bodyState(docOf('Other text.'));
    const paragraph = children(good)[0]!;
    const withChildren = (list: unknown[]) => ({ root: { ...good.root, children: list } }) as unknown as SerializedEditorState;
    const refusedWithNothingWritten = (target: SerializedEditorState): boolean => {
      const live = docOf('Keep me.');
      const vector = Y.encodeStateVector(live);
      try {
        reconcileBody(live, target, RESTORE);
      } catch (error) {
        expect(error).toBeInstanceOf(ReconcileRefused);
        expect((error as ReconcileRefused).status).toBe(409);
        expect(Y.encodeStateVector(live)).toEqual(vector);
        expect(exportDocMarkdown(live)).toBe('Keep me.');
        return true;
      }
      // Whatever lands exports exactly as the target does.
      expect(exportDocMarkdown(live)).toBe(stateToMarkdown(target));
      return false;
    };
    expect(refusedWithNothingWritten(withChildren([{ ...paragraph, type: 'no-such-node' }]))).toBe(true);
    refusedWithNothingWritten(withChildren([...(paragraph.children as unknown[])]));
    refusedWithNothingWritten(withChildren([{ ...paragraph, type: 'listitem', value: 1 }]));
  });

  it('a payload changed at both ends past the character table keeps its middle: a peer insert there lands in place (T6.S3)', () => {
    // 302 code points a side is past the server's 256 × 256 table, and a single line defeats the line tier.
    const mid = 'x'.repeat(300);
    const sum = '1+'.repeat(160);
    const cases = [
      { body: (p: string) => `Para one.\n\n\`\`\`js\n${p}\n\`\`\``, before: `A${mid}Z`, after: `B${mid}Y`, insert: 'PEER', cut: 150 },
      { body: (p: string) => `Para one.\n\n\`\`\`moss-html\n${p}\n\`\`\``, before: `<p>A${mid}Z</p>`, after: `<p>B${mid}Y</p>`, insert: 'PEER', cut: 150 },
      { body: (p: string) => `Total {{${p}|1}} here.`, before: `2+${sum}3`, after: `4+${sum}5`, insert: '9+', cut: 150, inline: 1 },
    ];
    for (const { body, before, after, insert, cut, inline = 0 } of cases) {
      const live = docOf(body(before));
      const targetDoc = docOf(body(after));
      const id = payloadIdOf(live);
      const blocks = blockItems(live);
      const inlines = inlineItems(live);
      expect(inlines.length).toBe(inline);
      const text = () => payloadText(payloadDocsFor(live).hold(id));
      expect(text().toString()).toBe(before);
      const middleIds = [cut - 100, cut, cut + 100].map((at) => itemIdAt(text(), at));
      const peer = fork(live);
      payloadText(payloadDocsFor(peer).hold(id)).insert(cut, insert);

      reconcileBody(live, bodyState(targetDoc), RESTORE);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
      expect(payloadIdOf(live)).toBe(id);
      const kept = blockItems(live);
      expect(kept.length).toBe(blocks.length);
      kept.forEach((item, i) => expect(item === blocks[i], `block ${i} keeps its item`).toBe(true));
      const keptInline = inlineItems(live);
      expect(keptInline.length).toBe(inlines.length);
      keptInline.forEach((item, i) => expect(item === inlines[i] && !item.deleted, `inline ${i} keeps its item`).toBe(true));
      expect(text().toString()).toBe(after);
      for (const [at, itemId] of [cut - 100, cut, cut + 100].map((at, i) => [at, middleIds[i]!] as const)) {
        expect(itemIdAt(text(), at), `the item at ${at} is kept`).toEqual(itemId);
      }
      share(peer, live);
      share(live, peer);
      expect(text().toString()).toBe(`${after.slice(0, cut)}${insert}${after.slice(cut)}`);
      expect(payloadText(payloadDocsFor(peer).hold(id)).toString()).toBe(text().toString());
      expect(exportDocMarkdown(peer)).toBe(exportDocMarkdown(live));
    }
  });

  it('the inline identity check fails for a formula recreated with its own payload (negative control, B323)', () => {
    const live = docOf('Total {{2+3|5}} here.');
    const id = payloadIdOf(live);
    const [formulaItem] = inlineItems(live);
    expect(formulaItem).toBeDefined();
    serverWrite(live, RESTORE, () => {
      const node = ($getRoot().getFirstChild() as ElementNode).getChildren().find((child) => child.getType() === 'formula')!;
      const fresh = $parseSerializedNode(node.exportJSON());
      (fresh as unknown as { __regId: string }).__regId = id;
      node.replace(fresh);
    });
    expect(payloadIdOf(live)).toBe(id);
    expect(payloadText(payloadDocsFor(live).hold(id)).toString()).toBe('2+3');
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf('Total {{2+3|5}} here.')));
    expect(formulaItem!.deleted).toBe(true);
    expect(inlineItems(live)[0] === formulaItem).toBe(false);
  });

  it('any reorder of unchanged blocks keeps every block item, or is refused writing nothing (B332)', () => {
    const order = fc.array(block, { minLength: 2, maxLength: 6 }).chain((base) =>
      fc.tuple(fc.constant(base), fc.shuffledSubarray(base.map((_, i) => i), { minLength: base.length, maxLength: base.length })));
    fc.assert(fc.property(order, ([base, perm]) => {
      const blocks = base.map((b, i) => render(b.kind, `k${i}x`, b.words, ''));
      const before = [...blocks, SENTINEL].join('\n\n');
      const live = docOf(before);
      const targetDoc = docOf([...perm.map((i) => blocks[i]!), SENTINEL].join('\n\n'));
      // Only true reorders: adjacent lists of one kind merge in markdown, which changes the blocks themselves.
      const sigs = (doc: Y.Doc) => children(bodyState(doc)).map(stableStringify).sort();
      fc.pre(stableStringify(sigs(live)) === stableStringify(sigs(targetDoc)));
      const items = blockItems(live);
      const vector = Y.encodeStateVector(live);
      try {
        reconcileBody(live, bodyState(targetDoc), RESTORE);
        expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
      } catch (error) {
        expect(error).toBeInstanceOf(ReconcileRefused);
        expect(Y.encodeStateVector(live)).toEqual(vector);
        expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf(before)));
      }
      items.forEach((item, i) => expect(item.deleted, `block ${i} keeps its item`).toBe(false));
    }), { numRuns: 40 });
  });

  // Each block is unique and unchanged; the target only reorders them. The four-block permutation lets tier 2 take one
  // end of a crossing move (Charlie reconciled into Alpha), so the guard must see the move before tier 2 runs.
  it.each([
    ['a swap between fixed blocks', ['Intro', 'First', 'Second', 'Tail'], ['Intro', 'Second', 'First', 'Tail']],
    ['two adjacent swaps', ['Alpha', 'Bravo', 'Charlie', 'Delta'], ['Bravo', 'Alpha', 'Delta', 'Charlie']],
    ['a rotation', ['Alpha', 'Bravo', 'Charlie', 'Delta'], ['Bravo', 'Charlie', 'Delta', 'Alpha']],
    ['a reversal', ['Alpha', 'Bravo', 'Charlie', 'Delta'], ['Delta', 'Charlie', 'Bravo', 'Alpha']],
  ])('%s keeps every block, its anchor and a withheld peer insert, or is refused writing nothing (B332)', (_, from, to) => {
    const body = (names: string[]) => names.map((name) => `${name} unique block.`).join('\n\n');
    const before = body(from);
    const live = docOf(before);
    const targetDoc = docOf(body(to));
    const items = blockItems(live);
    const anchors = from.map((name) => anchorOn(live, `${name} unique`));
    // The peer types into every block, so whichever one a copy would recreate holds a withheld insert.
    const peer = fork(live);
    serverWrite(peer, 'peer', () => {
      from.forEach((name, i) => $firstText($getRoot().getChildAtIndex(i))!.setTextContent(`${name} PEER unique block.`));
    });
    const vector = Y.encodeStateVector(live);

    let refused = false;
    try {
      reconcileBody(live, bodyState(targetDoc), RESTORE);
    } catch (error) {
      expect(error).toBeInstanceOf(ReconcileRefused);
      expect((error as ReconcileRefused).status).toBe(409);
      refused = true;
    }
    if (refused) {
      expect(Y.encodeStateVector(live)).toEqual(vector);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf(before)));
    } else {
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
    }
    from.forEach((name, i) => {
      expect(items[i]!.deleted, `${name} keeps its item`).toBe(false);
      expect(anchorText(live, anchors[i]!), `${name} keeps its anchor`).toBe(`${name} unique`);
    });
    share(peer, live);
    share(live, peer);
    const merged = exportDocMarkdown(live);
    for (const name of from) expect(merged, `${name} shows the peer insert`).toContain(`${name} PEER unique block.`);
    expect(exportDocMarkdown(peer)).toBe(merged);
  });
});

/**
 * `before` reconciled onto `after`: where each live block's own item sits after the write (-1 when it was removed and
 * created anew), what each anchor reads (made on the first `quote` at or after `token`), the letters of each quote
 * whose own items are still in the note, and the block that holds each late word. A peer types ` PEER<k>` after each
 * needle before the reconcile, and its frame arrives after it.
 */
function land(before: string[], after: string[], quotes: Array<[token: string, quote: string]> = [], peerAfter: string[] = []) {
  const live = docOf(before.join('\n\n'));
  const targetDoc = docOf(after.join('\n\n'));
  const items = blockItems(live);
  const marked = quotes.map(([token, quote]) => {
    const { text, units } = liveUnits(live);
    const at = text.indexOf(quote, text.indexOf(token));
    expect(at, `"${quote}" is at or after "${token}"`).toBeGreaterThanOrEqual(0);
    const ids = units.slice(at, at + quote.length).map(({ item, off }) => Y.createID(item.id.client, item.id.clock + off));
    return { quote, ids, anchor: mintAnchor(units[at]!, units[at + quote.length - 1]!) };
  });
  const peer = fork(live);
  serverWrite(peer, 'peer', () => {
    peerAfter.forEach((needle, k) => {
      const find = (node: LexicalNode): TextNode | null => {
        if ($isTextNode(node)) return node.getTextContent().includes(needle) ? node : null;
        if ($isElementNode(node)) for (const child of node.getChildren()) {
          const found = find(child);
          if (found) return found;
        }
        return null;
      };
      const node = find($getRoot())!;
      const at = node.getTextContent().indexOf(needle) + needle.length;
      node.setTextContent(`${node.getTextContent().slice(0, at)} PEER${k}${node.getTextContent().slice(at)}`);
    });
  });
  expect(reconcileBody(live, bodyState(targetDoc), RESTORE)).toBe(true);
  expect(exportDocMarkdown(live), 'the target lands exactly').toBe(exportDocMarkdown(targetDoc));
  const now = blockItems(live);
  const reads = marked.map(({ anchor }) => anchorText(live, anchor));
  const kept = marked.map(({ quote, ids }) => [...quote].filter((_, k) => !(Y.getItem(live.store, ids[k]!) as Y.Item).deleted).join(''));
  share(peer, live);
  share(live, peer);
  const merged = exportDocMarkdown(live);
  expect(exportDocMarkdown(peer), 'both sides converge').toBe(merged);
  const blocks = merged.split('\n\n');
  return { at: items.map((item) => now.indexOf(item)), reads, kept, peers: peerAfter.map((_, k) => blocks.find((text) => text.includes(`PEER${k}`)) ?? null) };
}

const TAIL = 'Tail line.';

// T9.64: a paired text is edited word by word. A word both texts hold stays, a corrected word is edited by its
// letters, and any other changed word is replaced whole, so no anchor is left on stray letters or on another word.
// Which blocks pair is not changed.
describe('T9.64 a paired text is edited word by word @p:mean-3', () => {
  it('a word replaced by another word keeps none of its letters: "Tent" to "Toast"', () => {
    const out = land(['Opening words.', '## Tent', TAIL], ['Opening words.', '## Toast', TAIL], [['Tent', 'Tent']]);
    expect(out.at[1]).toBe(1);
    expect(out.kept[0], 'no anchor stays on its letters').toBe('');
    expect(out.reads[0]).toBeNull();
  });

  it.each([
    ['Kim', 'Tim'], ['Monday', 'Sunday'], ['100', '900'], ['4500', '4900'], ['Tent', 'Test'], ['Accept', 'Except'], ['2025', '2026'],
  ])('a word replaced by a word spelled alike keeps none of its letters: "%s" to "%s"', (from, to) => {
    const out = land(['Opening words.', `## Plan ${from} here`, TAIL], ['Opening words.', `## Plan ${to} here`, TAIL], [[from, from], ['Plan', 'Plan']]);
    expect(out.kept, 'none of its letters stays; the kept word keeps all of its own').toEqual(['', 'Plan']);
    expect(out.reads).toEqual([null, 'Plan']);
  });

  it.each([
    ['Plan', 'Plans', 'Plan', 'Plan'],
    ['Intro', 'Introduction', 'Intro', 'Intro'],
    ['Teh plan', 'The plans', 'plan', 'plan'],
    ['Fix typos', 'Fixed typo', 'Fix', 'Fix'],
    ['Importnat', 'Important', 'Importnat', 'Important'],
    ['Organisation', 'Organization', 'Organisation', 'Organization'],
    ['Zoe', 'Zoë', 'Zo', 'Zo'],
    ['colour', 'color', 'colour', 'color'],
  ])('a word kept or corrected into a like word keeps its comment (ruling 23): "%s" to "%s"', (from, to, quote, reads) => {
    expect(land(['Opening words.', `## ${from}`, TAIL], ['Opening words.', `## ${to}`, TAIL], [[from.split(' ')[0]!, quote]]).reads[0]).toBe(reads);
  });

  it('a paragraph replaced by an unrelated one keeps its item and a late peer insert, and no anchor stays on its letters', () => {
    const out = land(['Intro.', 'Notes from the call', TAIL], ['Intro.', 'Next steps are with Sam', TAIL], [['Notes', 'Notes'], ['Notes', 'the call']], ['Notes from']);
    expect(out.at[1], 'the paragraph keeps its item').toBe(1);
    expect(out.kept, 'no anchor stays on its letters').toEqual(['', '']);
    expect(out.peers[0], 'the late insert is in the paragraph').toContain('Next steps are with Sam');
  });

  it('one sentence replaced inside a paragraph that stays: the sentence that stays keeps its anchor, the replaced one keeps none', () => {
    const out = land(['Intro.', 'Summary: the launch moves to May. Notes from the call.', TAIL], ['Intro.', 'Summary: the launch moves to May. Next steps are with Sam.', TAIL], [['Summary', 'the launch moves to May'], ['Notes', 'Notes from the call']]);
    expect(out.at[1]).toBe(1);
    expect(out.reads[0]).toBe('the launch moves to May');
    expect(out.kept[1], 'the replaced sentence keeps none of its letters').toBe('');
  });

  it('a paragraph that keeps under a quarter of its words is another paragraph: a shared first word keeps no anchor', () => {
    const out = land(['Intro.', 'The plan slipped by a month', TAIL], ['Intro.', 'The budget holds for now', TAIL], [['The plan', 'The plan'], ['The plan', 'slipped by a month']], ['slipped by']);
    expect(out.at[1]).toBe(1);
    expect(out.kept, 'no anchor stays on its letters').toEqual(['', '']);
    expect(out.peers[0]).toContain('The budget holds for now');
  });

  it('a reworded paragraph that keeps a quarter of its words or more is the same text: a comment on words it keeps stays', () => {
    const out = land(['Intro.', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', TAIL], ['Intro.', 'The launch note is drafted by Sam; the team gets it ahead of Friday.', TAIL], [['Sam will', 'launch note']]);
    expect(out.reads).toEqual(['launch note']);
  });

  // Arrangements the code gets right today, which the word edit leaves as they are: [live block, where it lands].
  it.each([
    ['X1: the line "Next steps" removed above a paragraph in which one word changes', ['Next steps', 'The next steps are with Sam: call the vendor on Friday and confirm the date.', TAIL], ['The next steps are with Sam: call the vendor on Monday and confirm the date.', TAIL], [[1, 0]]],
    ['X2: the line "Notes" removed above a paragraph holding "note"', ['Notes', 'Sam will draft the launch note and send it to the whole team on Friday.', TAIL], ['Sam will draft the launch note and send it to the whole team on Monday.', TAIL], [[1, 0]]],
    ['X3: the line "Thanks" removed below a paragraph that begins with it', ['Thanks to Kim the pricing page is ready, and the launch date holds for now.', 'Thanks', TAIL], ['Thanks to Kim the pricing page is ready, and the launch date holds.', TAIL], [[0, 0]]],
    ['X4: "To do" dropped above a shortened heading, a paragraph with "to do" added below', ['To do', '## Launch plan for May', TAIL], ['## Launch plan', 'Kim has to do the pricing page and to send it to finance.', TAIL], [[1, 0]]],
    ['X5: "Notes" dropped below a heading 2025 to 2026, a paragraph with "notes" added above', ['## Launch plan 2025', 'Notes', TAIL], ['Sam took notes at the vendor call on Friday.', '## Launch plan 2026', TAIL], [[0, 1]]],
    ['X6: "Open questions" dropped above a heading that gains words, a paragraph with both its words added below', ['Open questions', '## Plan', TAIL], ['## Plan for May', 'Two questions are still open: who signs the order, and when.', TAIL], [[1, 0]]],
    ['X7: "Background" dropped above a heading that gains words, a paragraph with "back" added below', ['Background', '## Launch plan', TAIL], ['## Launch plan for May', 'Kim is back on Monday and takes the pricing page.', TAIL], [[1, 0]]],
    ['X8: a retitled heading, a short line cut from the dropped paragraph added above it', ['## Budget review', 'Kim has to do the pricing page and to send it to finance before the end of the week.', TAIL], ['Send it to finance.', '## Budget overview', TAIL], [[0, 1]]],
    ['D1: a heading gains two words, an unrelated paragraph dropped above it and another added below', ['The vendor missed the end of the quarter.', '## Launch plan', TAIL], ['## Launch plan for May', 'The budget is fine until the end of the year.', TAIL], [[1, 0]]],
    ['D1r: the reverse write of D1', ['## Launch plan for May', 'The budget is fine until the end of the year.', TAIL], ['The vendor missed the end of the quarter.', '## Launch plan', TAIL], [[0, 1]]],
    ['D6: heading "Goals" to "Goal", the paragraph under it dropped and an unrelated one added above', ['## Goals', 'We met the vendor on Monday.', TAIL], ['Kim joins the team in June.', '## Goal', TAIL], [[0, 1]]],
    ['D6t: heading "Teh" to "The" in the arrangement of D6', ['## Teh', 'We met the vendor on Monday.', TAIL], ['Kim joins the team in June.', '## The', TAIL], [[0, 1]]],
    ['D8: paragraphs dropped above a heading edited at both ends, unrelated ones added below it', ['Old notes', 'More old notes', '## Plan for May', TAIL], ['## Draft plan for May 2027', 'Kim joins in June', 'Sam signs the lease', TAIL], [[0, 1], [1, 2], [2, -1]]],
    ['D7: heading "2025" to "2026", a list dropped below it and another added above', ['## 2025', '- Ship the importer\n- Hire a designer', TAIL], ['- Close the books\n- Renew the lease', '## 2026', TAIL], [[0, 1]]],
    ['J2: heading "Goals" to "Goal" crossed by a paragraph the write edits and keeps most of', ['## Goals', 'We met the vendor on Monday and agreed the date.', TAIL], ['We met the vendor on Tuesday and agreed the price.', '## Goal', TAIL], [[0, 1]]],
    ['C4: a heading above two reworded paragraphs, retitled below them', ['## Plan for May', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', 'Kim owns the pricing page and needs the final numbers from finance.', TAIL], ['The launch note is drafted by Sam; the team gets it ahead of Friday.', 'Pricing page: Kim, once finance confirms the numbers.', '## Budget for May', TAIL], [[0, -1], [1, 0], [2, 1]]],
    ['D3: C4 with the words reordered', ['## Plan for May', 'Sam drafts the note.', 'Kim owns pricing and needs numbers from finance.', TAIL], ['Note drafted by Sam.', 'Pricing: Kim, once finance confirms numbers.', '## Budget for May', TAIL], [[0, -1], [1, 0], [2, 1]]],
  ] as Array<[string, string[], string[], Array<[block: number, lands: number]>]>)('a block right today stays right: %s', (_name, before, after, places) => {
    const out = land(before, after);
    for (const [block, lands] of places) expect(out.at[block], `block ${block} lands at ${lands}`).toBe(lands);
  });

  // Repeated letters, digits (the fillers among them), punctuation, blanks, a surrogate pair and an unspaced script.
  const piece = fc.constantFrom('a', 'b', 'e', 'T', 't', 'o', 'n', ' ', ' ', '.', ',', ':', '0', '1', '2', '5', '6', '9', '\u{1F600}', '漢', '字', 'ë', 'Tent', 'Toast', 'the ');
  const text = fc.array(piece, { maxLength: 14 }).map((parts) => parts.join(''));
  it('every paired text lands as its target, update by update, with no filler left', () => {
    fc.assert(fc.property(text, text, (from, to) => {
      const live = docOf(`Intro.\n\nW ${from} W\n\n${TAIL}`);
      const targetDoc = docOf(`Intro.\n\nW ${to} W\n\n${TAIL}`);
      const items = blockItems(live);
      reconcileBody(live, bodyState(targetDoc), RESTORE);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(targetDoc));
      expect(firstTextOf(live, 1)).toBe(firstTextOf(targetDoc, 1));
      expect(items[1]!.deleted, 'the paragraph keeps its item').toBe(false);
    }), { numRuns: 200 });
  });
});

describe('a picture an agent renamed keeps its comments (comments.md §15) @p:mean-1', () => {
  const NOTE = 'Intro.\n\n![The site](assets/site.png)\n\nTail.';
  /** The pictures' items, a block of their own or inside a paragraph. */
  const pictureItems = (doc: Y.Doc): Y.Item[] => {
    const isPicture = (item: Y.Item) => item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement && item.content.type.getAttribute('__type') === 'image';
    return [...blockItems(doc).filter(isPicture), ...inlineItems(doc).filter(isPicture)];
  };
  const pictureOf = (doc: Y.Doc) => {
    const items = pictureItems(doc);
    expect(items).toHaveLength(1);
    const element = (items[0]!.content as Y.ContentType).type as Y.XmlElement;
    return { id: items[0]!.id, src: element.getAttribute('__src'), alt: element.getAttribute('__altText') };
  };

  it('a new alt text, or a new source, updates the same picture in place', () => {
    for (const edited of ['Intro.\n\n![The studio site](assets/site.png)\n\nTail.', 'Intro.\n\n![The site](assets/site-2.png)\n\nTail.']) {
      const live = docOf(NOTE);
      const before = pictureOf(live);
      const target = docOf(edited);
      expect(reconcileBody(live, bodyState(target), RESTORE)).toBe(true);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(target));
      const after = pictureOf(live);
      expect(after.id, `${edited}: the same item`).toEqual(before.id);
      expect([after.src, after.alt]).toEqual([pictureOf(target).src, pictureOf(target).alt]);
    }
  });

  it('a picture whose file is found once before the edit and once after it is the same picture, whatever changed around it', () => {
    for (const edited of [
      // A new alt text and a caption added right below it.
      'Intro.\n\n![The studio site](assets/site.png)\n\nThe site, as it opened in May.\n\nTail.',
      // A new alt text, a caption above, the words after it rewritten and another picture added.
      'A caption above.\n\nIntro.\n\n![The studio site](assets/site.png)\n\n![A plan](assets/plan.png)\n\nOther words.',
    ]) {
      const live = docOf(NOTE);
      const before = pictureOf(live).id;
      const target = docOf(edited);
      expect(reconcileBody(live, bodyState(target), RESTORE)).toBe(true);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(target));
      const kept = pictureItems(live).find((item) => ((item.content as Y.ContentType).type as Y.XmlElement).getAttribute('__src') === 'assets/site.png')!;
      expect(kept.id, `${edited}: the same item`).toEqual(before);
      expect(((kept.content as Y.ContentType).type as Y.XmlElement).getAttribute('__altText')).toBe('The studio site');
    }
  });

  it('a picture with both its source and its alt text changed is another picture, replaced as before', () => {
    const live = docOf(NOTE);
    const before = pictureOf(live);
    const target = docOf('Intro.\n\n![A new screenshot](assets/other.png)\n\nTail.');
    expect(reconcileBody(live, bodyState(target), RESTORE)).toBe(true);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(target));
    expect(pictureOf(live).id).not.toEqual(before.id);
  });

  it('copies of one picture whose number an edit changes are not guessed at: none keeps its item, so no comment lands on another copy', () => {
    const SAME = '![The site](assets/site.png)';
    const isPicture = (item: Y.Item) => item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement && item.content.type.getAttribute('__type') === 'image';
    const ids = (doc: Y.Doc) => [...blockItems(doc), ...inlineItems(doc)].filter(isPicture).map((item) => `${item.id.client}:${item.id.clock}`);
    // The caption changes and the second copy is replaced: which copy went cannot be told from the text.
    for (const edited of [`A new caption.\n\n${SAME}\n\n![The site](assets/other.png)\n\nTail.`, `A new caption.\n\n${SAME}\n\nTail.`]) {
      const live = docOf(`Caption.\n\n${SAME}\n\n${SAME}\n\nTail.`);
      const before = ids(live);
      expect(before).toHaveLength(2);
      const target = docOf(edited);
      expect(reconcileBody(live, bodyState(target), RESTORE)).toBe(true);
      expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(target));
      expect(ids(live).filter((id) => before.includes(id)), `${edited}: neither copy keeps its item`).toEqual([]);
    }
    // B, A, A becomes A, C with the alt text unchanged: C stands where no B stood, so B's item is not reused for it.
    const moved = docOf(`![The site](assets/b.png)\n\n${SAME}\n\n${SAME}\n\nTail.`);
    const was = ids(moved);
    expect(reconcileBody(moved, bodyState(docOf(`${SAME}\n\n![The site](assets/c.png)\n\nTail.`)), RESTORE)).toBe(true);
    expect(ids(moved).filter((id) => was.includes(id)), 'no picture keeps an item from another place').toEqual([]);
    // A picture swapped in place, under a new name, between the same neighbours, is still the same picture.
    const swapped = docOf('Intro.\n\n![A sprite](assets/sprite.png)\n\nTail.');
    const sprite = ids(swapped);
    expect(reconcileBody(swapped, bodyState(docOf('Intro.\n\n![A sprite](assets/sprite-2.png)\n\nTail.')), RESTORE)).toBe(true);
    expect(ids(swapped)).toEqual(sprite);
    // The copies stay as many: each keeps its own item while the words around them change.
    const live = docOf(`Caption.\n\n${SAME}\n\n${SAME}\n\nTail.`);
    const before = ids(live);
    expect(reconcileBody(live, bodyState(docOf(`A new caption.\n\n${SAME}\n\n${SAME}\n\nTail.`)), RESTORE)).toBe(true);
    expect(ids(live)).toEqual(before);
  });

  it('two pictures where one stood, one renamed and one added, are not guessed at: neither keeps the old item', () => {
    const live = docOf('Intro.\n\n![The site](assets/site.png)\n\nTail.');
    const before = pictureOf(live);
    const target = docOf('Intro.\n\n![The site](assets/site-2.png)\n\n![The site](assets/site-3.png)\n\nTail.');
    expect(reconcileBody(live, bodyState(target), RESTORE)).toBe(true);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(target));
    expect(pictureItems(live)).toHaveLength(2);
    expect(pictureItems(live).some((item) => item.id.client === before.id.client && item.id.clock === before.id.clock)).toBe(false);
  });
});
