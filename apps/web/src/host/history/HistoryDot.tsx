// History's dot on More actions (A§14): Moss's own badge dot (the actions-panel toggle's), shown while someone else
// changed the note since this person last saw it.
import type { ReactNode } from 'react';
import { DOT_CLASS, useHistoryDot } from './history-dot.ts';
import { HISTORY_DOT_ATTR } from '@moss-multi/protocol/dom-contract';

export function HistoryDot({ docId }: { docId: string | null | undefined }): ReactNode {
  const dot = useHistoryDot(docId ?? null);
  return dot ? <span {...{ [HISTORY_DOT_ATTR]: '' }} aria-hidden className={DOT_CLASS} /> : null;
}
