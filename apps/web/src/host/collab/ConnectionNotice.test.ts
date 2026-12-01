// @vitest-environment jsdom
// The connection notice's sentence for a note that ended: a note moved to Trash says so, and adds that the last change
// was not saved exactly while this window's session holds writes the server never acknowledged.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TerminalReason } from '@moss-multi/protocol/dom-contract';
import { publishUnacked } from './connection.ts';
import { useNotice } from './ConnectionNotice.tsx';
import { clearTerminal, setTerminal } from './terminal.ts';

const DOC = 'doc-notice';
const owner = {};
let root: Root;
let container: HTMLElement;

function Probe() {
  return createElement('p', null, useNotice(DOC)?.message ?? '');
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  publishUnacked(DOC, owner, null);
  clearTerminal(DOC);
});

/** The notice's sentence once the doc ended for `reason`, with the session's unacked writes as given (none: no session). */
async function sentence(reason: TerminalReason, unacked: boolean | null): Promise<string | null> {
  if (unacked !== null) publishUnacked(DOC, owner, unacked);
  setTerminal(DOC, reason);
  await act(async () => root.render(createElement(Probe)));
  return container.textContent;
}

describe('the connection notice of a note that ended', () => {
  it('says the last change was not saved when a note moved to Trash leaves unacknowledged writes', async () => {
    expect(await sentence('deleted', true)).toBe('This note was moved to Trash. Your last change was not saved.');
  });

  it('says only that the note moved to Trash when every write was acknowledged, or no session is published', async () => {
    expect(await sentence('deleted', false)).toBe('This note was moved to Trash.');
    publishUnacked(DOC, owner, null);
    expect(await sentence('deleted', null)).toBe('This note was moved to Trash.');
  });

  it.each([
    ['revoked', 'Your access to this note has ended.'],
    ['unavailable', 'This note is unavailable.'],
    ['conn-limit', 'This note has reached its connection limit. Close another window, then retry.'],
    ['outdated', 'Moss has been updated. Reload to keep editing.'],
  ] as const)('keeps the sentence of %s whatever is unacknowledged', async (reason, copy) => {
    expect(await sentence(reason, true)).toBe(copy);
  });
});
