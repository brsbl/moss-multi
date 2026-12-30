// What a pane's Recover unsaved text offers from the device (A§10.6): its note's hand-backs, and those of notes no pane
// of this tab holds, so words from a deleted note, or one she can no longer open, are never left where she can't see.
import { docOwner } from '../doc-session.ts';
import { handBacksFor, useHandBacks, type HandBack } from './handback.ts';

const shown = (docId: string): boolean => docOwner(docId) !== null;

export const shownHandBacks = (docId: string | null): HandBack[] => handBacksFor(docId, shown);

export const useShownHandBacks = (docId: string | null): HandBack[] => useHandBacks(docId, shown);
