// A block only the colon-quoting read accepts (deviation 49): kept as the file wrote it when a property is added above
// the others, its observers told of a change to only a comment, and each import and export reading the YAML once.
import jsYaml from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { observeField, readField, writeField } from './doc-fields.ts';

afterEach(() => vi.restoreAllMocks());

describe('a block kept as the file wrote it', () => {
  it('stays as written when the file adds a property above the others', () => {
    const doc = new Y.Doc();
    writeField(doc, 'frontmatter', 'title: Plan\n', 'file');
    const file = 'description: Build: now\ntitle: Plan\n';
    writeField(doc, 'frontmatter', file, 'file');
    expect(readField(doc, 'frontmatter')).toBe(file);
  });

  it('tells its observers when only a comment changes', () => {
    const doc = new Y.Doc();
    writeField(doc, 'frontmatter', 'description: How it is made: specs first\ntype: plan\n', 'file');
    const seen: string[] = [];
    observeField(doc, 'frontmatter', (text) => seen.push(text));
    const file = 'description: How it is made: specs first\n# reviewed\ntype: plan\n';
    writeField(doc, 'frontmatter', file, 'file');
    expect(seen).toEqual([file]);
    expect(readField(doc, 'frontmatter')).toBe(file);
  });

  it('reads the YAML once per import, and not again on a second export', () => {
    const load = vi.spyOn(jsYaml, 'load');
    const doc = new Y.Doc();
    writeField(doc, 'frontmatter', 'title: Plan\ntype: plan\n', 'file');
    expect(load).toHaveBeenCalledTimes(1);
    writeField(doc, 'frontmatter', 'description: How it is made: specs first\n', 'file');
    readField(doc, 'frontmatter');
    load.mockClear();
    readField(doc, 'frontmatter');
    expect(load).not.toHaveBeenCalled();
  });
});
