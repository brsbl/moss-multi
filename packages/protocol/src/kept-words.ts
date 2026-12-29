// Kept words (T9.57): when someone removes a block another person or agent was typing in without having seen that
// typing, the note keeps the block, holding only the words its remover never saw (docs/DEVIATIONS.md row 42). The
// DocDO tells every socket of the note when that happens, so a pane can say whose words stayed where, and the person
// who was typing can see who removed the block. This file is the wire form; apps/web/src/host/collab/kept-words.ts is
// the pane's state built from it. Both are a stable interface for the UI: add optional fields only.

/** Someone on the note, as its presence names them. */
export interface KeptWordsPerson {
  principalId: string;
  name: string;
  isAgent: boolean;
}

/**
 * A block of the note, named by the Yjs id of its item (the same on every copy of the note, and stable for the block's
 * life). A pane maps it to its own Lexical node.
 */
export interface KeptBlockId {
  client: number;
  clock: number;
}

/**
 * The DocDO's unicast event, sent to every socket of the note after the update that kept the words. Older clients
 * ignore it.
 */
export interface KeptWordsEvent {
  t: 'kept-words';
  block: KeptBlockId;
  /** Whose words the block holds that its remover never saw. Never empty. */
  writers: KeptWordsPerson[];
  /**
   * Who removed the block: by a delete, an undo, a conversion, a cut or a paste, or by a server write (an agent's
   * push or sync, a restore, an accepted suggestion). Null when the server cannot name them (a socket that has
   * since gone).
   */
  deletedBy: KeptWordsPerson | null;
  /** Server time in ms. */
  at: number;
}

const isPerson = (value: unknown): value is KeptWordsPerson => {
  const person = value as Partial<KeptWordsPerson> | null;
  return (
    typeof person === 'object' && person !== null && typeof person.principalId === 'string' && typeof person.name === 'string' &&
    typeof person.isAgent === 'boolean'
  );
};

const isClock = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The event as parsed from the wire, or null when it is not a well-formed kept-words event. */
export function parseKeptWords(value: unknown): KeptWordsEvent | null {
  const event = value as Partial<KeptWordsEvent> | null;
  if (typeof event !== 'object' || event === null || event.t !== 'kept-words') return null;
  const block = event.block as Partial<KeptBlockId> | undefined;
  if (!block || !isClock(block.client) || !isClock(block.clock)) return null;
  if (!Array.isArray(event.writers) || event.writers.length === 0 || !event.writers.every(isPerson)) return null;
  if (event.deletedBy !== null && !isPerson(event.deletedBy)) return null;
  if (typeof event.at !== 'number' || !Number.isFinite(event.at)) return null;
  return {
    t: 'kept-words',
    block: { client: block.client, clock: block.clock },
    writers: event.writers.map(({ principalId, name, isAgent }) => ({ principalId, name, isAgent })),
    deletedBy: event.deletedBy === null ? null : { principalId: event.deletedBy.principalId, name: event.deletedBy.name, isAgent: event.deletedBy.isAgent },
    at: event.at,
  };
}
