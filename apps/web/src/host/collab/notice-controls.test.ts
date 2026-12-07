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

/**
 * For every element the stack draws: whether an open thread takes a press on it for a click away, and whether the
 * press takes the keyboard. Named by its place, its tag and its own text.
 */
function pressesAnywhere(): Record<string, { keepsThread: boolean; keepsKeyboard: boolean }> {
  return Object.fromEntries([...container.querySelectorAll('*')].map((element, index) => {
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    element.dispatchEvent(down);
    const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join('');
    return [`${index} ${element.tagName.toLowerCase()} ${own}`, { keepsThread: heldControl(element), keepsKeyboard: down.defaultPrevented }];
  }));
}

/** Every element keeps the thread; only a press on a button keeps the keyboard, so a drag on text still selects it. */
const keptAnywhere = (all: Record<string, unknown>) => Object.fromEntries([...container.querySelectorAll('*')].map((element, index) => {
  const key = Object.keys(all)[index];
  return [key, { keepsThread: true, keepsKeyboard: element.closest('button') !== null }];
}));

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

describe('T9.56 a press or a drag anywhere inside a notice the stack draws keeps an open comment thread', () => {
  it('in a refused Suggest window holding a closed suggestion\'s text: its sentence, the card\'s body, the shown text and Copy\'s fallback', async () => {
    offerUnsaved(DOC, ['Kept words']);
    suggestBusy(DOC, () => undefined);
    heardRestore(DOC, { by: 'Ada', point: null });
    await render();
    await press('Recover unsaved text (1)');
    await press('Restore details');
    // This window has no clipboard: Copy shows the text and asks for it to be selected by hand.
    await press('Copy what wasn’t saved');
    expect(container.textContent).toContain('Couldn’t copy. Select the text to copy it.');
    const shown = container.querySelector('pre');
    expect(shown?.textContent).toBe('Kept words');
    expect(heldControl(shown), 'the shown text').toBe(true);
    const all = pressesAnywhere();
    expect(all).toEqual(keptAnywhere(all));
  });

  it('on a card listing several texts, each shown, beside the no-room notice', async () => {
    offerUnsaved(DOC, ['First words']);
    offerUnsaved(DOC, ['Second words'], true);
    await render();
    for (const each of buttons().filter((button) => button.textContent === 'Show text')) await act(async () => each.click());
    expect([...container.querySelectorAll('pre')].map((pre) => pre.textContent)).toEqual(['First words', 'Second words']);
    const all = pressesAnywhere();
    expect(all).toEqual(keptAnywhere(all));
  });
});
