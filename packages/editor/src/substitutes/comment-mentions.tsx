// Substituted for apps/web's people mentions (host/comments/mentions.tsx) in the editor bundle. An @ in a comment names
// the people a shared note is shared with; a file-backed note has none, so moss's menu shows only its own results.
import type { ReactNode } from 'react';

export const PERSON = 'person';
export const MentionScope = ({ children }: { docId: string | null; children: ReactNode }): ReactNode => children;
export const useMentionDoc = (): string | null => null;
export const peopleMatching: (docId: string | null, query: string, fresh?: boolean) => never[] = () => [];
export const withPeople = <T,>(...[, results]: [T[] | Promise<T[]>, T[] | Promise<T[]>]): T[] | Promise<T[]> => results;
