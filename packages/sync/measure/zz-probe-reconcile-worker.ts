// PROBE (T9.58f reconcile-pairing; never merged): a restore's reconcile and a whole push in workerd, under a chosen
// pairing, driven by scripts/zz-probe-measure-reconcile.mjs. /prepare builds the live note and the target (untimed);
// /restore and /push land the target once and report what landed.
import type { SerializedEditorState } from 'lexical';
import * as Y from 'yjs';
import { PROBE, type EditMode, type PairMode } from '@moss-multi/core/reconcile';
import { landPush } from '../src/push.ts';
import { bodyState, reconcileBody, type BlockIds } from '../src/reconcile.ts';
import { captureContent, RESTORE_IDENTITY } from '../src/doc/version-content.ts';
import { exportDocMarkdown, importBody } from '../src/server-doc.ts';

const NOTE = 'note-1';
let live: Y.Doc | null = null;
let target: SerializedEditorState | null = null;
let pulled = '';
let after = '';
/** T9.64: the shape's history, as (live block, target block) pairs. */
let history: Array<[number, number]> = [];

const words = (seed: number, count: number): string => {
  // A fixed stream of distinct-looking words, so blocks share little by chance.
  const out: string[] = [];
  let x = (seed * 2654435761) >>> 0;
  for (let k = 0; k < count; k++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out.push(`w${(x >>> 8).toString(36)}`);
  }
  return out.join(' ');
};

/** The live note and what lands on it, each close to `bytes` of markdown. */
function shapes(shape: string, bytes: number): { before: string; after: string } {
  const gaps = /^gaps-(\d+)x(\d+)$/.exec(shape);
  if (gaps) {
    // `count` paragraphs of `per` words. Every run of 100 is changed whole (its first two dropped, the other 98 changed
    // at both ends, two added at its end), with one untouched paragraph between runs: full weighed gaps of 100 by 100.
    const count = Number(gaps[1]);
    const per = Number(gaps[2]);
    const para = (i: number) => `P${i} ${words(i + 1, per)}`;
    const before: string[] = [];
    const next: string[] = [];
    const runs = Math.floor(count / 101);
    for (let i = 0; i < count; i++) {
      before.push(para(i));
      const run = Math.floor(i / 101);
      const at = i % 101;
      if (run >= runs || at === 100) next.push(para(i));
      else {
        if (at >= 2) next.push(`Draft ${para(i)} done`);
        if (at === 99) next.push(`Added ${words(700000 + i, per)}`, `Added ${words(800000 + i, per)}`);
      }
    }
    return { before: before.join('\n\n'), after: next.join('\n\n') };
  }
  if (shape === 'big-blocks') {
    // 100 paragraphs, every one changed at both ends: one run of 100 x 100 changed blocks, all of it weighed.
    const per = Math.floor(bytes / 100 / 8);
    const blocks = Array.from({ length: 100 }, (_, i) => words(i + 1, per));
    return { before: blocks.map((b, i) => `Old${i} ${b} end${i}`).join('\n\n'), after: blocks.map((b, i) => `New${i} ${b} fin${i}`).join('\n\n') };
  }
  if (shape === 'same-start') {
    // 100 paragraphs that all read alike up to their last word, every one changed at its end: the longest scans the
    // shared-ends measure can be made to do.
    const per = Math.floor(bytes / 100 / 8);
    const common = words(7, per);
    return {
      before: Array.from({ length: 100 }, (_, i) => `${common} old${i}`).join('\n\n'),
      after: Array.from({ length: 100 }, (_, i) => `${common} new${i} more`).join('\n\n'),
    };
  }
  // ordinary: short paragraphs; one section of 60 is reorganised (20 dropped, 20 edited at both ends, 20 added on the
  // other side of them), the rest untouched.
  const count = Math.floor(bytes / 250);
  const para = (i: number) => `P${i} ${words(i + 1, 30)}`;
  const before: string[] = [];
  const next: string[] = [];
  const at = Math.floor(count / 2);
  for (let i = 0; i < count; i++) {
    before.push(para(i));
    if (i < at || i >= at + 40) next.push(para(i));
    else if (i >= at + 20) next.push(`Edited ${para(i)} and more`);
  }
  const added = Array.from({ length: 20 }, (_, k) => `Added ${words(900000 + k, 30)}`);
  const cut = next.indexOf(para(at + 40));
  next.splice(cut < 0 ? next.length : cut, 0, ...added);
  return { before: before.join('\n\n'), after: next.join('\n\n') };
}

/** The history of a shape: a target block that carries a live block's `P<i>` (or is index-aligned in the 100-block shapes) came from it. */
function historyOf(shape: string, before: string, next: string): Array<[number, number]> {
  const a = before.split('\n\n');
  const b = next.split('\n\n');
  if (shape === 'big-blocks' || shape === 'same-start') return a.map((_, i) => [i, i] as [number, number]);
  const at = new Map<string, number>();
  a.forEach((text, i) => {
    const m = /^P(\d+) /.exec(text);
    if (m) at.set(m[1]!, i);
  });
  const out: Array<[number, number]> = [];
  b.forEach((text, j) => {
    const m = /^(?:Draft |Edited )?P(\d+) /.exec(text);
    const i = m ? at.get(m[1]!) : undefined;
    if (i !== undefined) out.push([i, j]);
  });
  return out;
}

function docOf(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return doc;
}

function setMode(params: URLSearchParams): boolean {
  const [mode, unrelated = 'diff'] = (params.get('config') ?? 'stock').split(':');
  PROBE.mode = (mode === 'identity' ? 'stock' : mode) as PairMode;
  PROBE.unrelated = unrelated as EditMode;
  return mode === 'identity';
}

/** T9.64: the block ids a version would hold for the target, had the live note been edited from it as `history` says. */
function idsFor(doc: Y.Doc, state: SerializedEditorState): BlockIds {
  const items: Y.Item[] = [];
  for (let item = doc.get('root', Y.XmlText)._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentType) items.push(item);
  const ids: BlockIds = new WeakMap();
  const kids = state.root.children as unknown as object[];
  const by = new Map(history.map(([l, t]) => [t, l]));
  kids.forEach((json, t) => {
    const item = by.has(t) ? items[by.get(t)!] : undefined;
    ids.set(json, item ? `${item.id.client}:${item.id.clock}` : `gone:${t}`);
  });
  return ids;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/ping') return new Response('ok');
    if (pathname === '/gc') {
      (globalThis as { gc?: () => void }).gc?.();
      return new Response('ok');
    }
    if (pathname === '/capture') {
      // T9.64: a version captured from the live note, with block ids or without.
      if (!live) return new Response('prepare first', { status: 409 });
      RESTORE_IDENTITY.capture = searchParams.get('ids') !== '0';
      try {
        const content = captureContent(live, NOTE);
        return Response.json({ lexicalBytes: content.lexical.length, ids: (content.lexical.match(/"__yid"/g) ?? []).length });
      } finally {
        RESTORE_IDENTITY.capture = true;
      }
    }
    if (pathname === '/prepare') {
      live = null;
      target = null;
      const made = shapes(searchParams.get('shape') ?? 'ordinary', Number(searchParams.get('bytes') ?? 2 * 1024 * 1024));
      after = made.after;
      history = historyOf(searchParams.get('shape') ?? 'ordinary', made.before, made.after);
      live = docOf(made.before);
      pulled = exportDocMarkdown(live, NOTE);
      const targetDoc = docOf(made.after);
      target = bodyState(targetDoc);
      targetDoc.destroy();
      return Response.json({ beforeBytes: made.before.length, afterBytes: made.after.length, liveBlocks: bodyState(live).root.children.length, targetBlocks: target.root.children.length });
    }
    if (pathname === '/restore' || pathname === '/push') {
      if (!live || !target) return new Response('prepare first', { status: 409 });
      const identity = setMode(searchParams);
      const items = () => {
        let kept = 0;
        for (let item = live!.get('root', Y.XmlText)._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentType) kept += 1;
        return kept;
      };
      const marks: Y.Item[] = [];
      for (let item = live.get('root', Y.XmlText)._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentType) marks.push(item);
      try {
        if (pathname === '/restore') reconcileBody(live, target, 'probe-restore', undefined, undefined, undefined, undefined, identity ? idsFor(live, target) : undefined);
        else {
          const outcome = landPush(live, NOTE, { base: pulled, newText: `${after}\n`, force: true }, 'probe-push');
          if (!outcome.ok) return new Response(`push refused: ${outcome.reason}`, { status: 500 });
        }
      } catch (error) {
        return new Response(`refused: ${String(error).slice(0, 300)}`, { status: 500 });
      } finally {
        PROBE.mode = 'stock';
        PROBE.unrelated = 'diff';
      }
      return Response.json({ blocksBefore: marks.length, blocksKept: marks.filter((item) => !item.deleted).length, blocksNow: items() });
    }
    return new Response('not found', { status: 404 });
  },
};
