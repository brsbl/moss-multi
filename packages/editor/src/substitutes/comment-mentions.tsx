// Substituted for apps/web's people mentions (host/comments/mentions.tsx) in the editor bundle. An @ in a comment names
// the people a shared note is shared with; a file-backed note has none, so moss's menu shows only its own results. The
// composers below a scope still learn its note, as with the real one.
import { createContext, createElement, useContext, type ReactNode } from 'react';

const MentionDoc = createContext<string | null>(null);

export const PERSON = 'person';
export const MentionScope = ({ docId, children }: { docId: string | null; children: ReactNode }): ReactNode =>
  createElement(MentionDoc.Provider, { value: docId }, children);
export const useMentionDoc = (): string | null => useContext(MentionDoc);
export const peopleMatching: (docId: string | null, query: string, fresh?: boolean) => never[] = () => [];
export const withPeople = <T,>(...[, results]: [T[] | Promise<T[]>, T[] | Promise<T[]>]): T[] | Promise<T[]> => results;
