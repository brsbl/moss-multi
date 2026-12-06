// PROBE (T9.64; never merged): does a push's own diff (the merge's edits of the pulled base into the pushed file) say
// which block of the file is which block of the note? For each base block: the characters it keeps, and the file
// block they land in.
import { describe, it } from 'vitest';
import { editsOf } from './merge.ts';

function provenance(base: string, next: string): Array<{ block: string; keeps: number; landsIn: string[] }> {
  const edits = editsOf(base, next);
  // Map every kept base character to its position in `next`.
  const kept = new Map<number, number>();
  let at = 0;
  let shift = 0;
  for (const edit of edits) {
    for (let k = at; k < edit.start; k++) kept.set(k, k + shift);
    shift += edit.text.length - (edit.end - edit.start);
    at = edit.end;
  }
  for (let k = at; k < base.length; k++) kept.set(k, k + shift);
  const blocksOf = (text: string) => {
    const out: Array<[number, number, string]> = [];
    let from = 0;
    for (const part of text.split('\n\n')) {
      out.push([from, from + part.length, part]);
      from += part.length + 2;
    }
    return out;
  };
  const nextBlocks = blocksOf(next);
  return blocksOf(base).map(([from, to, text]) => {
    const lands = new Map<string, number>();
    let keeps = 0;
    for (let k = from; k < to; k++) {
      const j = kept.get(k);
      if (j === undefined || /\s/.test(base[k]!)) continue;
      keeps += 1;
      const target = nextBlocks.find(([s, e]) => j >= s && j < e);
      if (target) lands.set(target[2].slice(0, 30), (lands.get(target[2].slice(0, 30)) ?? 0) + 1);
    }
    return { block: text.slice(0, 40), keeps, landsIn: [...lands].map(([name, n]) => `${n} in "${name}"`) };
  });
}

const TAIL = 'Tail line.';
const SHAPES: Array<[string, string, string]> = [
  ['P3: two paragraphs dropped above an edited summary, two added below', ['Notes from the call', 'Open points from last week', 'Summary: the launch moves to May.', TAIL].join('\n\n'), ['Summary, first draft: the launch moves to May, we think.', 'Next steps are with Sam', 'Budget review is on Friday', TAIL].join('\n\n')],
  ['X1: a line removed above a paragraph whose day changes', ['Next steps', 'The next steps are with Sam: call the vendor on Friday and confirm the date.', TAIL].join('\n\n'), ['The next steps are with Sam: call the vendor on Monday and confirm the date.', TAIL].join('\n\n')],
  ['D: a paragraph dropped above a paragraph with two in five words replaced, one added below', ['The audit found three open issues in the billing code and two in the importer.', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', TAIL].join('\n\n'), ['Sam will write the launch plan and send it to the design team before the meeting on Friday.', 'Our support queue doubled after the last release went out to every customer.', TAIL].join('\n\n')],
  ['D, nothing added', ['The audit found three open issues in the billing code and two in the importer.', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', TAIL].join('\n\n'), ['Sam will write the launch plan and send it to the design team before the meeting on Friday.', TAIL].join('\n\n')],
];

describe('PROBE T9.64 a push diff as identity', () => {
  it('PROBE-PROVENANCE: where each base block\'s kept characters land in the pushed file', () => {
    for (const [name, base, next] of SHAPES) console.log(`PROBE-PROVENANCE ${JSON.stringify({ name, edits: editsOf(base, next).map((e) => [e.start, e.end, e.text.slice(0, 40)]), blocks: provenance(base, next) })}`);
  });
});
