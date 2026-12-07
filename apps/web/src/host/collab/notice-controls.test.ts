// @vitest-environment jsdom
// Every control of the pane's notice stack leaves an open comment thread and what is typed in it alone (T9.56): the
// thread does not take a press on it for a click away (held.ts's heldControl), and the press keeps the keyboard where
// it is.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { heldControl } from '../comments/held.ts';
import { NoticeStack } from './NoticeStack.tsx';
import { dismissRestoreNotice, heardRestore } from './restore-notice.ts';
import { clearSuggestBusy, dismissUnsaved, offerUnsaved, suggestBusy, unsavedOf } from './suggest/mode.ts';
import { clearTerminal, setTerminal } from './terminal.ts';

const DOC = 'doc-notice-controls';
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const payload of unsavedOf(DOC)) dismissUnsaved(DOC, payload.id);
  dismissUnsaved(DOC);
  clearSuggestBusy(DOC);
  dismissRestoreNotice(DOC);
  clearTerminal(DOC);
});

const buttons = () => [...container.querySelectorAll('button')];
const labels = () => buttons().map((button) => button.textContent);

async function render(): Promise<void> {
  await act(async () => root.render(createElement(NoticeStack, { docId: DOC })));
}

async function press(label: string): Promise<void> {
  const button = buttons().find((each) => each.textContent === label);
  if (!button) throw new Error(`no "${label}" in ${JSON.stringify(labels())}`);
  await act(async () => button.click());
}

/** For each control: whether an open thread takes a press on it for a click away, and whether the press takes the keyboard. */
function presses(): Record<string, { keepsThread: boolean; keepsKeyboard: boolean }> {
  return Object.fromEntries(buttons().map((button, index) => {
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    button.dispatchEvent(down);
    return [`${index} ${button.textContent}`, { keepsThread: heldControl(button), keepsKeyboard: down.defaultPrevented }];
  }));
}

const everyKept = (all: Record<string, unknown>) => Object.fromEntries(Object.keys(all).map((key) => [key, { keepsThread: true, keepsKeyboard: true }]));

describe('T9.56 a press on any control of the notice stack keeps an open comment thread', () => {
  it('in a refused Suggest window holding a closed suggestion\'s text, with a peer\'s restore: the lead, the card and the restore details', async () => {
    offerUnsaved(DOC, ['Kept words']);
    suggestBusy(DOC, () => undefined);
    heardRestore(DOC, { by: 'Ada', point: null });
    await render();
    await press('Recover unsaved text (1)');
    await press('Restore details');
    await press('Show text');
    expect(labels()).toEqual(['Copy what wasn’t saved', 'Hide text', 'Dismiss', 'Dismiss', 'Recover unsaved text (1)', 'Restore details', 'Retry']);
    const all = presses();
    expect(all).toEqual(everyKept(all));
  });

  it('at the connection limit, and on a card listing several texts beside the no-room notice', async () => {
    offerUnsaved(DOC, ['First words']);
    setTerminal(DOC, 'conn-limit');
    await render();
    expect(labels()).toEqual(['Recover unsaved text (1)', 'Retry']);
    let all = presses();
    expect(all).toEqual(everyKept(all));

    clearTerminal(DOC);
    offerUnsaved(DOC, ['Second words'], true);
    await render();
    expect(labels()).toEqual(['Copy', 'Show text', 'Dismiss', 'Copy', 'Show text', 'Dismiss']);
    all = presses();
    expect(all).toEqual(everyKept(all));
  });

  it('on the no-room notice alone, and on a peer\'s restore alone', async () => {
    offerUnsaved(DOC, [], true);
    await render();
    expect(labels()).toEqual(['Dismiss']);
    let all = presses();
    expect(all).toEqual(everyKept(all));

    dismissUnsaved(DOC);
    heardRestore(DOC, { by: 'Ada', point: null });
    await render();
    expect(labels()).toEqual(['Dismiss']);
    all = presses();
    expect(all).toEqual(everyKept(all));
  });
});
