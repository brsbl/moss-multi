// PROBE (T9.58f reconcile-pairing; never merged): a restore's reconcile and a whole push in workerd, under a chosen
// pairing, driven by scripts/zz-probe-measure-reconcile.mjs. /prepare builds the live note and the target (untimed);
// /restore and /push land the target once and report what landed.
import type { SerializedEditorState } from 'lexical';
import * as Y from 'yjs';
import { PROBE, type EditMode, type PairMode } from '@moss-multi/core/reconcile';
import { landPush } from '../src/push.ts';
import { bodyState, reconcileBody } from '../src/reconcile.ts';
import { exportDocMarkdown, importBody } from '../src/server-doc.ts';

const NOTE = 'note-1';
/** T9.64: a full GC when workerd runs with --expose-gc, so a phase's garbage is not counted in the next. */
const collect = () => (globalThis as { gc?: () => void }).gc?.();
let live: Y.Doc | null = null;
let target: SerializedEditorState | null = null;
let pulled = '';
let after = '';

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
  const half = /^edit-half-(\d+)x(\d+)$/.exec(shape);
  if (half) {
    // T9.64: `count` paragraphs of `per` distinct words; every other one has its middle word replaced and a word added
    // at its end, so each edited paragraph is a gap of its own and the text edit runs on half the note.
    const count = Number(half[1]);
    const per = Number(half[2]);
    const para = (i: number) => `P${i} ${words(i + 1, per)}`;
    const before: string[] = [];
    const next: string[] = [];
    for (let i = 0; i < count; i++) {
      before.push(para(i));
      if (i % 2 === 0) next.push(para(i));
      else {
        const parts = para(i).split(' ');
        parts[Math.floor(parts.length / 2)] = `x${i.toString(36)}`;
        next.push(`${parts.join(' ')} more`);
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

function docOf(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return doc;
}

function setMode(params: URLSearchParams): void {
  const [mode, unrelated = 'diff'] = (params.get('config') ?? 'stock').split(':');
  PROBE.mode = mode as PairMode;
  PROBE.unrelated = unrelated as EditMode;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/ping') return new Response('ok');
    if (pathname === '/prepare') {
      live = null;
      target = null;
      const made = shapes(searchParams.get('shape') ?? 'ordinary', Number(searchParams.get('bytes') ?? 2 * 1024 * 1024));
      after = made.after;
      live = docOf(made.before);
      pulled = exportDocMarkdown(live, NOTE);
      const targetDoc = docOf(made.after);
      target = bodyState(targetDoc);
      targetDoc.destroy();
      collect();
      return Response.json({ beforeBytes: made.before.length, afterBytes: made.after.length, liveBlocks: bodyState(live).root.children.length, targetBlocks: target.root.children.length });
    }
    if (pathname === '/restore' || pathname === '/push') {
      if (!live || !target) return new Response('prepare first', { status: 409 });
      setMode(searchParams);
      const items = () => {
        let kept = 0;
        for (let item = live!.get('root', Y.XmlText)._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentType) kept += 1;
        return kept;
      };
      const marks: Y.Item[] = [];
      for (let item = live.get('root', Y.XmlText)._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentType) marks.push(item);
      try {
        if (pathname === '/restore') reconcileBody(live, target, 'probe-restore');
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
      // The write's phase ends at this full GC (the second of the run); /check, after it, is outside the phase.
      collect();
      return Response.json({ blocksBefore: marks.length, blocksKept: marks.filter((item) => !item.deleted).length, blocksNow: items() });
    }
    if (pathname === '/check') {
      if (!live) return new Response('prepare first', { status: 409 });
      const landed = exportDocMarkdown(live, NOTE).trimEnd() === exportDocMarkdown(docOf(after), NOTE).trimEnd();
      live = null;
      target = null;
      collect();
      return Response.json({ landed });
    }
    return new Response('not found', { status: 404 });
  },
};
