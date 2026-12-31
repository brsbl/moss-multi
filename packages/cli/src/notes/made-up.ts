// Made-up moss notes for the notes sync's tests, and edits on them located by the exact text of one line. Nothing
// here is anyone's note: every word comes from the list below and a seeded generator.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export function rng(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export const pickWith = (r: () => number) => <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
const F3 = '\x60\x60\x60';
const WORDS = ['amber', 'basil', 'cedar', 'delta', 'ember', 'fable', 'garnet', 'harbor', 'indigo', 'juniper', 'kestrel', 'lumen', 'meadow', 'nectar', 'orchid', 'pebble', 'quartz', 'raven', 'saffron', 'thistle', 'umber', 'velvet', 'willow', 'yarrow', 'zephyr', 'marble', 'lantern', 'copper', 'silver', 'meridian', 'harvest', 'canyon', 'glacier', 'summit', 'prairie', 'orchard', 'beacon', 'compass', 'ridge', 'falcon', 'tundra', 'mosaic', 'ribbon', 'cobalt', 'linen', 'sorrel', 'tamarind', 'walnut'];

/** text without the newlines it ends with. */
const noEnd = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') end--;
  return text.slice(0, end);
};

/** The body and the properties block of a server text, apart. */
function splitProps(text: string): [string, string] {
  if (!text.startsWith('---\n')) return ['', text];
  const end = text.indexOf('\n---', 4);
  if (end < 0) return ['', text];
  const close = text.indexOf('\n', end + 1);
  return close < 0 ? [text, ''] : [text.slice(0, close + 1), text.slice(close + 1)];
}

/**
 * Markdown as a server's converter writes it, for tests: an underscore inside a word escaped, a blank line before and
 * after a table, - for every bullet and no nesting, one blank line between blocks, a fence's language spelled out,
 * a flow list of tags as a block list, and no newline at the end. Writing it twice changes nothing.
 */
export function serverSpelling(text: string): string {
  const [props, body] = splitProps(text);
  const p = props.replace(/^(\w+): \[([^\]\n]*)\]$/gm, (_, key: string, list: string) => key + ':' + list.split(',').map((x) => '\n  - ' + x.trim()).join(''));
  let b = body
    .replace(/([A-Za-z0-9])(?<!\\)_(?=[A-Za-z0-9])/g, '$1\\_')
    .replace(/^([^|\n].*)\n(\| )/gm, '$1\n\n$2')
    .replace(/^(\|.*\|)\n([^|\n])/gm, '$1\n\n$2')
    .replace(/^[ \t]*[-*+] (?!\[)/gm, '- ')
    .replace(/^\x60\x60\x60\n(?=[^\n\x60])/gm, '\x60\x60\x60plaintext\n')
    .replace(/\n{3,}/g, '\n\n');
  b = noEnd(b);
  return p + b;
}

/** The same Markdown as an app's editor exports it: no escape inside a word, no blank line before a table. */
export function editorSpelling(text: string): string {
  const [props, body] = splitProps(text);
  return props + noEnd(body.replace(/\\_/g, '_').replace(/^([^|\n].*)\n\n(\| )/gm, '$1\n$2'));
}

function hex(r: () => number, n: number) { let s = ''; for (let i = 0; i < n; i++) s += Math.floor(r() * 16).toString(16); return s; }
const uuid = (r: () => number) => [hex(r, 8), hex(r, 4), '4' + hex(r, 3), '8' + hex(r, 3), hex(r, 12)].join('-');

/** Writes n made-up Moss notes (own folder, meta.json, some comments.json) under root. */
export function generate(root: string, n: number, seed = 5) {
  const r = rng(seed); const pick = pickWith(r);
  const words = (k: number) => Array.from({ length: k }, () => pick(WORDS));
  const sentence = (k: number) => { const w = words(k); w[0] = w[0]!.charAt(0).toUpperCase() + w[0]!.slice(1); return w.join(' ') + '.'; };
  const folders = ['Alpha', 'Beta', 'Gamma/Inner', 'Archive/Old', 'Archive/Older/Deep', 'Projects/Two'];
  for (let i = 0; i < n; i++) {
    const title = 'Note ' + i + ' ' + pick(WORDS);
    const dir = join(root, pick(folders), title);
    mkdirSync(dir, { recursive: true });
    const id = uuid(r);
    const comments: Record<string, unknown> = {};
    const lines: string[] = [];
    if (r() < 0.7) {
      // Properties in the order a person left them: tags first, or after the description, as a flow or block list.
      const tags = r() < 0.5 ? ['tags: [' + pick(WORDS) + ', ' + pick(WORDS) + ']'] : ['tags:', '  - ' + pick(WORDS)];
      const tagsFirst = r() < 0.3;
      lines.push('---', ...(tagsFirst ? tags : []), 'status: draft');
      lines.push("created_date: '2026-0" + (1 + Math.floor(r() * 9)) + "-1" + Math.floor(r() * 9) + "'");
      lines.push(r() < 0.5 ? "description: '" + sentence(6) + "'" : 'description: ' + sentence(6));
      if (r() < 0.12) lines.push('summary: ' + words(3).join(' ') + ' #' + pick(WORDS) + ' ' + words(3).join(' '));
      lines.push(...(tagsFirst ? [] : tags), '---');
    }
    lines.push('# ' + title, '');
    const blocks = 8 + Math.floor(r() * 16);
    const withComments = r() < 0.4; const withLegacy = r() < 0.15;
    for (let b = 0; b < blocks; b++) {
      const k = r();
      if (k < 0.3 && withComments && r() < 0.35) {
        const cid = uuid(r);
        comments[cid] = { text: sentence(5), createdAt: 1767225600000, updatedAt: 1767225600000, source: 'user' };
        lines.push(sentence(4) + ' %%m:' + cid + ':start%%' + words(4).join(' ') + '%%m:' + cid + ':end%% ' + sentence(6).toLowerCase(), '');
      } else if (k < 0.3) {
        let s = sentence(8 + Math.floor(r() * 12));
        const v = r();
        if (v < 0.08) s = s.replace(/\.$/, ' with a snake_case_name.');
        else if (v < 0.14) s = s.replace(/\.$/, ' about ~' + Math.floor(r() * 90) + ' items.');
        else if (v < 0.2) s = '**' + pick(WORDS) + '** **' + pick(WORDS) + '** ' + s;
        else if (v < 0.28) s = s.replace(/\.$/, ' named ' + pick(WORDS) + '\\_' + pick(WORDS) + '.');
        // Extra blank lines after it, as a person leaves them.
        lines.push(s, '', ...(r() < 0.15 ? ['', ''] : []));
      } else if (k < 0.38) lines.push('## ' + sentence(3).replace('.', ''), '');
      else if (k < 0.48) {
        // Bullets as people write them: - or *, some nested under the one before.
        const m = 2 + Math.floor(r() * 4); const mark = r() < 0.4 ? '* ' : '- ';
        for (let j = 0; j < m; j++) lines.push((j > 0 && r() < 0.3 ? '  ' : '') + mark + sentence(4 + Math.floor(r() * 5)));
        lines.push('');
      }
      else if (k < 0.53) { const m = 2 + Math.floor(r() * 3); for (let j = 0; j < m; j++) lines.push((j + 1) + '. ' + sentence(5)); lines.push(''); }
      else if (k < 0.6) { const m = 2 + Math.floor(r() * 4); for (let j = 0; j < m; j++) lines.push('- [' + (r() < 0.4 ? 'x' : ' ') + '] ' + sentence(4)); lines.push(''); }
      else if (k < 0.68) {
        // A table right under the line before it, or after a blank line.
        if (r() < 0.5 && lines[lines.length - 1] === '' && lines.length > 1 && !/^(```|#|\||---)/.test(lines[lines.length - 2]!)) lines.pop();
        lines.push('| ' + words(3).join(' | ') + ' |', '| --- | --- | --- |'); const m = 2 + Math.floor(r() * 4); for (let j = 0; j < m; j++) lines.push('| ' + [sentence(2), sentence(3), pick(WORDS)].join(' | ') + ' |'); lines.push(''); }
      else if (k < 0.73) lines.push('> ' + sentence(9), '');
      else if (k < 0.78) lines.push(F3 + 'moss-callout', 'info', sentence(10), F3, '');
      else if (k < 0.86) lines.push(F3 + 'moss-html', '<div class="note-card"><p>' + sentence(7) + '</p></div>', F3, '');
      else if (k < 0.88) lines.push(F3 + (r() < 0.5 ? 'text' : ''), words(6).join(' '), F3, '');
      else if (k < 0.9) lines.push('   +-------+', '   | ' + pick(WORDS) + ' |', '   +-------+', '');
      else if (withComments && k < 0.97) {
        const cid = uuid(r);
        comments[cid] = { text: sentence(5), createdAt: 1767225600000, updatedAt: 1767225600000, source: 'user' };
        lines.push('%%m:' + cid + ':start%%' + words(3).join(' ') + '%%m:' + cid + ':end%% ' + sentence(6).toLowerCase(), '');
      } else if (withLegacy) {
        const cid = 'c' + Math.floor(r() * 99);
        comments[cid] = { text: sentence(4), createdAt: 1767225600000, updatedAt: 1767225600000, source: 'user' };
        lines.push('{%c:' + cid + '%}' + words(3).join(' ') + '{%/c%} ' + sentence(6).toLowerCase(), '');
      } else lines.push(sentence(10), '');
    }
    // Some notes end with no newline.
    writeFileSync(join(dir, title + '.md'), r() < 0.3 ? noEnd(lines.join('\n')) : lines.join('\n'));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, title, createdAt: 1767225600, updatedAt: 1767225600, folderPath: relative(root, dirname(dir)) }, null, 2));
    if (Object.keys(comments).length) writeFileSync(join(dir, 'comments.json'), JSON.stringify(comments, null, 2));
  }
}

// ---- file-level edits, located by the exact text of one line
export interface Op { kind: string; anchor: string; word?: string; to?: string; cell?: number; lines?: string[]; title?: string }
export interface Classes { [k: string]: number[] }
export function classify(text: string): Classes {
  const L = text.split('\n');
  const c: Classes = { para: [], heading: [], bullet: [], numbered: [], check: [], row: [], quote: [], callout: [], html: [], marker: [], legacy: [], fm: [] };
  let fm = L[0] === '---'; let fence: string | null = null; let calloutHead = false;
  L.forEach((l, i) => {
    if (fm) { if (i > 0 && l === '---') { fm = false; return; } if (/^status: \w+$/.test(l)) c.fm!.push(i); return; }
    const open = /^\s*(\x60\x60\x60|~~~)\s*([\w-]*)/.exec(l);
    if (open) { if (fence === null) { fence = open[2] || 'code'; calloutHead = fence === 'moss-callout'; } else fence = null; return; }
    if (fence === 'moss-callout') { if (calloutHead) { calloutHead = false; return; } if ((l.match(/[A-Za-z]{4,}/g) ?? []).length >= 2) c.callout!.push(i); return; }
    if (fence === 'moss-html') { if (/[A-Za-z]{4}/.test(l.slice(l.indexOf('<p>') + 3).split('<')[0] ?? '') && l.includes('<p>')) c.html!.push(i); return; }
    if (fence !== null) return;
    if (l.includes('{%c:')) { c.legacy!.push(i); return; }
    if (l.includes('%%m:')) { c.marker!.push(i); return; }
    if (/^#\s/.test(l)) return;
    if (/^\s*[-*+]\s+\[[ xX]\]\s+\S/.test(l)) c.check!.push(i);
    else if (/^\s*[-*+]\s+[A-Za-z]/.test(l)) c.bullet!.push(i);
    else if (/^\s*\d+\.\s+[A-Za-z]/.test(l)) c.numbered!.push(i);
    else if (/^\|.*\|\s*$/.test(l) && !/^\|[\s:|-]+\|\s*$/.test(l) && !l.includes('\\|') && !l.includes('\x60') && !l.includes('![')) c.row!.push(i);
    else if (/^#{2,4}\s+\S/.test(l)) c.heading!.push(i);
    else if (/^>\s+[A-Za-z]/.test(l)) c.quote!.push(i);
    else if (/^[A-Z*][^|]*\b[A-Za-z]{4,}\b.*\b[A-Za-z]{4,}\b.*\b[A-Za-z]{4,}\b/.test(l) && !/^\s/.test(l)) c.para!.push(i);
  });
  return c;
}
const unique = (L: string[], i: number) => L.filter((x) => x === L[i]).length === 1;
const plainWords = (s: string) => [...s.matchAll(/\b[A-Za-z]{4,}\b/g)].map((m) => m[0]).filter((w) => !/^(proto|agent|desk)/.test(w));

/** One edit of a kind, or null. exclude: anchors not to use. */
export function pickOp(text: string, kind: string, r: () => number, token: string, exclude: Set<string> = new Set(), mustExistIn?: string): Op | null {
  const pick = pickWith(r); const L = text.split('\n'); const c = classify(text);
  const other = mustExistIn?.split('\n');
  const ok = (i: number) => unique(L, i) && !exclude.has(L[i]!) && (!other || other.filter((x) => x === L[i]).length === 1);
  const from = (k: string) => (c[k] ?? []).filter(ok);
  const wordIn = (k: string, region?: (l: string) => string): Op | null => {
    const xs = from(k); if (!xs.length) return null; const i = pick(xs); const ws = plainWords(region ? region(L[i]!) : L[i]!); if (!ws.length) return null;
    return { kind, anchor: L[i]!, word: pick(ws), to: token };
  };
  switch (kind) {
    case 'word': return wordIn('para');
    case 'quote': return wordIn('quote');
    case 'callout': return wordIn('callout');
    case 'html': return wordIn('html', (l) => l.split('<').map((part, k) => (k === 0 ? part : part.slice(part.indexOf('>') + 1))).join(' '));
    case 'marker': return wordIn('marker', (l) => l.slice(l.lastIndexOf('%%') + 2));
    case 'marker-inside': return wordIn('marker', (l) => l.slice(l.indexOf(':start%%') + 8, l.lastIndexOf('%%m:')));
    case 'legacy': return wordIn('legacy', (l) => l.slice(l.lastIndexOf('%}') + 2));
    case 'line': { const xs = from('para'); if (!xs.length) return null; return { kind, anchor: L[pick(xs)]!, to: 'Proto line ' + token + ' replaces this sentence.' }; }
    case 'cell': { const xs = from('row'); if (!xs.length) return null; const i = pick(xs); const cells = L[i]!.split('|'); const idx = cells.map((_, k) => k).filter((k) => k > 0 && k < cells.length - 1 && /[A-Za-z]/.test(cells[k]!)); if (!idx.length) return null; return { kind, anchor: L[i]!, cell: pick(idx), to: token }; }
    case 'item': { const xs = from('bullet'); if (!xs.length) return null; const i = pick(xs); const m = /^(\s*[-*+])\s+/.exec(L[i]!)!; return { kind, anchor: L[i]!, lines: [m[1] + ' Proto item ' + token] }; }
    case 'check': { const xs = from('check'); if (!xs.length) return null; return { kind, anchor: L[pick(xs)]! }; }
    case 'section': { const xs = from('heading'); if (!xs.length) return null; return { kind, anchor: L[pick(xs)]!, lines: ['## Proto section ' + token, '', 'Proto section text ' + token + '.', ''] }; }
    case 'delete': { const xs = [...from('bullet'), ...from('row'), ...from('para')]; if (!xs.length) return null; return { kind, anchor: L[pick(xs)]! }; }
    case 'fm': { const xs = from('fm'); if (!xs.length) return null; return { kind, anchor: L[pick(xs)]!, to: 'status: ' + token }; }
    case 'title': { const t = L.find((l) => /^# \S/.test(l)); if (!t) return null; return { kind, anchor: t, title: t.slice(2) + ' ' + token }; }
  }
  return null;
}

/** Applies op to text; null when its line is not there exactly once. */
export function applyOp(text: string, op: Op): string | null {
  const L = text.split('\n'); const idx = L.map((l, i) => (l === op.anchor ? i : -1)).filter((i) => i >= 0);
  if (idx.length !== 1) return null; const i = idx[0]!; const l = L[i]!;
  const swap = (s: string, w: string, t: string) => { const m = new RegExp('\\b' + w + '\\b').exec(s); return m ? s.slice(0, m.index) + t + s.slice(m.index + w.length) : null; };
  switch (op.kind) {
    case 'word': case 'quote': case 'callout': case 'html': case 'legacy': case 'marker': case 'marker-inside': {
      let at: number;
      if (op.kind === 'marker') at = l.lastIndexOf('%%') + 2; else if (op.kind === 'legacy') at = l.lastIndexOf('%}') + 2; else if (op.kind === 'marker-inside') at = l.indexOf(':start%%') + 8; else at = 0;
      const head = l.slice(0, at); const rest = swap(l.slice(at), op.word!, op.to!); if (rest === null) return null; L[i] = head + rest; break;
    }
    case 'line': L[i] = op.to!; break;
    case 'cell': { const cells = l.split('|'); cells[op.cell!] = ' ' + op.to! + ' '; L[i] = cells.join('|'); break; }
    case 'item': L.splice(i + 1, 0, ...op.lines!); break;
    case 'check': L[i] = l.replace(/\[([ xX])\]/, (_, s) => (s === ' ' ? '[x]' : '[ ]')); break;
    case 'section': L.splice(i, 0, ...op.lines!); break;
    case 'delete': { const para = !/^\s*([-+|]|\*\s)/.test(l); L.splice(i, para && L[i + 1] === '' ? 2 : 1); break; }
    case 'fm': L[i] = op.to!; break;
    case 'title': L[i] = '# ' + op.title!; break;
  }
  return L.join('\n');
}
/** The lines of the result an op wrote (for judging), as text. */
export function opLines(op: Op): string[] {
  return [op.anchor, ...(op.lines ?? []), ...(op.to ? [op.to] : [])];
}

