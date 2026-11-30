// @vitest-environment jsdom
// The connection notice's sentence for a note that ended: a note moved to Trash says so, and adds that the last change
// was not saved exactly while this window's session holds writes the server never acknowledged.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONNECTION_BANNER_ATTR, type TerminalReason } from '@moss-multi/protocol/dom-contract';
import { publishConnection, type DocConnection } from './connection.ts';
import { ConnectionNotice } from './ConnectionNotice.tsx';
import { clearTerminal, setTerminal } from './terminal.ts';

const DOC = 'doc-notice';
const owner = {};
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
  publishConnection(DOC, owner, null);
  clearTerminal(DOC);
});

/** The banner's sentence once the doc ended for `reason`, with the session's unacked writes as given (none: no session). */
async function sentence(reason: TerminalReason, unacked: boolean | null): Promise<string | null> {
  if (unacked !== null) publishConnection(DOC, owner, { connection: 'offline', synced: true, retrying: false, unacked } as DocConnection);
  setTerminal(DOC, reason);
  await act(async () => root.render(createElement(ConnectionNotice, { docId: DOC })));
  return container.querySelector(`[${CONNECTION_BANNER_ATTR}] span`)?.textContent ?? null;
}

describe('the connection notice of a note that ended', () => {
  it('says the last change was not saved when a note moved to Trash leaves unacknowledged writes', async () => {
    expect(await sentence('deleted', true)).toBe('This note was moved to Trash. Your last change was not saved.');
  });

  it('says only that the note moved to Trash when every write was acknowledged, or no session is published', async () => {
    expect(await sentence('deleted', false)).toBe('This note was moved to Trash.');
    await act(async () => root.unmount());
    publishConnection(DOC, owner, null);
    root = createRoot(container);
    expect(await sentence('deleted', null)).toBe('This note was moved to Trash.');
  });

  it.each([
    ['revoked', 'Your access to this note has ended.'],
    ['session-ended', 'Your session has ended. Sign in again to continue.'],
    ['unavailable', 'This note is unavailable.'],
    ['conn-limit', 'This note has reached its connection limit. Close another window, then retry.'],
  ] as const)('keeps the sentence of %s whatever is unacknowledged', async (reason, copy) => {
    expect(await sentence(reason, true)).toBe(copy);
  });
});
