// @vitest-environment jsdom
// A field's composition (T9.63): it is sized at compositionend against the payload as it is then, so the text it
// leaves there is the draft merged with what a co-editor wrote meanwhile, not the draft alone.
import { payloadText } from '@moss-multi/sync/payload-docs';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { composedText } from './register-input.ts';

vi.mock('./doc-session.ts', () => ({ isSessionDoc: () => false }));

/** A payload holding `text`, and a composition's draft copied from it, as the field's compositionstart makes it. */
function composing(text: string) {
  const doc = new Y.Doc();
  payloadText(doc).insert(0, text);
  const draft = new Y.Doc();
  Y.applyUpdate(draft, Y.encodeStateAsUpdate(doc));
  return { doc, draft };
}

describe('composedText', () => {
  it('merges a co-editor\'s deletion made during the composition', () => {
    const { doc, draft } = composing('seed');
    payloadText(doc).delete(2, 2);
    payloadText(draft).insert(4, 'にほ');
    expect(composedText(doc, draft)).toBe('seにほ');
  });

  it('merges a co-editor\'s insert made during the composition', () => {
    const { doc, draft } = composing('seed');
    payloadText(doc).insert(0, 'xy');
    payloadText(draft).insert(4, 'にほ');
    expect(composedText(doc, draft)).toBe('xyseedにほ');
  });

  it('is the draft when nothing else reached the payload', () => {
    const { doc, draft } = composing('seed');
    payloadText(draft).insert(4, 'にほ');
    expect(composedText(doc, draft)).toBe('seedにほ');
  });
});
