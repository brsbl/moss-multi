// The doc socket's wire vocabulary (A§4.1, A§5.1, A§10.5): close codes and what a client does on each, the server's
// unicast events and the trusted headers the Worker sets on a party request.
import type { TerminalReason } from './dom-contract.ts';
import type { SuggestReply } from './suggest.ts';

/** Close codes, defined once. 1001, 1006, 1011-1013, 4408 and 4420 are transient; the 44xx below are designed. */
export const CLOSE = {
  normal: 1000,
  /** The page leaves with edits the server has not acked (the device keeps them): its window may come back with words (T9.57). */
  leftUnsent: 4000,
  noPrincipal: 4401,
  sessionEnded: 4402,
  revoked: 4403,
  unavailable: 4404,
  heartbeat: 4408,
  writeRefused: 4409,
  deleted: 4410,
  writeRate: 4420,
  /** The bundle's client protocol is older than the server admits (client-protocol.ts): reload to update. */
  outdated: 4426,
  connectionLimit: 4429,
} as const;
export type CloseCode = (typeof CLOSE)[keyof typeof CLOSE];

/** What a client does when its doc socket closes with a code (A§10.5), decided once here. */
export type CloseAction =
  /** 1000: an intentional close or a superseded socket; nothing to dispatch. */
  | { kind: 'normal' }
  /** 1001, 1006, 1011-1013, 4408, 4420 and any undefined code: reconnect with backoff, keeping the Y.Doc. */
  | { kind: 'retry' }
  /** The doc is over for this client: stop reconnecting at once. */
  | { kind: 'terminal'; reason: TerminalReason }
  /** 4403: ask REST, then rebind read-only or go terminal `revoked`. */
  | { kind: 'reask' }
  /** 4409: the write-refused reason arrived just before; the local doc cannot be delivered. */
  | { kind: 'refused' };

/** The reason a 4429 carries when it is a suggestion cooldown (A§5.1): it ends by itself, unlike the connection limit. */
export const SUGGEST_COOLDOWN_REASON = 'suggest-cooldown';

export function closeAction(code: number, reason?: string): CloseAction {
  switch (code) {
    case CLOSE.normal:
      return { kind: 'normal' };
    case CLOSE.noPrincipal:
    case CLOSE.sessionEnded:
      return { kind: 'terminal', reason: 'session-ended' };
    case CLOSE.unavailable:
      return { kind: 'terminal', reason: 'unavailable' };
    case CLOSE.deleted:
      return { kind: 'terminal', reason: 'deleted' };
    case CLOSE.connectionLimit:
      return { kind: 'terminal', reason: reason === SUGGEST_COOLDOWN_REASON ? 'suggest-cooldown' : 'conn-limit' };
    case CLOSE.outdated:
      return { kind: 'terminal', reason: 'outdated' };
    case CLOSE.revoked:
      return { kind: 'reask' };
    case CLOSE.writeRefused:
      return { kind: 'refused' };
    default:
      return { kind: 'retry' };
  }
}

/** Unicast events travel as `__YPS:<json>`, the envelope the provider delivers as `custom-message`. */
export const CUSTOM_PREFIX = '__YPS:';

/** `protected-type`: the frame writes `comments`, `suggestions` or a leased suggestion client id (A§5.1 steps 2b and 4). */
export type WriteRefusalReason = 'role' | 'doc-cap' | 'suggest' | 'unresolved' | 'protected-type';

/**
 * Which of a note's limits a `doc-cap` refusal met (A§5.1): its text (TEXT_CHAR_CAP), its structure (STRUCT_CAP), or its
 * stored bytes (STATE_CAP_BYTES, which a note within the other two never meets first). Absent means bytes, as before.
 */
export type DocLimit = 'text' | 'structure' | 'state';

/** What the refusal band, REST and the CLI say when a write meets the text or structure limit (A§5.1). */
export const DOC_LIMIT_NOTICE: Record<Exclude<DocLimit, 'state'>, string> = {
  text: 'This note has reached its size limit (1.02 million characters).',
  structure: 'This note is too big to add to: it has too many separate lines, cells or past edits. Continue in a new note.',
};

const DOC_CAP = /^(?:DocCapError: )?doc-cap(?::(text|structure))?$/;

/**
 * The DocDO's DocCapError, also as DO RPC delivers it to the Worker: an Error whose message is `DocCapError: doc-cap`,
 * or `doc-cap:text` and `doc-cap:structure` for those limits.
 */
export const isDocCapError = (error: unknown): boolean => error instanceof Error && DOC_CAP.test(error.message);

/** The limit a DocCapError met; null for any other error. */
export const docLimitOf = (error: unknown): DocLimit | null => {
  const match = error instanceof Error ? DOC_CAP.exec(error.message) : null;
  return match ? ((match[1] as DocLimit | undefined) ?? 'state') : null;
};

/**
 * Why the DocDO refused a REST rename in its own serialized turn: the doc is in Trash or held closed (`deleted`), or the
 * caller can no longer edit it (`revoked`).
 */
export type RenameRefusal = 'deleted' | 'revoked';

/** The DocDO's RenameRefusedError's reason, also as DO RPC delivers it; null for any other error. */
export const renameRefusalOf = (error: unknown): RenameRefusal | null => {
  const match = error instanceof Error ? /^(?:RenameRefusedError: )?rename-(deleted|revoked)$/.exec(error.message) : null;
  return match ? (match[1] as RenameRefusal) : null;
};

/**
 * A client's text frame: the person left the note (closed or switched it, or hid the app), so the edits it already
 * sent are announced now rather than at the next touch (projections.ts).
 */
export const LEFT_FRAME = '{"t":"left"}';

export type ServerEvent =
  /** A write that did not land; the close follows. */
  | { t: 'write-refused'; reason: WriteRefusalReason; limit?: DocLimit }
  /**
   * The server state vector (base64) after persisting this connection's writes, and the deletes those frames
   * carried (base64 `Y.encodeSnapshot` of a snapshot with an empty state vector): a delete never moves a state
   * vector, so `sv` alone cannot say a delete has landed.
   */
  | { t: 'ack'; sv: string; ds?: string; p?: Record<string, PayloadAck>; pb?: number }
  /**
   * The server's position in the note's writes (T9.57 receipts). The window answers {t:'seen', n} once it has applied
   * everything before it and sent everything it typed before applying it; a deleted block goes once every window has.
   */
  | { t: 'mark'; n: number }
  /**
   * To the window that removed these blocks (T9.57): no other window can still type into them, so its undo is to put
   * them back as copies from now on. Answered with {t:'seen', n, r}, naming the release; the blocks go once it is.
   */
  | { t: 'release'; n: number; r: number; homes: [client: number, clock: number][] }
  /**
   * After the sync step 1 on connect: `pb` is the bytes of every payload doc the DocDO stores for the note, withheld
   * ones too, as it counts them against the state cap (A§5.1). Acks carry it as well. A client holds only the payloads
   * its tree names, so it adds this, not its own, to its cap estimate (T3.S6). Sent only when there are any; an ack
   * without `pb` means none.
   */
  | { t: 'usage'; pb: number }
  | { t: 'doc-deleted' }
  /**
   * A restore landed (T9.4): every socket of the note hears it after the restore's update, named by who restored and
   * the restore point that holds the note as it was. Undo stacks of the note clear on it; older clients ignore it.
   */
  | { t: 'restored'; by: string; point: string | null }
  | RemovalBroadcast
  /** On connect, to a signed-in socket: someone else changed the note since this person last saw it (A§14). */
  | { t: 'history-dot'; unseen: boolean }
  | SuggestReply;

/**
 * A removal of words someone was typing just now (A§14): every socket hears it as it starts, and only the people in
 * `typing` are told who removed them; `removal-settled` says whether it became a deletion event in History (none
 * when the words came back within the run, as an undo does). Older clients ignore both.
 */
export type RemovalBroadcast =
  | { t: 'removal'; id: string; by: string; name: string; kind: 'user' | 'agent'; typing: string[]; whole: boolean; lines?: number }
  | { t: 'removal-settled'; id: string; kept: boolean };

/** The same coverage for one payload doc (A§10.10), keyed by its block id in the ack's `p`. */
export interface PayloadAck {
  sv: string;
  ds?: string;
}

/**
 * A decorator payload's own sync on the doc socket (A§10.10): `[PAYLOAD_MESSAGE, regId, y-protocols sync message]`,
 * the sync message being a step (0 step 1, 1 step 2, 2 update) and its length-prefixed bytes. y-protocols uses 0-3.
 */
export const PAYLOAD_MESSAGE = 7;
export const PAYLOAD_STEP1 = 0;
export const PAYLOAD_STEP2 = 1;
export const PAYLOAD_UPDATE = 2;

/** Longest block id a payload frame may carry; minted ids are UUIDs, import ids a type, a hash and an ordinal. */
export const PAYLOAD_ID_MAX = 200;

export interface PayloadFrame {
  id: string;
  step: number;
  /** The state vector (step 1) or the update (step 2, update). */
  data: Uint8Array;
}

function writeVarUint(out: number[], value: number): void {
  let rest = value;
  while (rest > 0x7f) {
    out.push(0x80 | (rest & 0x7f));
    rest = Math.floor(rest / 0x80);
  }
  out.push(rest);
}

/** A y-protocols sync frame: message 0, the step, then its length-prefixed payload. */
export function encodeSyncFrame(step: number, data: Uint8Array): Uint8Array {
  const head = [0, step];
  writeVarUint(head, data.length);
  const frame = new Uint8Array(head.length + data.length);
  frame.set(head);
  frame.set(data, head.length);
  return frame;
}

export function encodePayloadFrame(id: string, step: number, data: Uint8Array): Uint8Array {
  const name = new TextEncoder().encode(id);
  const head: number[] = [PAYLOAD_MESSAGE];
  writeVarUint(head, name.length);
  const middle: number[] = [];
  writeVarUint(middle, step);
  writeVarUint(middle, data.length);
  const frame = new Uint8Array(head.length + name.length + middle.length + data.length);
  frame.set(head);
  frame.set(name, head.length);
  frame.set(middle, head.length + name.length);
  frame.set(data, head.length + name.length + middle.length);
  return frame;
}

/** The frame's parts, or null when it is not a well-formed payload frame. */
export function decodePayloadFrame(bytes: Uint8Array): PayloadFrame | null {
  let at = 0;
  const varUint = (): number => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (at >= bytes.length || scale > 2 ** 35) throw new RangeError('truncated');
      const byte = bytes[at++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 0x80;
    }
  };
  try {
    if (varUint() !== PAYLOAD_MESSAGE) return null;
    const length = varUint();
    if (length === 0 || at + length > bytes.length) return null;
    const id = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(at, at + length));
    at += length;
    if (id.length > PAYLOAD_ID_MAX) return null;
    const step = varUint();
    if (step !== PAYLOAD_STEP1 && step !== PAYLOAD_STEP2 && step !== PAYLOAD_UPDATE) return null;
    const size = varUint();
    if (at + size !== bytes.length) return null;
    return { id, step, data: bytes.subarray(at, at + size) };
  } catch {
    return null;
  }
}

/**
 * Where a finished large paste moved commented text, sent just before the sync frame that sends the paste's held-back
 * deletes (T4.W): `[MOVES_MESSAGE, length, UTF-8 JSON [[commentId, start, end], …]]`, each pair an anchor's b64
 * RelativePositions. The DocDO reads it only for that next frame, and only for a comment the frame would detach,
 * onto text that reads exactly as the comment's did.
 */
export const MOVES_MESSAGE = 8;
export const MOVES_MAX = 256;
const MOVES_MAX_BYTES = 128 * 1024;

export type AnchorMove = [id: string, start: string, end: string];

export function encodeMovesFrame(moves: AnchorMove[]): Uint8Array {
  return encodeTriples(MOVES_MESSAGE, moves.slice(0, MOVES_MAX));
}

/** The moves a frame names, or null when it is not a well-formed moves frame. */
export function decodeMovesFrame(bytes: Uint8Array): AnchorMove[] | null {
  return decodeTriples(MOVES_MESSAGE, bytes, MOVES_MAX, MOVES_MAX_BYTES);
}

/** `[tag, length, UTF-8 JSON]` of a list of string triples: a moves or a follow frame. */
function encodeTriples(tag: number, list: readonly (readonly [string, string, string])[]): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(list));
  const head = [tag];
  writeVarUint(head, body.length);
  const frame = new Uint8Array(head.length + body.length);
  frame.set(head);
  frame.set(body, head.length);
  return frame;
}

/** The triples a `tag` frame holds, at most `max` of strings of at most 200 characters, or null. */
function decodeTriples<T extends [string, string, string]>(tag: number, bytes: Uint8Array, max: number, maxBytes: number): T[] | null {
  if (bytes[0] !== tag || bytes.length > maxBytes) return null;
  let at = 1;
  let size = 0;
  for (let scale = 1; ; scale *= 0x80) {
    if (at >= bytes.length || scale > 2 ** 28) return null;
    const byte = bytes[at++];
    size += (byte & 0x7f) * scale;
    if (byte < 0x80) break;
  }
  if (at + size !== bytes.length) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(at)));
    if (!Array.isArray(parsed) || parsed.length > max) return null;
    const ok = parsed.every((one) => Array.isArray(one) && one.length === 3 && one.every((part) => typeof part === 'string' && part.length <= 200));
    return ok ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

/**
 * Comments on pictures this tab cut, to follow the pictures its paste of that cut put back (comments.md §15):
 * `[FOLLOW_MESSAGE, length, UTF-8 JSON [[commentId, position, removed], …]]`, `position` naming the new picture's
 * embed and `removed` the one the cut took, as the comment's anchor named it. At most FOLLOW_MAX a frame: a larger
 * paste sends several.
 */
export const FOLLOW_MESSAGE = 9;
export const FOLLOW_MAX = 64;
const FOLLOW_MAX_BYTES = 48 * 1024;

export type PictureFollow = [id: string, position: string, removed: string];

export function encodeFollowFrame(follows: readonly PictureFollow[]): Uint8Array {
  if (follows.length > FOLLOW_MAX) throw new RangeError('at most FOLLOW_MAX follows a frame');
  return encodeTriples(FOLLOW_MESSAGE, follows);
}

/** `follows` in as many frames as FOLLOW_MAX takes. */
export function encodeFollowFrames(follows: readonly PictureFollow[]): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let at = 0; at < follows.length; at += FOLLOW_MAX) frames.push(encodeFollowFrame(follows.slice(at, at + FOLLOW_MAX)));
  return frames;
}

/** The follows a frame names, or null when it is not a well-formed follow frame. */
export function decodeFollowFrame(bytes: Uint8Array): PictureFollow[] | null {
  return decodeTriples(FOLLOW_MESSAGE, bytes, FOLLOW_MAX, FOLLOW_MAX_BYTES);
}

/** Headers the Worker sets after stripping every client `x-moss-*` and `x-partykit-*` header. */
export const TRUSTED = {
  principal: 'x-moss-principal',
  role: 'x-moss-role',
  session: 'x-moss-session',
  share: 'x-moss-share',
  presence: 'x-moss-presence',
  /** Epoch ms taken before the role was resolved: a DocDO refuses a socket resolved before a principal's revocation. */
  resolvedAt: 'x-moss-resolved-at',
  /** The doc's access epoch, read before the role was resolved: a DocDO re-resolves a socket admitted under an older one. */
  epoch: 'x-moss-epoch',
  /** An anonymous socket's client address bucket at upgrade (A§7): its answer budget and socket cap are per link and address. */
  address: 'x-moss-address',
} as const;

export const PRINCIPAL_KINDS = ['user', 'agent', 'anonymous'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export interface PartyPrincipal {
  id: string;
  kind: PrincipalKind;
  name: string;
}

/** Header values are ASCII; names are not. */
export const encodePartyPrincipal = (principal: PartyPrincipal): string => encodeURIComponent(JSON.stringify(principal));

export function decodePartyPrincipal(value: string | null): PartyPrincipal | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as Partial<PartyPrincipal>;
    if (typeof parsed.id !== 'string' || !parsed.id || typeof parsed.name !== 'string') return null;
    if (!(PRINCIPAL_KINDS as readonly unknown[]).includes(parsed.kind)) return null;
    return { id: parsed.id, kind: parsed.kind as PrincipalKind, name: parsed.name };
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const POSITION_KEYS = new Set(['type', 'tname', 'item', 'assoc']);
const isPositionId = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { client, clock, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0 && Number.isSafeInteger(client) && (client as number) >= 0 && Number.isSafeInteger(clock) && (clock as number) >= 0;
};
/**
 * A presence `anchorPos`/`focusPos`: absent, null, or a Yjs relative position as JSON, nulls kept (Lexical's
 * RelativePosition through JSON.stringify) or omitted (Y.relativePositionToJSON). Anything else makes Yjs throw.
 */
export function isRelativePositionJSON(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const position = value as Record<string, unknown>;
  if (Object.keys(position).some(key => !POSITION_KEYS.has(key))) return false;
  const { type = null, tname = null, item = null, assoc = 0 } = position;
  if ((type !== null && !isPositionId(type)) || (item !== null && !isPositionId(item))) return false;
  if ((tname !== null && typeof tname !== 'string') || !Number.isSafeInteger(assoc)) return false;
  return type !== null || tname !== null || item !== null;
}
