import { describe, expect, it } from 'vitest';
import { strikeLine, struckMarkdown, struckPassages, plainText } from './struck.ts';

describe('the deletion view strikes the removed words inside their own markdown', () => {
  it('keeps each line\'s markers outside the marks', () => {
    expect(strikeLine('- item three')).toBe('- ~~item three~~');
    expect(strikeLine('## A heading')).toBe('## ~~A heading~~');
    expect(strikeLine('- [ ] a task')).toBe('- [ ] ~~a task~~');
    expect(strikeLine('| Pears | 5 |')).toBe('| ~~Pears~~ | ~~5~~ |');
    expect(strikeLine('| --- | --- |')).toBe('| --- | --- |');
  });

  it('strikes passages where they were, never inside code', () => {
    const before = 'Intro.\n\n- one\n- two\n\nKeep this and drop that.\n\n' + '\x60\x60\x60\ncode line\n\x60\x60\x60';
    const passage = (markdown: string) => ({ markdown, start: before.indexOf(markdown), end: before.indexOf(markdown) + markdown.length });
    expect(struckMarkdown(before, [passage('- two'), passage('drop that'), passage('code line')])).toBe(
      'Intro.\n\n- one\n- ~~two~~\n\nKeep this and ~~drop that~~.\n\n' + '\x60\x60\x60\ncode line\n\x60\x60\x60',
    );
  });

  it('shows the passages alone when the note as it was is no longer kept', () => {
    expect(struckPassages([{ markdown: 'One line.' }, { markdown: '- a\n- b' }])).toBe('~~One line.~~\n\n- ~~a~~\n- ~~b~~');
  });
});

describe('plain words for the history list', () => {
  it('shows a table row as its cells, code as its text, and no marks', () => {
    expect(plainText('| Pears | 5 |')).toBe('Pears, 5');
    expect(plainText('\u0060\u0060\u0060javascript\nconst a = 1;\n\u0060\u0060\u0060')).toBe('const a = 1;');
    expect(plainText('- **Bold** and [a link](https://example.com) and ~~gone~~')).toBe('Bold and a link and gone');
    expect(plainText('## A heading')).toBe('A heading');
  });
});
