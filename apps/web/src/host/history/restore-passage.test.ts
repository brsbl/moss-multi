import { describe, expect, it } from 'vitest';
import { structureOf, type RestorablePassage } from './restore-passage.ts';

const BEFORE = ['Intro.', '', '- item one', '- item two', '- item three', '', '| Fruit | Qty |', '| --- | --- |', '| Apples | 3 |', '| Pears | 5 |', '', 'End.'].join('\n');

const passage = (markdown: string, before: string | null = BEFORE): RestorablePassage => {
  const start = before?.indexOf(markdown) ?? 0;
  return { markdown, start, end: start + markdown.length, whole: true, place: { inline: null, root: null }, context: { before: '', after: '' } };
};
const types = (json: { type: string; children?: unknown[] }): unknown => (json.children ? [json.type, (json.children as { type: string; children?: unknown[] }[]).map(types)] : json.type);

describe('whole lines go back as the blocks they were', () => {
  it('a list item is an item of its list', () => {
    const structure = structureOf(passage('- item three'), BEFORE);
    expect(structure?.parentType).toBe('list');
    expect(structure?.units.map((unit) => unit.type)).toEqual(['listitem']);
    expect(structure?.chain.map((parent) => parent.type)).toEqual(['list']);
  });

  it('a table row is a row of its table, its words in their cells', () => {
    const structure = structureOf(passage('| Pears | 5 |'), BEFORE);
    expect(structure?.parentType).toBe('table');
    expect(structure?.units.map((unit) => unit.type)).toEqual(['tablerow']);
    const shape = JSON.stringify(structure?.units.map(types));
    expect(shape.match(/tablecell/g)).toHaveLength(2);
    expect(JSON.stringify(structure?.units)).toContain('Pears');
    expect(JSON.stringify(structure?.units)).not.toContain('');
  });

  it('a row with no note around it is still a row, not a line of pipes', () => {
    const structure = structureOf(passage('| Pears | 5 |', null), null);
    expect(structure?.parentType).toBe('table');
    expect(structure?.units.map((unit) => unit.type)).toEqual(['tablerow']);
    expect(JSON.stringify(structure?.units)).not.toContain('\uE000');
  });

  for (const [kind, row, cells] of [
    ['an escaped pipe', '| a \\| b | 5 |', 2],
    ['no closing pipe', '| Pears | 5', 2],
  ] as const) {
    it('a row with no note around it and ' + kind + ' is still a row', () => {
      const structure = structureOf(passage(row, null), null);
      expect(structure?.parentType).toBe('table');
      expect(structure?.units.map((unit) => unit.type)).toEqual(['tablerow']);
      expect(JSON.stringify(structure?.units.map(types)).match(/tablecell/g)).toHaveLength(cells);
      expect(JSON.stringify(structure?.units)).not.toMatch(/[\uE000\uE001]/);
    });
  }

  it('a top-level line is a paragraph of the note', () => {
    const structure = structureOf(passage('End.'), BEFORE);
    expect(structure?.parentType).toBe('root');
    expect(structure?.units.map((unit) => unit.type)).toEqual(['paragraph']);
  });
});
