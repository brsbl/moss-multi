// Each doc's editing mode in this tab (docs/design/suggestions.md §5): Edit binds the body, Suggest a private fork,
// Review the composite read-only. A suggester is locked to Suggest (or Review by choice); an editor or owner toggles
// Suggest; any role may choose Review. The pane switches once its edits are acknowledged; the chrome reads the mode
// the pane shows and asks for another.
import type { EditMode } from '@moss-multi/protocol/dom-contract';
import { roleAtLeast, type Role } from '@moss-multi/protocol/roles';
import { useSyncExternalStore } from 'react';
import { markKept } from '../unacked.ts';

/** Why a note has no room for more suggestions: a note limit (A§5.1 Limits), or the state bytes (`room`). */
export type NoRoom = 'room' | 'text' | 'structure';

const chosen = new Map<string, EditMode>();
const shown = new Map<string, EditMode>();
const unsaved = new Map<string, string[]>();
/** Notes with no room for more suggestions: the note limit the refusal named, or `room` for the state bytes. */
const noRoom = new Map<string, NoRoom>();
/** Notes whose Suggest window the person's other windows leave no lease for: asking again, on their action. */
const busy = new Map<string, () => void>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of [...listeners]) listener();
};

export function subscribeModes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A suggester cannot leave Suggest except for Review. */
export const lockedToSuggest = (role: Role | null): boolean => role === 'suggester';

/**
 * The mode a pane of `docId` should show for `role`: Review by default for viewers and commenters (PRODUCT ruling
 * 17), who may leave it for the plain body; Suggest for a suggester; Edit for editors and owners.
 */
export function modeFor(docId: string, role: Role | null): EditMode {
  const choice = chosen.get(docId);
  if (choice === 'review' && role !== null) return 'review';
  if (lockedToSuggest(role)) return 'suggest';
  if (roleAtLeast(role, 'editor')) return choice ?? 'edit';
  if (role === null) return 'edit';
  return choice === 'edit' ? 'edit' : 'review';
}

export function requestMode(docId: string, mode: EditMode): void {
  if (chosen.get(docId) === mode) return;
  chosen.set(docId, mode);
  notify();
}

/** The pane reports the mode it shows. */
export function showMode(docId: string, mode: EditMode | null): void {
  if (mode === null ? !shown.has(docId) : shown.get(docId) === mode) return;
  if (mode === null) shown.delete(docId);
  else shown.set(docId, mode);
  notify();
}

export function useShownMode(docId: string | null): EditMode | null {
  return useSyncExternalStore(subscribeModes, () => (docId ? (shown.get(docId) ?? null) : null), () => null);
}

/**
 * Text a closed suggestion could not keep, offered back until dismissed (§5 refusal path). `full`: the DocDO refused
 * because the note has no room for more suggestions, which the band says even when nothing was unsaved, naming
 * `limit` when the refusal named one.
 */
export function offerUnsaved(docId: string, blocks: string[], full = false, limit?: 'text' | 'structure'): void {
  if (!blocks.length && !full) return;
  if (blocks.length) {
    unsaved.set(docId, [...(unsaved.get(docId) ?? []), ...blocks]);
    // The offered text lives only in this window: a reload or close asks first until it is dismissed.
    markKept(`suggest-unsaved:${docId}`, true);
  }
  if (full) noRoom.set(docId, limit ?? 'room');
  notify();
}

/** A refused write's record (T9.63): its text, and whether keys are still being held into it. */
export interface RefusedRecord { id: number; blocks: string[]; holding: boolean }
const refusedRecords = new Map<string, RefusedRecord[]>();
let nextRecord = 1;
const keptRefused = (docId: string) => markKept(`suggest-refused:${docId}`, (refusedRecords.get(docId)?.length ?? 0) > 0);

/**
 * Text a refused write left unsaved, and after it, in order, what the person typed while it was held (T9.63), offered
 * back in the band until dismissed, as a closed suggestion's text is. Returns the record's id for `updateRefused`.
 */
export function offerRefused(docId: string, blocks: string[], holding: boolean): number {
  const id = nextRecord++;
  refusedRecords.set(docId, [...(refusedRecords.get(docId) ?? []), { id, blocks: [...blocks], holding }]);
  keptRefused(docId);
  notify();
  return id;
}

/** The held record grew, or the hold ended. Nothing once the person has dismissed it. */
export function updateRefused(docId: string, id: number, blocks: string[], holding: boolean): void {
  const all = refusedRecords.get(docId);
  if (!all?.some((record) => record.id === id)) return;
  refusedRecords.set(docId, all.map((record) => (record.id === id ? { id, blocks: [...blocks], holding } : record)));
  notify();
}

/** Drops one record (nothing was left in it), or with none named every record of the note (the band's Dismiss). */
export function dismissRefused(docId: string, id?: number): void {
  const all = refusedRecords.get(docId) ?? [];
  const left = id === undefined ? [] : all.filter((record) => record.id !== id);
  if (left.length === all.length) return;
  if (left.length) refusedRecords.set(docId, left);
  else refusedRecords.delete(docId);
  keptRefused(docId);
  notify();
}

const NO_RECORDS: RefusedRecord[] = [];
export function useRefused(docId: string | null): RefusedRecord[] {
  return useSyncExternalStore(subscribeModes, () => (docId ? (refusedRecords.get(docId) ?? NO_RECORDS) : NO_RECORDS), () => NO_RECORDS);
}

export function dismissUnsaved(docId: string): void {
  const had = noRoom.delete(docId);
  markKept(`suggest-unsaved:${docId}`, false);
  if (!unsaved.delete(docId) && !had) return;
  notify();
}

/**
 * The pane's Suggest window was refused its first lease because the person's other Suggest windows hold every one
 * (`lease-cap`): it shows the note read-only and asks again only when the person chooses Retry, through `ask`.
 */
export function suggestBusy(docId: string, ask: () => void): void {
  busy.set(docId, ask);
  notify();
}

/** The window has its lease again, or no longer asks. */
export function clearSuggestBusy(docId: string): void {
  if (busy.delete(docId)) notify();
}

/** Retry on the busy notice: asks again once. */
export function retrySuggest(docId: string): void {
  const ask = busy.get(docId);
  if (!ask) return;
  busy.delete(docId);
  notify();
  ask();
}

export function useSuggestBusy(docId: string | null): boolean {
  return useSyncExternalStore(subscribeModes, () => (docId ? busy.has(docId) : false), () => false);
}

/** Why the note has no room for more suggestions (the DocDO refused `doc-cap` or `ops-cap`), until dismissed; else null. */
export function useNoSuggestionRoom(docId: string | null): NoRoom | null {
  return useSyncExternalStore(subscribeModes, () => (docId ? (noRoom.get(docId) ?? null) : null), () => null);
}

const NONE: string[] = [];
export function useUnsaved(docId: string | null): string[] {
  return useSyncExternalStore(subscribeModes, () => (docId ? (unsaved.get(docId) ?? NONE) : NONE), () => NONE);
}
