// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { readField, writeField } from '@moss-multi/core/doc-fields';
import { TitleField } from './title-binding.ts';

function mount(doc: Y.Doc) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const field = new TitleField(() => {});
  field.connect({ current: el }, () => {});
  field.show('note');
  field.bind('note', doc);
  field.setOpen(true);
  return { el, field, close: () => { field.unbind(); el.remove(); doc.destroy(); } };
}

describe('title binding', () => {
  it('preserves a peer insertion while IME composition owns the DOM', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Plan', 'seed');
    const { el, field, close } = mount(doc);
    try {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.textContent = 'Plans';
      field.write('Plans');
      doc.getText('title').insert(0, 'Peer ');
      expect(el.textContent).toBe('Plans');
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      expect(readField(doc, 'title')).toBe('Peer Plans');
      expect(el.textContent).toBe('Peer Plans');
    } finally { close(); }
  });

  it('cannot write a previous note after the pane switches identity', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Original', 'seed');
    const { field, close } = mount(doc);
    try {
      field.show('another-note');
      field.write('Wrong note');
      expect(readField(doc, 'title')).toBe('Original');
      expect(field.writable).toBe(false);
    } finally { close(); }
  });

  it('refuses a bridge rename once the pane shows another note, leaving the bound doc unchanged', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Original', 'seed');
    const { el, field, close } = mount(doc);
    try {
      expect(field.writeText('Bound rename'), 'the control: the bound note takes a bridge rename').toBe(true);
      expect(readField(doc, 'title')).toBe('Bound rename');
      field.show('another-note');
      expect(field.writeText('Wrong note')).toBe(false);
      expect(readField(doc, 'title')).toBe('Bound rename');
      expect(el.textContent).toBe('Bound rename');
    } finally { close(); }
  });

  it('title undo removes only local typing, redo restores it, and closed titles cannot undo', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Plan', 'seed');
    const { el, field, close } = mount(doc);
    const undo = (shiftKey = false) => el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'z', metaKey: true, shiftKey, bubbles: true, cancelable: true,
    }));
    try {
      el.textContent = 'Plans'; field.write('Plans');
      doc.getText('title').insert(0, 'Peer ');
      undo();
      expect(readField(doc, 'title')).toBe('Peer Plan');
      expect(el.textContent).toBe('Peer Plan');
      undo(true);
      expect(el.textContent).toBe('Peer Plans');
      field.setOpen(false); undo();
      expect(readField(doc, 'title')).toBe('Peer Plans');
    } finally { close(); }
  });

  it('leaves no selection in a field nobody is in when another origin changes its text', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Plan', 'seed');
    const { el, close } = mount(doc);
    try {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      const range = document.createRange();
      range.setStart(el.firstChild ?? el, 2);
      range.collapse(true);
      selection?.addRange(range);
      expect(document.activeElement, 'the field does not hold the focus').not.toBe(el);
      doc.getText('title').insert(4, ' B');
      expect(el.textContent).toBe('Plan B');
      const anchor = document.getSelection()?.anchorNode ?? null;
      expect(anchor !== null && el.contains(anchor), 'no caret is left in the field for keys to land at').toBe(false);
    } finally { close(); }
  });

  it('keeps the caret, remapped, in a field that holds the focus when another origin changes its text', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Plan', 'seed');
    const { el, close } = mount(doc);
    try {
      el.tabIndex = 0;
      el.focus();
      expect(document.activeElement).toBe(el);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      const range = document.createRange();
      range.setStart(el.firstChild ?? el, 2);
      range.collapse(true);
      selection?.addRange(range);
      doc.getText('title').insert(0, 'A ');
      expect(el.textContent).toBe('A Plan');
      const after = document.getSelection();
      expect(after?.anchorNode && el.contains(after.anchorNode)).toBe(true);
      expect(after?.anchorOffset, 'the caret moves with the text before it').toBe(4);
    } finally { close(); }
  });

  it('leaves no selection in a field nobody is in when a rebind keeps its text', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Plan', 'seed');
    const { el, field, close } = mount(doc);
    const fresh = new Y.Doc();
    writeField(fresh, 'title', 'Plan', 'seed');
    try {
      field.setOpen(false);
      field.unbind();
      const selection = document.getSelection();
      selection?.removeAllRanges();
      const range = document.createRange();
      range.setStart(el.firstChild ?? el, 4);
      range.collapse(true);
      selection?.addRange(range);
      expect(document.activeElement, 'the field does not hold the focus').not.toBe(el);
      field.bind('note', fresh);
      field.setOpen(true);
      expect(el.textContent).toBe('Plan');
      const anchor = document.getSelection()?.anchorNode ?? null;
      expect(anchor !== null && el.contains(anchor), 'no caret is left at the end of the title for keys to land at').toBe(false);
    } finally { close(); fresh.destroy(); }
  });

  it('keeps the caret in a field that holds the focus when a rebind keeps its text', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Plan', 'seed');
    const { el, field, close } = mount(doc);
    const fresh = new Y.Doc();
    writeField(fresh, 'title', 'Plan', 'seed');
    try {
      el.tabIndex = 0;
      el.focus();
      const selection = document.getSelection();
      selection?.removeAllRanges();
      const range = document.createRange();
      range.setStart(el.firstChild ?? el, 2);
      range.collapse(true);
      selection?.addRange(range);
      field.setOpen(false);
      field.unbind();
      field.bind('note', fresh);
      field.setOpen(true);
      expect(document.activeElement).toBe(el);
      const after = document.getSelection();
      expect(after?.anchorNode && el.contains(after.anchorNode)).toBe(true);
      expect(after?.anchorOffset).toBe(2);
    } finally { close(); fresh.destroy(); }
  });

  it('renders a literal Untitled without treating it as a placeholder', () => {
    const doc = new Y.Doc();
    writeField(doc, 'title', 'Untitled', 'seed');
    const { el, close } = mount(doc);
    try { expect(el.textContent).toBe('Untitled'); } finally { close(); }
  });
});
