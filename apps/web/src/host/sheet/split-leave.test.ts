// The split pane asks before it leaves a note with pictures still uploading to it, whichever way it goes: its Back and
// Forward, a link in it, "Open in Split Tab", a browser split in its place, closing it (docs/design/sheet-page.md).
// Cancel keeps the note there and its whole batch uploading. @p:note-8
import {
  activeNoteIdAtom, closeSplitPaneAtom, openBrowserSplitAtom, openSplitTabAtom, splitGoBackAtom, splitGoForwardAtom,
  splitNavigateToNoteAtom, splitTabNoteIdAtom,
} from '@moss/shared/state/atoms';
import { noteEntityAtom, noteIdsAtom } from '@moss/shared/state/note-atoms';
import { createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackSheetFill } from './landing.ts';

/** Notes a, b, c and d; the left pane on d, the split on b, reached from a and with c ahead. */
function split() {
  const store = createStore();
  const ids = ['a', 'b', 'c', 'd'];
  ids.forEach((id, i) => {
    store.set(noteEntityAtom(id), {
      id, title: id, createdAt: 1, updatedAt: 10 - i, trashedAt: null, lastOpenedAt: null, folderPath: 'Notes',
      contentType: 'text', links: { outgoing: [], incoming: [] },
    });
  });
  store.set(noteIdsAtom, new Set(ids));
  store.set(activeNoteIdAtom, 'd');
  store.set(openSplitTabAtom, 'a');
  store.set(splitNavigateToNoteAtom, 'b');
  store.set(splitNavigateToNoteAtom, 'c');
  store.set(splitGoBackAtom);
  return store;
}

describe('the split pane leaving a Sheet with pictures uploading @p:note-8', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answering = (answer: boolean) => {
    const confirm = vi.fn(() => answer);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    return confirm;
  };
  const ways: [string, (store: ReturnType<typeof createStore>) => void][] = [
    ['Back', (store) => store.set(splitGoBackAtom)],
    ['Forward', (store) => store.set(splitGoForwardAtom)],
    ['a link', (store) => store.set(splitNavigateToNoteAtom, 'a')],
    ['Open in Split Tab', (store) => store.set(openSplitTabAtom, 'c')],
    ['a browser split', (store) => store.set(openBrowserSplitAtom, { url: 'https://example.com' })],
    ['closing it', (store) => store.set(closeSplitPaneAtom, 'right')],
  ];

  it.each(ways)('%s asks first; Cancel keeps the note and its uploads, leaving anyway stops them', (_way, leave) => {
    const store = split();
    expect(store.get(splitTabNoteIdAtom)).toBe('b');
    const stop = vi.fn();
    const fill = {};
    trackSheetFill(fill, 'b', stop);
    const cancel = answering(false);
    leave(store);
    expect(cancel).toHaveBeenCalledOnce();
    expect(store.get(splitTabNoteIdAtom), 'Cancel keeps the note').toBe('b');
    expect(stop).not.toHaveBeenCalled();
    answering(true);
    leave(store);
    expect(store.get(splitTabNoteIdAtom)).not.toBe('b');
    expect(stop).toHaveBeenCalledOnce();
    trackSheetFill(fill, null, null);
  });

  it('a note with nothing uploading leaves at once', () => {
    const store = split();
    const confirm = answering(false);
    store.set(splitGoForwardAtom);
    expect(store.get(splitTabNoteIdAtom)).toBe('c');
    expect(confirm).not.toHaveBeenCalled();
  });
});
