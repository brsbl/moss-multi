import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { integrates, leftText, partsOf, typedRuns } from './words.ts';

/** A note as the binding writes it: the root XmlText holding one XmlText per paragraph. */
function note(...paragraphs: string[]): { doc: Y.Doc; blocks: Y.XmlText[] } {
  const doc = new Y.Doc();
  const root = doc.get('root', Y.XmlText);
  const blocks = paragraphs.map((text) => {
    const block = new Y.XmlText();
    root.insertEmbed(root.length, block);
    block.insert(0, text);
    return block;
  });
  return { doc, blocks };
}

/** Every update `doc› emits while `write› runs. */
function writes(doc: Y.Doc, write: () => void): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const keep = (update: Uint8Array) => updates.push(update);
  doc.on('update', keep);
  write();
  doc.off('update', keep);
  return updates;
}

describe('the words an unsent edit holds', () => {
  it('reads what was typed, block by block, in the body, the title and the properties, without the note around it', () => {
    const { doc, blocks } = note('Already on the server.', 'Second line.');
    const updates = writes(doc, () => {
      blocks[0].insert(blocks[0].length, ' Typed offline');
      doc.getText('title').insert(0, 'Plans');
      doc.getMap('frontmatter').set('status', 'draft');
    });
    const parts = updates.flatMap((update) => partsOf(doc, update));
    const text = leftText(parts, updates);
    expect(text).toContain('Typed offline');
    expect(text).toContain('Plans');
    expect(text).toContain('status: draft');
    expect(text.join('\n'), 'nothing the server already had').not.toContain('Already on the server');
    expect(text.join('\n')).not.toContain('Second line');
  });

  it('leaves out what was typed and then deleted before it was sent', () => {
    const { doc, blocks } = note('');
    const typed = writes(doc, () => blocks[0].insert(0, 'Keep this, not that'));
    const parts = typed.flatMap((update) => partsOf(doc, update));
    const deleted = writes(doc, () => blocks[0].delete('Keep this'.length, ', not that'.length));
    expect(leftText(parts, [...typed, ...deleted])).toEqual(['Keep this']);
  });

  it('a suggestion op is read without its fork: the strings it inserts, run by run', () => {
    const { doc, blocks } = note('Body.');
    const [update] = writes(doc, () => blocks[0].insert(5, ' suggested words'));
    expect(typedRuns(update).join('')).toContain('suggested words');
  });

  it('an update integrates only when the doc holds everything it builds on', () => {
    const { doc: source, blocks } = note('Base.');
    const base = Y.encodeStateAsUpdate(source);
    const [first] = writes(source, () => blocks[0].insert(5, ' one'));
    const [second] = writes(source, () => blocks[0].insert(9, ' two'));
    const target = new Y.Doc();
    Y.applyUpdate(target, base);
    expect(integrates(target, second), 'it needs the first write, which the target never got').toBe(false);
    expect(integrates(target, first)).toBe(true);
    Y.applyUpdate(target, first);
    expect(integrates(target, second)).toBe(true);
  });
});
