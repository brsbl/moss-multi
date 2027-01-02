import { getServerByName, type Connection, type ConnectionContext, type WSMessage } from 'partyserver';
import { YServer } from 'y-partyserver';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { digest as sha256 } from 'lib0/hash/sha256';
import { writeSyncStep1 } from 'y-protocols/sync';
import { FRONTMATTER_EXPANSION_ERROR, splitFrontmatter } from '@moss-desktop/common/markdown-layers';
import { IMPORT_BUDGET_SPENT } from '@moss-desktop/renderer/editor/markdown/linear-import';
import {
  ACCESS_DEADLINE_MS, ACCESS_TICK_MS, ANONYMOUS_SOCKETS_PER_ADDRESS, ACK_COALESCE_MS, ANSWER_BUDGET, ANSWER_PIECE_BYTES, AWARENESS_MAX_BYTES,
  DOC_SOCKET_MAX_MS, MAX_CONNECTIONS, RESTORE_BASE_MAX_AGE_MS, STATE_CAP_BYTES, STRUCT_CAP, STRUCT_HEADROOM, TEXT_CHAR_CAP, WORKING_EXPORT_DOC_RATE,
  WRITE_RATE,
} from '@moss-multi/protocol/limits';
import { LIMIT_WORDS, type MossFiles } from '@moss-multi/protocol/push';
import { ROLES, roleAtLeast, type Role } from '@moss-multi/protocol/roles';
import { SUGGEST_LIMITS, type SuggestReply, type SuggestRequest } from '@moss-multi/protocol/suggest';
import type { Spot } from '@moss-multi/core/suggest/apply';
import {
  bytesToBase64, CLOSE, encodePayloadFrame, encodeSyncFrame, LEFT_FRAME, PAYLOAD_STEP1, PAYLOAD_STEP2, PAYLOAD_UPDATE, SUGGEST_COOLDOWN_REASON, type PayloadAck, type PayloadFrame,
  type AnchorMove, type DocLimit, type PictureFollow, type RenameRefusal, type ServerEvent, type WriteRefusalReason,
} from '@moss-multi/protocol/sync';
import {
  attachmentFrom, classifySync, connectCode, deletesCovered, EVERYONE, parseFrame, revocationCode, stateBytesAfter, windowed, WriteRate, type Attachment, type DeleteSet,
} from './doc/admission.ts';
import { attach, attachmentOf, awarenessTooLarge, awarenessFrame, hasPresence, receivePresence, leavePresence, sendPresence } from './doc/awareness.ts';
import { AGENT_PRESENCE_MS, AGENT_PRESENCE_REFRESH_MS, colorOf, seedColor } from '@moss-multi/protocol/presence';
import { applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import { AckCoalescer, DocStore, PERSISTENCE } from './doc/persistence.ts';
import { isWindowId, KeepRoom, RETIRES_PARAM, WINDOW_PARAM } from './doc/keep-room.ts';
import { diedIn, isHome, keptIn, lostOnArrival } from './keep-rule.ts';
import {
  coerceSidecar, commentSpans, readFileComments, sidecarOf, COMMENT_STATE_SHARE, COMMENTS_PER_DOC, DocComments, listComments, type CommentCreate, type CommentDeleteScope, type CommentListing, type CommentResult,
  type CommentSource, type HeldReason, type MovedBefore, type PlanCreated,
} from './doc/comments.ts';
import { d1Projections, Projections, type ProjectionTarget } from './doc/projections.ts';
import { handleSuggest, SqlLeases, SuggestIngest, type NoteLimit, type RecordGrowth, type Suggester } from './doc/suggest.ts';
import { SuggestCooldowns } from './doc/suggest-cooldown.ts';
import { newSuggestionsClient, patchMeta, readMeta, recordIds, SUGGESTIONS, SuggestionsWriter, writeSuggestions } from './suggest/records.ts';
import {
  acceptRecord, EMPTY_IDLE_MS, exportWorkingMarkdown, IDLE_BATCH, nodeRegistry, rejectRecord, retriedReview, reviewPreview, withdrawRecord, type Preview, type Reviewer, type ReviewResult,
} from './suggest/review.ts';
import { TRY_AGAIN, withDeadline, type Stamp } from './access-epoch.ts';
import { publishMeta, publishReopened, type FanoutEnv, type Holder } from './fanout.ts';
import type { SyncEnv } from './env.ts';
import { positionItem } from '@moss-multi/core/anchor-frame';
import { migrateFrontmatter } from '@moss-multi/core/frontmatter';
import { seedPayload } from './payload-docs.ts';
import { growthOf, structCount, TextCount } from './note-size.ts';
import { JANITOR, migratePayloads, payloadSize, PayloadStore, type PayloadWork } from './payloads.ts';
import { SEARCH_DO_NAME, type IndexEntry } from './search-do.ts';
import { keepLeanKeys, predictRepairs } from './lean-defaults.ts';
import {
  attachPayloadSource, exportDocMarkdown, exportMarkedMarkdown, readMarks, ExportWroteError, IMPORT_STRUCTS_PAST, importBody, rootIsEmpty, SERVER_IMPORT, SERVER_SEED, seedEmptyParagraph, seedSheetIntro, serverLeanDefaults,
} from './server-doc.ts';
import { titleDiff } from './server-title.ts';
import { splitAnswer } from './update-pieces.ts';
import { captureContent, restoreContent, type RestoredSpans, type VersionContent } from './doc/version-content.ts';
import { RowEdits, ROW_IN_USE_MS } from './doc/rows-in-use.ts';
import { REMOVAL_BOUNDS, RemovalLog, Removals, type RemovalBounds, type RemovalEvent, type RemovalMeta, type RestoredItems, type Remover } from './doc/removals.ts';
import { ReconcileRefused } from './reconcile.ts';
import { BaseCache, sha256Hex } from './doc/bases.ts';
import { OpAnswers } from './doc/op-answers.ts';
import { landPush } from './push.ts';
import { planFileComments, type PlannedComment } from './doc/comment-merge.ts';
import { heldMarkers, remapRanges, renderMarkers, splitMarkers, type MarkerRange } from './moss-markers.ts';
import { unitText } from '@moss-multi/core/comment-units';
import { decodeRestoreBase, StaleBase, type DecodedBase } from './restore-base.ts';
import {
  ACTIVITY_MS, ACTIVITY_UPDATES, type Prepared, VERSION_BOUNDS, VERSION_NAME_MAX, VERSION_SPILL_BYTES, VersionStore, type VersionBlobs,
  type VersionBounds, type VersionMeta,
} from './doc/versions.ts';

/** A restore's server write (A§14). */
export const VERSION_RESTORE = 'version-restore';

/** Marks for one burst of deaths go out together. */
const MARK_DELAY_MS = 150;
/** A receipt is a few dozen characters. */
const SEEN_MAX_CHARS = 64;

/** A CLI push's server write (A§17). */
export const CLI_PUSH = 'cli-push';

/** What a push answers: the merge landed (possibly with hunks it could not place), or why it was refused. */
export type PushVerdict =
  /**
   * `suggestionId`: a `--suggest` push landed as this open suggestion and the doc is unchanged. `moss`: the note's files
   * after a push that carried comments; `contentHash` is what an op id's stored answer keeps of them.
   */
  | {
    ok: true; applied: number; failedHunks: string[]; suggestionId?: string; moss?: MossFiles; contentHash?: string;
    /** Comments the file has that the server could not take, each left as it is on the server. */
    held?: { id: string; reason: HeldReason }[];
    /** The comments this push made, for the bell; never in a stored or replayed answer. */
    created?: PlanCreated[];
  }
  | { ok: false; status: number; reason: string; deletedRatio?: number; message?: string; limit?: DocLimit; retryAfterSec?: number };

/** The awareness origin of an agent's Bot-badged presence entry (A§10.7). */
const AGENT_PRESENCE = Symbol('agent-presence');

/** Why a `--suggest` push could not be recorded, in the CLI's words. */
const SUGGEST_REFUSALS: Partial<Record<string, string>> = {
  'record-cap': 'the change is too large for one suggestion; push it in smaller parts',
  'ops-cap': 'this note holds too many pending suggestions; review some first',
  'open-cap': 'you have too many open suggestions on this note; withdraw some or wait for them to be reviewed',
  'lease-cap': 'you have too many suggestions in progress on this note; try again shortly',
  'doc-cap': `too large: ${LIMIT_WORDS.state}`,
  channel: 'a suggestion can change only the note\'s text',
  'node-type': 'the change holds a block this note cannot show',
};

/** One awareness entry `[client, clock, state]` as an awareness update. */
function awarenessEntry(client: number, clock: number, state: unknown): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, client);
  encoding.writeVarUint(encoder, clock);
  encoding.writeVarString(encoder, JSON.stringify(state));
  return encoding.toUint8Array(encoder);
}

/** How long after a wake the doc re-feeds search. */
const WAKE_FEED_MS = 1_000;
/** How long after a failed move of a staged version to R2 it is retried, while the instance lives. */
const STAGED_RETRY_MS = 30_000;
/** The meta key set while a pruned or unwritten version spill still has to be deleted from R2. */
const VERSIONS_DIRTY = 'versions-dirty';
/** How long after a payload-only edit the doc feeds search (the note's own saves cover note edits). */
const PAYLOAD_FEED_MS = 2_000;
/** A failed search feed is retried by the alarm after this, doubling per failure up to FEED_RETRY_MAX_MS. */
const FEED_RETRY_MS = 5_000;
const FEED_RETRY_MAX_MS = 10 * 60_000;
/** The `search-fed` meta while the index holds this doc's content; bump it when an index entry's shape changes. */
const SEARCH_FEED_VERSION = '2';

/** A title written by create() or a REST rename; both project. */
export const SERVER_TITLE = 'server-title';
/** Origin of a default written back into a key a client left empty (A§10.11). */
const LEAN_KEYS = 'lean-keys';

export interface DocLimits {
  stateCapBytes: number;
  /** The note's text, in characters (TEXT_CHAR_CAP). */
  textCharCap: number;
  /** The note's structs (STRUCT_CAP). */
  structCap: number;
  /** How far past it a write of only deletions, or only formats and properties, may take the note (STRUCT_HEADROOM). */
  structHeadroom: number;
  /**
   * The structs kept blocks may hold beyond the note's own (T9.57; STRUCT_CAP, so twice it in all). Past it the oldest
   * are taken back whatever their age or window.
   */
  heldStructCap: number;
  maxConnections: number;
  writeRate: { max: number; windowMs: number };
  awarenessMaxBytes: number;
  /** Comment and reply records per doc (comments.md §4). */
  maxComments: number;
  /** Withheld payload ids one connection may write at once (the ids it is minting, or holds after a delete). */
  withheldIdsPerConnection: number;
  /** Bytes one principal may write into withheld payloads, so nobody crowds out another's (A§10.10). */
  withheldBytesPerIdentity: number;
  /** Working-view exports this doc computes per window (I5); cached reads are free. */
  workingRate: { max: number; windowMs: number };
  /** Frames and bytes one socket may have waiting for a validation, and all sockets together; past it the socket closes 1013. */
  inboxFramesPerConnection: number;
  inboxBytesPerConnection: number;
  inboxBytes: number;
  /** How long a validation waits for D1 before failing closed (L§4.7). */
  accessDeadlineMs: number;
  /** Full-state answers per principal: `docs` whole states at once, refilled over `windowMs` (T3.S14). */
  answerBudget: { docs: number; windowMs: number };
  /** Open anonymous sockets from one share link and client address (T3.B25). */
  anonymousSocketsPerAddress: number;
  /** The bytes of step 1s one socket may have waiting for that budget; past it one waits without its vector. */
  waitingAnswerBytesPerConnection: number;
  /** Body properties one frame may leave for the DocDO to put back to their defaults; past it the frame is refused. */
  repairsPerFrame: number;
}

export interface CreateDocInput {
  folderId: string;
  ownerId: string;
  /** A file stem (import); "+ Note" sends none, and placeholder text is never authored. */
  title?: string;
  /** A body to import through the one converter instead of the seed's empty paragraph. */
  markdown?: string;
  /** A Sheet's `markdown` that opens with a table gets an empty line above it, for an intro ("+ Note"'s Sheet). */
  intro?: boolean;
  /** Moss's comments.json for `markdown`'s `%%m:` markers (moss interchange); records are authored by `author`. */
  comments?: Record<string, unknown>;
  author?: string;
  /** The client's id for this create (A§17): a create sent again under it is answered with the note it made. */
  opId?: string;
  /** The hash of the request the op id stands for: the same id with another request is not this create. */
  opFingerprint?: string;
}

/** How many characters of a create's first answer one meta row holds. */
const CREATE_ANSWER_PIECE = 256 * 1024;

/** What a recheck revokes (A§5.1, A§8): principals and share tokens close 4403, sessions 4402. */
export interface RecheckInput {
  principalIds?: string[];
  tokens?: string[];
  sessions?: string[];
  /** Every socket resolved no later than `at` (a retried move, whose losses are no longer known); each re-asks REST. */
  everyone?: boolean;
  /** When the change committed (epoch ms); a principal's socket resolved no later than this is refused. */
  at?: number;
}

/**
 * The PrincipalDO's sign-out registry (A§5.2): records that a session (or, for an agent, the principal itself, with a
 * null session) has a socket on a doc, and answers `ended` when that session already ended.
 */
export type SocketRegistry = (principalId: string, sessionId: string | null, docId: string) => Promise<'ok' | 'ended'>;

/** Who a socket is, as a re-resolution needs it. */
export type SocketIdentity = Pick<Attachment, 'principalId' | 'kind' | 'sessionId' | 'shareToken'>;

/** A socket's access as a fresh admission would resolve it: its role and whether it may see who else is here. */
export interface Resolved {
  role: Role;
  presence: boolean;
}

/**
 * Pull validation (A§8): `stamp` reads the doc's access epoch and which of the sockets' sessions and agent keys are
 * live; `resolve` re-resolves one socket's access to the doc ('deleted' for a doc in Trash, null without access). Both
 * throw when D1 cannot answer.
 */
export interface AccessCheck {
  stamp(docId: string, sessions: string[], agents: string[]): Promise<Stamp>;
  resolve(docId: string, socket: SocketIdentity): Promise<Resolved | 'deleted' | null>;
}

/** Whether D1 has the doc in Trash (or has no row for it); throws when D1 cannot answer. */
export type TrashedInD1 = (docId: string) => Promise<boolean>;

/** How long a trash's hold waits for its settle before the alarm settles it from D1. */
export const HOLD_MS = 60_000;
/** Store items a sub-editor's delete set may make the classifier visit per frame byte (its frame never applies). */
const CLASSIFY_BUDGET_PER_BYTE = 8;

/** Suggest frames that can mint retained state: all of them short-circuit while a connection has no room. */
const GROWTH: ReadonlySet<string> = new Set(['suggest-lease', 'suggest-ops', 'suggest-delete', 'suggest-undelete', 'suggest-merge']);

/** How long after a failed recovery event the alarm publishes it again. */
const RECOVER_RETRY_MS = 10_000;
/** The signed-in sockets a hold closed that a recovery tells, at most. */
const MAX_HOLDERS = 256;

/** A settle's outcome: `open` once D1 has the doc live and no hold is left. */
export interface Settled {
  deleted: boolean;
  open: boolean;
}

/** A queue that runs each job after the previous one settles; a rejection reaches its caller, not the next job. */
const serializer = () => {
  let gate: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = gate.then(run);
    gate = next.catch(() => undefined);
    return next;
  };
};

/** Who a REST comment write stands for, as the Worker resolved it: its principal, session or key, and share token. */
export type CommentActor = SocketIdentity;

/** A refused review action: the gate's reason, or the actor's (as for comments); `limit`: the note limit a `doc-cap` met. */
export type ReviewRefusal = { ok: false; status: number; reason: string; limit?: DocLimit };
export type SuggestionPreview = Preview & { closed?: boolean };

/** A new live suggestion, for the bell. */
/** One open suggestion as the CLI's `suggestions` lists it (A§17). Times in ms. */
export interface SuggestionListing {
  id: string;
  author: string;
  authorName: string;
  status: string;
  source: 'live' | 'cli';
  createdAt: number;
  updatedAt: number;
  /** An editor changed the text under it since, or it cannot be shown: it cannot be accepted as it is. */
  outdated: boolean;
}

export type SuggestionNotifier = (notice: { docId: string; author: string; record: string }) => Promise<void>;

/** A comment write whose authorization D1 could not confirm: refused, and the client may retry. */
const UNCONFIRMED: CommentResult = { ok: false, status: 503, error: 'unconfirmed' };
const FORBIDDEN: CommentResult = { ok: false, status: 403, error: 'forbidden' };

/** A server write that would pass one of the note's limits (A§5.1 Limits): `doc-cap`, `doc-cap:text` or `doc-cap:structure`. */
export class DocCapError extends Error {
  constructor(readonly limit: DocLimit = 'state') {
    super(limit === 'state' ? 'doc-cap' : `doc-cap:${limit}`);
    this.name = 'DocCapError';
  }
}

/** A note's size as its limits count it (A§5.1): its body's text and named payloads' text, its and their structs. */
export interface NoteSize {
  chars: number;
  structs: number;
}

/** The version a push keeps of the note as it was could not be stored: the push is refused and lands nothing. */
class VersionUnstored extends Error {}

/** A push that would take out a table row someone is in: answered "try again soon" (rows-in-use.ts). */
class RowInUse extends Error {}

/** A REST rename the DocDO refused in its serialized turn, writing nothing (A§8). */
export class RenameRefusedError extends Error {
  constructor(readonly reason: RenameRefusal) {
    super(`rename-${reason}`);
    this.name = 'RenameRefusedError';
  }
}

/** Where the DocDO feeds its title and body (A§5.3): the SearchDO in the Worker, a fake in the harness. */
export interface SearchFeed {
  index(entry: IndexEntry): Promise<{ linksChanged: boolean }>;
}

/** When a socket reaches DOC_SOCKET_MAX_MS from its admission here. */
const agesAt = (attachment: Attachment) => (attachment.admittedAt ?? 0) + DOC_SOCKET_MAX_MS;
const aged = (attachment: Attachment, now: number) => agesAt(attachment) <= now;

/**
 * Until when the connection's last suggest refusal was for want of room (`doc-cap`, `ops-cap`); 0 when it is not. In
 * the socket's attachment, so a wake keeps it; a grant, an ack or the end of one refusal window ends it.
 */
const noRoomUntil = (connection: Connection) => (connection.state as { noRoomUntil?: number } | null)?.noRoomUntil ?? 0;
/** The note limit the window's refusal named, which each refusal in the window names too. */
const noRoomLimit = (connection: Connection) => (connection.state as { noRoomLimit?: NoteLimit } | null)?.noRoomLimit;
function noRoom(connection: Connection, until: number, limit?: NoteLimit): void {
  if (noRoomUntil(connection) === until && noRoomLimit(connection) === limit) return;
  // Functional setState only, as attach does: the object form would wipe the rest of the attachment.
  (connection as unknown as Connection<Record<string, unknown>>).setState((previous) => ({ ...(previous ?? {}), noRoomUntil: until, noRoomLimit: limit }));
}

/**
 * A connection whose fork resumed its leases on another socket (the page gave it up; the DocDO had not seen it close).
 * In the socket's attachment, so a wake keeps it: its later suggest frames do nothing and count nothing.
 */
const retired = (connection: Connection) => (connection.state as { retired?: boolean } | null)?.retired === true;
function retire(connection: Connection): void {
  (connection as unknown as Connection<Record<string, unknown>>).setState((previous) => ({ ...(previous ?? {}), retired: true }));
}

/** The trashes holding the doc closed, each with when the alarm may settle it. */
function holdsOf(store: DocStore): Map<string, number> {
  const raw = store.meta('holds');
  return new Map(raw ? Object.entries(JSON.parse(raw) as Record<string, number>) : []);
}

/** The `updatedAt` each open record's idle check last ran at. */
function readIdleChecked(raw: string | null): Map<string, number> {
  return new Map(raw ? Object.entries(JSON.parse(raw) as Record<string, number>) : []);
}

/** A socket the DO may still send to and read from. */
/** The clock ranges kept per client per socket for named moves; contiguous writes merge into one. */
const WRITTEN_RANGES = 256;

/** Each client a frame writes structs for, with its state before the frame applies. */
function clientStates(store: Y.Doc['store'], structs: ReturnType<typeof Y.decodeUpdate>['structs']): Map<number, number> {
  const states = new Map<number, number>();
  for (const struct of structs) if (!states.has(struct.id.client)) states.set(struct.id.client, Y.getState(store, struct.id.client));
  return states;
}

const isOpen = (connection: Connection) => connection.readyState === undefined || connection.readyState === 1;

/** Who a removed picture's comments may follow (comments.md §15): a principal in one sign-in session, else one socket. */
const followerOf = (attachment: Attachment): string => `${attachment.principalId}:${attachment.sessionId ?? attachment.nonce ?? ''}`;

/** Who a socket's removals are named for: a person, or an agent writing directly. */
const removerOf = (attachment: Attachment): Remover => ({
  id: attachment.principalId, name: attachment.name, kind: attachment.kind === 'agent' ? 'agent' : 'user',
});

const sizeOf = (message: WSMessage) => (typeof message === 'string' ? message.length : message.byteLength);

const isConnection = (origin: unknown): origin is Connection =>
  typeof origin === 'object' && origin !== null && typeof (origin as Connection).send === 'function' && 'id' in origin;

/**
 * Classifies frames for payload ids the store has never seen; never written. Made on first use: a Y.Doc draws a
 * random client id, which workerd refuses in global scope.
 */
let unknownPayload: Y.Doc | null = null;

/**
 * What a payload frame's own structs put on the server: for each client in it, the end of its clock range, as far as
 * the doc holds it contiguously. Never more than the frame carried, so an ack tells the client nothing it did not send.
 */
function coverage(doc: Y.Doc, update: Uint8Array): Map<number, number> {
  const covered = new Map<number, number>();
  for (const [client, end] of Y.parseUpdateMeta(update).to) {
    const held = Math.min(end, Y.getState(doc.store, client));
    if (held > 0) covered.set(client, held);
  }
  return covered;
}

/** y-partyserver's guard: a socket that is closing or closed is skipped. */
function send(connection: Connection, message: Uint8Array): void {
  if (connection.readyState !== undefined && connection.readyState !== 0 && connection.readyState !== 1) return;
  try {
    connection.send(message);
  } catch {
    // closing; its close handler runs
  }
}

/**
 * One per doc, addressed by idFromName(docId) at /parties/doc-d-o/<docId> (A§5.1). The Worker authenticates every
 * socket and sets the trusted headers; this class persists, seeds, gates writes and answers RPCs. Every RPC that
 * reads the doc starts with ready(), so a stub that outlives an eviction never reads an empty doc.
 */

/** A state vector naming no client: the whole doc is missing. */
const EMPTY_VECTOR = Y.encodeStateVector(new Map());

/**
 * The budget a step 1 draws on: its principal's, or for an anonymous link viewer its link's at its client address, so
 * reconnecting or opening sockets in parallel does not multiply it (T3.S14, T3.B25).
 */
function budgetKey(attachment: Attachment): string {
  return attachment.kind === 'anonymous' ? `\u0000link:${attachment.shareToken ?? ''}\u0000${attachment.address ?? ''}` : attachment.principalId;
}

/** A sync step 1's state vector, a view into `message`. */
function stateVectorOf(message: ArrayBuffer | ArrayBufferView): Uint8Array {
  const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  const decoder = decoding.createDecoder(bytes);
  decoding.readVarUint(decoder);
  decoding.readVarUint(decoder);
  return decoding.readVarUint8Array(decoder);
}

/** The share of `doc`'s clocks `vector` lacks: 1 for a fresh client, 0 for one up to date. */
function missingShare(doc: Y.Doc, vector: Uint8Array): number {
  const theirs = Y.decodeStateVector(vector);
  let total = 0;
  let missing = 0;
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) {
    total += clock;
    missing += Math.max(0, clock - (theirs.get(client) ?? 0));
  }
  return total > 0 ? missing / total : 0;
}

const hexOf = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
/** The id a comment's words are kept under when they cannot go where a push's file put them: fixed by both. */
const keptId = (id: string, text: string, n: number): string => 'k' + hexOf(sha256(new TextEncoder().encode(id + '\n' + text + (n ? `\n${n}` : '')))).slice(0, 20);

/** A withheld id as an attachment keeps it: 72 bits of its SHA-256, so 64 of them fit beside the rest. */
const withheldKey = (id: string): string => bytesToBase64(sha256(new TextEncoder().encode(id)).subarray(0, 9));

/** The least share of a whole state an answer costs, so tiny answers are bounded in number too. */
const MIN_ANSWER_SHARE = 1 / 4096;
/** The least share of its target an answer costs: every encode walks the target's whole delete set. */
const MIN_TARGET_SHARE = 1 / 32;
/** A save slower than this waits for writes to pause (T3.S6: large pastes, their undo and redo). */
const SLOW_FRAME_MS = 1_000;
/** The most structs one comment write adds to the note: a root's record and its anchor (A§5.1 Limits). */
const COMMENT_STRUCTS = 2;
/** Marker ranges a push may carry per comment the note can hold: past it the push is refused before any work on them. */
const MARKER_RANGES_PER_COMMENT = 2;

/** A slow save waits for this long without a client write. */
const WRITE_PAUSE_MS = 2_000;
/** A suggester's new records notify the bell at most once per this long. */
const NOTICE_COALESCE_MS = 10 * 60_000;
/** The heavy steps the reset test hook can arm (A§19): a reset there comes after everything written so far is stored. */
const RESET_STEPS = ['idle-preview'] as const;
type ResetStep = (typeof RESET_STEPS)[number];

export class DocDO extends YServer<SyncEnv> {
  static options = { hibernate: true };
  /** Static so the Node harness can shrink them. */
  static limits: DocLimits = {
    stateCapBytes: STATE_CAP_BYTES,
    textCharCap: TEXT_CHAR_CAP,
    structCap: STRUCT_CAP,
    structHeadroom: STRUCT_HEADROOM,
    heldStructCap: STRUCT_CAP,
    maxConnections: MAX_CONNECTIONS,
    writeRate: WRITE_RATE,
    awarenessMaxBytes: AWARENESS_MAX_BYTES,
    maxComments: COMMENTS_PER_DOC,
    withheldIdsPerConnection: 64,
    withheldBytesPerIdentity: Math.floor(STATE_CAP_BYTES / 4),
    inboxFramesPerConnection: 256,
    // A workerd frame is at most 1 MiB, so one socket may always have its largest frame waiting.
    inboxBytesPerConnection: 2 * 1024 * 1024,
    inboxBytes: 8 * 1024 * 1024,
    accessDeadlineMs: ACCESS_DEADLINE_MS,
    workingRate: WORKING_EXPORT_DOC_RATE,
    answerBudget: ANSWER_BUDGET,
    anonymousSocketsPerAddress: ANONYMOUS_SOCKETS_PER_ADDRESS,
    waitingAnswerBytesPerConnection: 128 * 1024,
    repairsPerFrame: 10_000,
  };
  /** Where the title, filename and updated_at projections land (A§5.1). */
  static projectionTarget: (env: SyncEnv) => ProjectionTarget | null = (env) => (env?.DB ? d1Projections(env.DB, (id, touch) => publishMeta(env, [id], touch)) : null);
  /** Where a settle reads whether the doc is in Trash: D1, the one source of truth (A§8). */
  static liveness: (env: SyncEnv) => TrashedInD1 | null = (env) => (env?.DB
    ? async (docId) => {
      const row = await env.DB.prepare('SELECT deleted_at FROM docs WHERE id = ?').bind(docId).first<{ deleted_at: number | null }>();
      return !row || row.deleted_at !== null;
    }
    : null);
  /** Where a socket registers for sign-out and agent-key revocation (A§5.2). */
  static registry: (env: SyncEnv) => SocketRegistry | null = (env) => (env?.PrincipalDO
    ? async (principalId, sessionId, docId) => (await getServerByName(env.PrincipalDO, principalId)).registerDocSocket(sessionId, docId)
    : null);
  /**
   * How sockets are re-validated before each frame (A§8 pull validation). The Worker installs the one resolver
   * (apps/web/src/server.ts); with none, frames apply as they arrive (the Node harness).
   */
  static access: (env: SyncEnv) => AccessCheck | null = () => null;
  /** Who hears of a new live suggestion (the bell); installed by the Worker. */
  static suggestionNotices: (env: SyncEnv) => SuggestionNotifier | null = () => null;

  /** Where versions above VERSION_SPILL_BYTES go (A§14): the ASSETS bucket. */
  static versionBlobs: (env: SyncEnv) => VersionBlobs | null = (env) => (env?.ASSETS ? {
    put: async (key, body) => {
      await env.ASSETS.put(key, body, { httpMetadata: { contentType: 'application/json' } });
    },
    get: async (key) => (await env.ASSETS.get(key))?.text() ?? null,
    delete: async (keys) => env.ASSETS.delete(keys),
  } : null);

  /** Version content above this many bytes spills (A§14); tests lower it. */
  static versionSpillBytes = VERSION_SPILL_BYTES;

  /** A note's version bounds (A§14), kept by pruning; tests lower them. */
  static versionBounds: VersionBounds = VERSION_BOUNDS;

  /** A note's deletion-event bounds (A§14); tests lower them. */
  static removalBounds: RemovalBounds = REMOVAL_BOUNDS;

  /** Where the alarm publishes a recovery once a hold no route let go ends with the doc live (A§8). */
  static fanout: (env: SyncEnv) => FanoutEnv | null = (env) => (env?.DB && env.PrincipalDO ? { DB: env.DB, PrincipalDO: env.PrincipalDO } : null);

  /** Where search feeds land; null leaves the doc unindexed. */
  static searchFeed: (env: SyncEnv) => SearchFeed | null = (env) => (env?.SearchDO ? {
    index: async (entry) => (await getServerByName(env.SearchDO, SEARCH_DO_NAME)).index(entry),
  } : null);

  readonly instanceId = crypto.randomUUID();
  /** Payload work since the last reset, which the harness reads to bound it (A§10.10). */
  get payloadWork(): PayloadWork {
    return this.#payloads?.work ?? { evaluated: 0, revealed: 0, withheld: 0, deduped: 0, renamed: 0, compared: 0, held: 0 };
  }
  readonly constructedAt = Date.now();

  /** The note's text and structs as its limits count them (A§5.1 Limits). */
  async noteSize(): Promise<NoteSize> {
    await this.#ready();
    return this.#size();
  }

  #store: DocStore | null = null;
  /** When deleted blocks may go, and which windows could still type into them (T9.57, doc/keep-room.ts). */
  #keep: KeepRoom | null = null;
  /** Stored note writes whose blocks are decided once every transaction of the turn is over (#settleKeep). */
  #keepWork: { txn: Y.Transaction; origin: unknown; seq: number }[] = [];
  #markTimer: ReturnType<typeof setTimeout> | undefined;
  #comments: DocComments | null = null;
  /** Where a socket's finished paste moved commented text, for its next sync frame (T4.W). */
  readonly #moves = new WeakMap<Connection, AnchorMove[]>();
  /** The clocks each socket's own writes added, by client: a named move may only point into them (T4.W). */
  readonly #written = new WeakMap<Connection, Map<number, [from: number, to: number][]>>();
  #payloads: PayloadStore | null = null;
  /** The note's body text, exact (A§5.1 Limits). */
  #text: TextCount | null = null;
  #exported: string | null = null;
  /** The working view (§4.7), dropped with #exported by every note, record and payload update. */
  #working: string | null = null;
  #projections: Projections | null = null;
  /** Sockets that wrote since they last said they left: only their leaving hurries the trailing touch. */
  readonly #typed = new Set<string>();
  /** The title and body this instance last fed to search. */
  #fed: string | null = null;
  /** Doc edits since load; a feed marks the doc fed only if none landed while it ran. */
  #edits = 0;
  /** When the last client write landed, how long the last save took, and a save waiting for the writes to pause. */
  #lastWriteAt = 0;
  #saveMs = 0;
  #quietSave: ReturnType<typeof setTimeout> | undefined;
  /** Whether the stored `search-fed` meta is cleared (an edit the index may lack). */
  #searchStale = false;
  /** When the alarm retries a failed feed, and the failures in a row behind it. */
  #feedRetryAt: number | null = null;
  #feedFailures = 0;
  /** A feed queued by a payload edit; payload docs do not trigger the note's debounced save. */
  #payloadFeed: ReturnType<typeof setTimeout> | null = null;
  readonly #limits = (this.constructor as typeof DocDO).limits;
  readonly #rate = new WriteRate(this.#limits.writeRate.max, this.#limits.writeRate.windowMs);
  /** Working-export computations in the per-doc window; read from storage on first use, so a wake keeps them. */
  #workingExports: number[] | null = null;
  /** The doc's own deletes, merged, for proving a sub-editor's frame inert; dropped by every transaction that deletes. */
  #deleted: DeleteSet | null = null;
  /** When people last changed each table row, so a push does not take out a row someone is changing (rows-in-use.ts). */
  readonly #rowEdits = new RowEdits();
  /** Sub-editor sockets that had their one proof (in memory: a wake allows each another). */
  readonly #proved = new WeakSet<Connection>();
  readonly #acks = new AckCoalescer<Connection>((connection, deletes, payloads) => this.#ack(connection, deletes, payloads), ACK_COALESCE_MS);
  /** The deletes of the sync frame being applied, which its ack names. */
  #frameDeletes: DeleteSet | undefined;
  /** Settles run one at a time, so the last one applies the newest D1 read. */
  readonly #queue = serializer();
  /** Withheld payload ids each connection has written (digests), bounded per connection; kept in its attachment. */
  readonly #withheldWrites = new WeakMap<Connection, Map<string, string | null>>();
  /** Frames waiting for the validation that starts after they arrived, each with when it arrived. */
  #inbox: [Connection, WSMessage, number][] = [];
  /** The frames whose validation is in flight. */
  #validating: [Connection, WSMessage, number][] = [];
  /** Closes the senders whose oldest frame has waited a whole validation deadline. */
  #expiry: ReturnType<typeof setTimeout> | undefined;
  /** Frames and bytes each socket has waiting, from arrival until applied or dropped, and their total bytes. */
  readonly #waiting = new Map<Connection, { frames: number; bytes: number }>();
  #waitingBytes = 0;
  /** A flush that has not started yet; a frame arriving now joins it. */
  #pendingFlush: Promise<void> | null = null;
  /** Validations, admissions and frame batches run one at a time, in arrival order. */
  readonly #serial = serializer();
  /**
   * Each principal's answer budget in whole states, as of `at` (T3.S14). A spent one is also in `answer_budgets`, read
   * on a key's first use after a wake, so hibernating does not refill it (T3.B26).
   */
  readonly #answerBudgets = new Map<string, { left: number; at: number }>();
  #budgetTable = false;
  /** Each socket's step 1s waiting for its budget, the latest per target ('' the note, else a payload id), and their bytes. */
  readonly #waitingAnswers = new Map<Connection, { bytes: number; frames: Map<string, Uint8Array> }>();
  #answerTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the next access tick is due; null when no frame came since the last one. In memory: a wake starts idle. */
  #tickAt: number | null = null;
  /** The one writer of `suggestions` (reserved client S) and the suggestion ingest (docs/design/suggestions.md). */
  #suggestions: SuggestionsWriter | null = null;
  #ingest: SuggestIngest | null = null;
  /** A `push --suggest` in progress, by its connection: the records it created, noticed only once it is admitted whole. */
  #heldNotices = new Map<string, { record: string; author: string }[]>();
  /**
   * When the next idle check of open records is due (§4.7: an idle record with nothing to show is rejected by the
   * system), and the `updatedAt` each open record was last checked at, kept in storage (`idle-checked`) across wakes.
   */
  #idleAt: number | null = null;
  #idleChecked = new Map<string, number>();
  /** Suggest refusals per principal in the last window, and principals cooling down (until when). In storage. */
  #cooldowns: SuggestCooldowns | null = null;
  #versions: VersionStore | null = null;
  /** Deletion events, who wrote what, and who last saw History (A§14). */
  #removals: Removals | null = null;
  /** People one of whose sockets showed the note in a pane during this visit (A§14): their leaving is seeing it. */
  readonly #viewed = new Set<string>();
  #bases: BaseCache | null = null;
  #ops: OpAnswers<PushVerdict> | null = null;
  /** Updates since the last auto version, and who made them; persisted in meta so a wake keeps them (A§14). */
  #versionUpdates = 0;
  #stagedRetry: ReturnType<typeof setTimeout> | null = null;
  /** A staged move is running; a pass that finds one leaves its staged versions to it (`again` reruns it). */
  #migrating = false;
  #migrateAgain = false;
  #versionAuthors = new Set<string>();
  /** Agents shown in the face pile after a push (A§10.7), by agent id: their awareness client and until when. In memory. */
  readonly #bots = new Map<string, { client: number; name: string; until: number; timer: ReturnType<typeof setTimeout> | null }>();

  /** Runs inside partyserver's blockConcurrencyWhile, so a woken DO replays before it sees any frame. */
  override async onLoad(): Promise<void> {
    const store = new DocStore(this.ctx.storage);
    // The naming index is built by the replay itself, from each transaction's own structs.
    const payloads = new PayloadStore(this.ctx.storage, this.document, {
      broadcast: (id, update, origin) => this.#broadcastPayload(id, update, origin),
      persisted: (_id, _update, origin) => {
        this.#exported = null;
        this.#working = null;
        this.#edited(store);
        this.#versionTouched(store, origin);
        if (isConnection(origin)) {
          this.#typed.add(origin.id);
          this.#projections?.touch();
        }
        // A payload write, a client's or a server's (a push or restore that changes only a payload), reaches no onSave.
        if (origin !== JANITOR && !this.#payloadFeed) this.#payloadFeed = setTimeout(() => {
          this.#payloadFeed = null;
          void this.#feedSearch();
          // So the activity trigger is checked here too (A§14).
          void this.#activityVersion(store).catch((error: unknown) => console.error('DocDO activity version failed', error));
        }, PAYLOAD_FEED_MS);
      },
      principalOf: (origin) => (isConnection(origin) ? (attachmentOf(origin)?.principalId ?? '') : null),
    });
    // Before the replay, which counts nothing: it runs under `persistence`.
    this.#versionUpdates = Number(store.meta('version-updates') ?? 0);
    this.#versionAuthors = new Set(JSON.parse(store.meta('version-authors') ?? '[]') as string[]);
    const Doc = this.constructor as typeof DocDO;
    this.#versions = new VersionStore(this.ctx.storage.sql, this.name, () => Doc.versionBlobs(this.env), Doc.versionSpillBytes,
      (run) => this.ctx.storage.transactionSync(run), () => Doc.versionBounds);
    this.#bases = new BaseCache(this.ctx.storage.sql);
    this.#ops = new OpAnswers(this.ctx.storage.sql);
    this.#removals = new Removals(new RemovalLog(this.ctx.storage.sql, () => Doc.removalBounds), {
      capture: () => this.#capture(),
      saveBefore: (content, at) => this.#saveBefore(content, at),
      // Only to the person told, on their own admitted sockets that may see who is here (A§8): a link alone never
      // learns who deleted what.
      tell: (principal, event) => {
        const text = JSON.stringify(event satisfies ServerEvent);
        for (const connection of this.getConnections()) {
          const attachment = attachmentOf(connection);
          if (!attachment || attachment.kind === 'anonymous' || attachment.pending || !attachment.presenceAllowed || attachment.principalId !== principal) continue;
          this.sendCustomMessage(connection, text);
        }
      },
    });
    store.load(this.document);
    // Before anything counts the note: the load retains every dead block, and only those a window may still type
    // into stay (T9.57). A note nobody has edited since the update then holds exactly what the earlier build held.
    const keep = new KeepRoom(this.ctx.storage.sql, this.document);
    keep.loaded(new Set([...this.#all()].map((connection) => attachmentOf(connection)?.window).filter(isWindowId)), Date.now());
    this.#keep = keep;
    // The note's text is counted once the replay is in, then kept exact per transaction and re-counted per compaction.
    const text = new TextCount(this.document);
    store.compacted = () => text.recount();
    this.#text = text;
    this.#store = store;
    this.#payloads = payloads;
    this.document.on('update', (update: Uint8Array, origin: unknown, _doc: Y.Doc, txn: Y.Transaction) => this.#persist(store, update, origin, txn));
    // Blocks that died or were kept are decided once the turn's transactions are over, never inside one (T9.57).
    this.document.on('afterAllTransactions', () => this.#settleKeep());
    this.document.on('afterTransaction', (txn: Y.Transaction) => {
      if (txn.deleteSet.clients.size > 0) this.#deleted = null;
      if (isConnection(txn.origin)) this.#rowEdits.note(txn);
    });
    // R from meta and the anchor indexes from the `a:` records (comments.md §3, I8).
    this.#comments = new DocComments(this.document, store);
    migrateFrontmatter(this.document, 'frontmatter-migration');
    const migrated = migratePayloads(this.document, (id, value) => {
      if (!payloads.has(id)) seedPayload(payloads.doc(id), value, JANITOR);
    });
    // The migrated text leaves the note's rows too.
    if (migrated) store.compact(this.document);
    payloads.loaded();
    attachPayloadSource(this.document, {
      read: (id) => payloads.read(id),
      has: (id) => payloads.has(id),
      write: (id, update) => payloads.write(id, update, SERVER_IMPORT),
      totalBytes: () => payloads.totalBytes,
      bytesOf: (id) => payloads.bytesOf(id),
    });
    // After every note update (a frame, a server write, a restore, a push): reveal and keep one element per id.
    this.document.on('afterAllTransactions', () => payloads.settle(() => this.#connected()));
    // A client on the earlier binding deletes a key its undo first wrote; its default goes back (A§10.11).
    keepLeanKeys(this.document, serverLeanDefaults(), LEAN_KEYS, isConnection);
    this.#seed(store);
    this.#comments.flush();
    let client = Number(store.meta('suggestions-client'));
    if (!client) {
      client = newSuggestionsClient(this.document);
      store.setMeta('suggestions-client', String(client));
    }
    this.#suggestions = new SuggestionsWriter(this.document, client);
    this.#cooldowns = new SuggestCooldowns(this.ctx.storage.sql);
    this.#ingest = new SuggestIngest(this.document, {
      stateCap: this.#limits.stateCapBytes,
      // Built on the first op that names a node type, so a wake pays nothing for it.
      registry: { has: (type) => nodeRegistry().has(type) },
      leases: new SqlLeases(this.ctx.storage.sql),
      // The note plus every stored payload, withheld ones included, as #overCap counts (A§10).
      stateBytes: () => store.stateBytes + payloads.totalBytes,
      // Only a served payload places a payload op; a withheld one is accept's G4 to refuse, and reads as unknown here.
      payloadDoc: (id) => (payloads.served(id) ? payloads.doc(id) : undefined),
      onCreated: (record, author, continues, connection) => {
        if (continues) return;
        const held = this.#heldNotices.get(connection);
        if (held) held.push({ record, author });
        else this.#noticeSuggestion(record, author);
      },
      limit: (growth) => this.#recordLimit(growth),
      onSuperseded: (nonce, principal) => this.#retireConnection(nonce, principal),
      newer: (nonce, holders, principal) => this.#openedAfter(nonce, holders, principal),
    });
    store.onCompacted = () => this.#ingest?.compacted();
    this.document.getMap(SUGGESTIONS).observeDeep(() => {
      if (this.#idleAt !== null) return;
      this.#idleAt = Date.now() + EMPTY_IDLE_MS;
      void this.#schedule(holdsOf(store)).catch((error: unknown) => console.error('DocDO could not schedule the idle check', error));
    });
    // A wake forgets when the idle check was due, so an open record not checked since its last change gets one at the
    // next alarm.
    this.#idleChecked = readIdleChecked(store.meta('idle-checked'));
    const unchecked = (id: string) => {
      const meta = readMeta(this.document, id);
      return meta?.status === 'open' && this.#idleChecked.get(id) !== meta.updatedAt;
    };
    if (recordIds(this.document).some(unchecked)) this.#idleAt = Date.now();
    const target = (this.constructor as typeof DocDO).projectionTarget(this.env);
    if (target) {
      const projections = new Projections(this.name, target, store.meta('title-projected'), (title) => store.setMeta('title-projected', title));
      this.#project(projections);
      // A title whose projection failed before an eviction projects now.
      projections.reconcile(this.document.getText('title').toString());
    }
    // A wake re-feeds only a doc the index may lack (L§4.14): an edit whose feed never landed, or an older entry
    // shape; once onStart has served the waiting frames. A doc being created is fed by the save its content triggers.
    this.#searchStale = store.meta('search-fed') !== SEARCH_FEED_VERSION;
    if (this.#searchStale && store.meta('created') !== null) setTimeout(() => void this.#feedSearch(), WAKE_FEED_MS);
    // Spills a previous instance could not delete are retried after a wake.
    // A spill written before its row, or discarded after it, may be all that is left; the marker is set only later.
    if (store.meta(VERSIONS_DIRTY) === '1' || this.#versions?.pending()) setTimeout(() => void this.#versionsChanged(), WAKE_FEED_MS);
  }

  /**
   * Debounced by y-partyserver (2 s, at most 10 s). On a large note its compaction and search export take seconds, and
   * at most every 10 s while a large paste streams in they held the DO, with the writes it was applying, past a peer's
   * 12 s silence limit (T3.S6): a save that took over a second waits until the writes pause.
   */
  override async onSave(): Promise<void> {
    clearTimeout(this.#quietSave);
    if (this.#saveMs > SLOW_FRAME_MS && Date.now() - this.#lastWriteAt < WRITE_PAUSE_MS) {
      this.#quietSave = setTimeout(() => void this.onSave(), WRITE_PAUSE_MS);
      return;
    }
    const started = Date.now();
    const wrote = !!this.#store && this.#store.pendingRows > 0;
    if (this.#store && wrote) this.#store.compact(this.document);
    await this.#feedSearch();
    if (this.#store) await this.#activityVersion(this.#store);
    this.#saveMs = Date.now() - started;
  }

  override async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const store = await this.#ready();
    const attachment = attachmentFrom(ctx.request.headers);
    // An unanswered liveness read admits nobody (the 101 waits for it, so no frame arrives first).
    try {
      await this.#healMissedSettle(store, connection);
    } catch (error) {
      console.error('DocDO admission could not confirm the doc is live', error);
      connection.close(TRY_AGAIN, 'unconfirmed');
      return;
    }
    const deleted = store.meta('deleted') === '1' || holdsOf(store).size > 0;
    const code = connectCode(attachment, {
      revoked: store.revoked,
      deleted,
      connections: [...this.#all()].length,
      maxConnections: this.#limits.maxConnections,
    });
    if (code !== null || !attachment) {
      // A pane that re-asked while a hold persists is told too once the hold ends with the doc live.
      if (code === CLOSE.deleted && holdsOf(store).size > 0 && attachment && attachment.kind !== 'anonymous') {
        this.#keepHolders([{ principalId: attachment.principalId, shareToken: attachment.shareToken }]);
      }
      connection.close(code ?? CLOSE.noPrincipal, 'refused');
      return;
    }
    if (attachment.kind === 'anonymous' && this.#anonymousSockets(budgetKey(attachment)) >= this.#limits.anonymousSocketsPerAddress) {
      connection.close(CLOSE.connectionLimit, 'refused');
      return;
    }
    if (this.#coolingDown(attachment.principalId)) {
      connection.close(CLOSE.connectionLimit, SUGGEST_COOLDOWN_REASON);
      return;
    }
    const check = this.#accessCheck();
    // Pending until validated: no broadcast reaches it and none of its frames apply before then (A§8).
    const params = new URL(ctx.request.url).searchParams;
    // A client that names no window (a script, a test client) is a window per socket: it may type too.
    const named = params.get(WINDOW_PARAM);
    const window = !roleAtLeast(attachment.role, 'editor') ? undefined
      : isWindowId(named) ? named : `s-${crypto.randomUUID()}`;
    attach(connection, { ...attachment, nonce: crypto.randomUUID(), admittedAt: Date.now(), pending: check !== null });
    this.#register(connection, attachment, store);
    if (attachment.kind !== 'anonymous') this.#removals?.log.visited(attachment.principalId, Date.now());
    // Admission re-checks once the socket is registered, so a revocation that commits while the Worker resolved the
    // role, or after, is seen here or by the socket's first frame (A§8 pull validation).
    if (check) {
      try {
        await this.#serial(() => this.#validate(check, [connection]));
      } catch (error) {
        console.error('DocDO admission could not validate access', error);
        connection.close(TRY_AGAIN, 'unvalidated');
        return;
      }
      if (!isOpen(connection)) return;
      this.#tickAt ??= Date.now() + ACCESS_TICK_MS;
    }
    // An editor window could type into what dies from here on (T9.57), once its access is checked; one the server
    // knows keeps its position.
    if (window) {
      attach(connection, { ...attachmentOf(connection)!, window });
      const retires = params.get(RETIRES_PARAM);
      // A window past the cutoff is given up before it opens, whether or not the alarm has run: it gets no hold back.
      this.#keep?.collectStable(Date.now());
      this.#keep?.opened(window, attachment.principalId, store.lastSeq, isWindowId(retires) ? retires : null);
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    writeSyncStep1(encoder, this.document);
    connection.send(encoding.toUint8Array(encoder));
    // The payload bytes the cap counts, withheld ones too (a client holds only the payloads its tree names); none: 0.
    const payloadBytes = this.#payloads?.totalBytes ?? 0;
    if (payloadBytes > 0) this.sendCustomMessage(connection, JSON.stringify({ t: 'usage', pb: payloadBytes } satisfies ServerEvent));
    // A window that comes back behind a death confirms it once its backlog is in (receipts, T9.57).
    this.#sendMarks(connection);
    // History's dot (A§14): sent only when someone else changed the note since this person last saw it; no dot
    // is the default, so a socket with nothing new hears nothing.
    const removals = this.#removals?.log;
    if (removals && attachment.kind !== 'anonymous' && removals.unseen(attachment.principalId)) {
      this.sendCustomMessage(connection, JSON.stringify({ t: 'history-dot', unseen: true } satisfies ServerEvent));
    }
    // Presence as the admission's own validation left it: a link-only socket sees no one (A§8).
    const admitted = attachmentOf(connection);
    if (admitted && !admitted.pending && admitted.presenceAllowed && this.document.awareness.getStates().size) {
      connection.send(awarenessFrame(this.document.awareness, [...this.document.awareness.getStates().keys()]));
    }
    await this.#schedule(holdsOf(store));
    // Frames it sent while pending waited in the inbox.
    if (check && this.#inbox.length > 0) await this.#drain();
  }

  /**
   * With an access check, a frame waits for a validation that starts after it arrived (A§8 pull validation): a
   * revocation committed before then closes the socket it outdates, and the frame never applies. Frames arriving
   * while one validation is in flight share the next.
   */
  override onMessage(connection: Connection, message: WSMessage): void | Promise<void> {
    if (!this.#accessCheck()) {
      this.#handle(connection, message);
      return;
    }
    if (!isOpen(connection)) return;
    // Bounded before it waits: a socket that queues past its share, or past the DO's, closes 1013 and resends later.
    const bytes = sizeOf(message);
    const waiting = this.#waiting.get(connection) ?? { frames: 0, bytes: 0 };
    if (waiting.frames + 1 > this.#limits.inboxFramesPerConnection || waiting.bytes + bytes > this.#limits.inboxBytesPerConnection
      || this.#waitingBytes + bytes > this.#limits.inboxBytes) {
      this.#dropWaiting(connection);
      connection.close(TRY_AGAIN, 'inbox full');
      return;
    }
    this.#waiting.set(connection, { frames: waiting.frames + 1, bytes: waiting.bytes + bytes });
    this.#waitingBytes += bytes;
    this.#inbox.push([connection, message, Date.now()]);
    this.#armExpiry();
    return this.#drain();
  }

  /** A waiting frame leaves the bound's accounting: applied, dropped or refused. */
  #taken(connection: Connection, message: WSMessage): void {
    const bytes = sizeOf(message);
    this.#waitingBytes = Math.max(0, this.#waitingBytes - bytes);
    const waiting = this.#waiting.get(connection);
    if (!waiting) return;
    if (waiting.frames <= 1) this.#waiting.delete(connection);
    else this.#waiting.set(connection, { frames: waiting.frames - 1, bytes: Math.max(0, waiting.bytes - bytes) });
  }

  /** Drops the frames a closing socket has waiting in the inbox (a batch being validated skips them itself). */
  #dropWaiting(connection: Connection): void {
    if (!this.#waiting.has(connection)) return;
    this.#inbox = this.#inbox.filter(([queued, message]) => {
      if (queued !== connection) return true;
      this.#taken(queued, message);
      return false;
    });
  }

  /**
   * A frame waits at most one validation deadline from its arrival, queued behind another validation or in its own
   * (L§4.7): then its sender closes 1013 and every frame it has waiting drops, so a late validation applies none.
   */
  #armExpiry(): void {
    if (this.#expiry !== undefined) return;
    let oldest = Infinity;
    for (const [connection, , at] of [...this.#inbox, ...this.#validating]) if (isOpen(connection)) oldest = Math.min(oldest, at);
    if (oldest === Infinity) return;
    this.#expiry = setTimeout(() => {
      this.#expiry = undefined;
      const due = Date.now() - this.#limits.accessDeadlineMs;
      const expired = new Set<Connection>();
      for (const [connection, , at] of [...this.#inbox, ...this.#validating]) if (at <= due) expired.add(connection);
      for (const connection of expired) {
        this.#dropWaiting(connection);
        if (isOpen(connection)) connection.close(TRY_AGAIN, 'unvalidated');
      }
      this.#armExpiry();
    }, Math.max(0, oldest + this.#limits.accessDeadlineMs - Date.now()));
  }

  #drain(): Promise<void> {
    if (this.#pendingFlush) return this.#pendingFlush;
    const flush = this.#serial(() => this.#flush());
    this.#pendingFlush = flush;
    return flush;
  }

  /** Only validated sockets: y-partyserver's update and awareness broadcasts and every relay here go through this. */
  override *getConnections<TState = unknown>(tag?: string): Iterable<Connection<TState>> {
    for (const connection of super.getConnections<TState>(tag)) {
      const attachment = attachmentOf(connection);
      if (attachment && !attachment.pending) yield connection;
    }
  }

  /** Every accepted socket, validated or not: what closes, counts and schedules. */
  #all(): Iterable<Connection> {
    return super.getConnections();
  }

  async #flush(): Promise<void> {
    this.#pendingFlush = null;
    const batch = this.#inbox.splice(0);
    this.#validating = batch;
    try {
      await this.#flushBatch(batch);
    } finally {
      this.#validating = [];
      clearTimeout(this.#expiry);
      this.#expiry = undefined;
      this.#armExpiry();
    }
  }

  async #flushBatch(batch: [Connection, WSMessage, number][]): Promise<void> {
    const check = this.#accessCheck();
    if (check) {
      try {
        await this.#validate(check);
      } catch (error) {
        // Fail closed: nothing applies unvalidated. The clients reconnect and resend.
        console.error('DocDO could not validate access; refusing frames', error);
        for (const [connection, message] of batch) {
          this.#taken(connection, message);
          connection.close(TRY_AGAIN, 'unvalidated');
        }
        return;
      }
    }
    const deferred: [Connection, WSMessage, number][] = [];
    for (const [connection, message, at] of batch) {
      const attachment = attachmentOf(connection);
      // Still being admitted: its frames wait for its own validation, which drains them.
      if (isOpen(connection) && (!attachment || attachment.pending)) {
        deferred.push([connection, message, at]);
        continue;
      }
      this.#taken(connection, message);
      if (!isOpen(connection)) continue;
      try {
        this.#handle(connection, message);
      } catch (error) {
        console.error('DocDO frame failed', error);
      }
    }
    this.#inbox.unshift(...deferred);
    if (check && this.#tickAt === null && this.#connected()) {
      this.#tickAt = Date.now() + ACCESS_TICK_MS;
      const store = this.#store;
      if (store) await this.#schedule(holdsOf(store));
    }
  }

  #handle(connection: Connection, message: WSMessage): void {
    const attachment = attachmentOf(connection);
    const store = this.#store;
    if (!attachment || !store) {
      connection.close(CLOSE.noPrincipal, 'no principal');
      return;
    }
    const revoked = revocationCode(attachment, store.revoked);
    if (revoked !== null) {
      connection.close(revoked, 'revoked');
      return;
    }
    if (aged(attachment, Date.now())) {
      connection.close(TRY_AGAIN, 'aged');
      return;
    }
    if (typeof message === 'string') {
      super.onMessage(connection, message);
      return;
    }
    const frame = parseFrame(message);
    if (frame.kind === 'other') return;
    if (frame.kind === 'payload') {
      if (this.#payloads) this.#payloadFrame(connection, attachment, store, this.#payloads, frame.payload);
      return;
    }
    if (frame.kind === 'moves') {
      if (roleAtLeast(attachment.role, 'editor')) this.#moves.set(connection, frame.moves);
      return;
    }
    if (frame.kind === 'follow') {
      if (!this.#rate.allow(connection)) {
        connection.close(CLOSE.writeRate, 'write rate');
        return;
      }
      if (roleAtLeast(attachment.role, 'editor') && !this.isReadOnly(connection)) this.#follow(connection, attachment, store, frame.follows);
      return;
    }
    if (frame.kind === 'awareness') {
      if (!awarenessTooLarge(frame.bytes, this.#limits.awarenessMaxBytes)) receivePresence(this.document.awareness, connection, message, [...this.getConnections()], (id) => this.#botClient(id));
      return;
    }
    if (frame.kind === 'step1') {
      const vector = stateVectorOf(message);
      if (this.#mayAnswer(connection, attachment, '', store.stateBytes, vector, () => this.document)) this.#answer(connection, vector);
      return;
    }
    // Inert frames (every step 2 answering a step 1) pass whatever the role; writes meet the gates.
    /** A frame Yjs will apply: an editor's write. */
    let applying: ReturnType<typeof Y.decodeUpdate> | null = null;
    /** Read for this frame only, whatever becomes of it. */
    let moves: AnchorMove[] | undefined;
    if (frame.kind === 'sync') {
      moves = this.#moves.get(connection);
      this.#moves.delete(connection);
      let decoded: ReturnType<typeof Y.decodeUpdate>;
      try {
        decoded = Y.decodeUpdate(frame.update);
      } catch {
        this.#refuse(connection, 'unresolved', CLOSE.writeRefused);
        return;
      }
      const writer = roleAtLeast(attachment.role, 'editor');
      // Below editor the frame never applies, so its classification is bounded by its own size (I5).
      const budget = writer ? Infinity : frame.update.byteLength * CLASSIFY_BUDGET_PER_BYTE + 1024;
      const classified = classifySync(this.document, frame.update, decoded, budget);
      const { missing, deletes } = classified;
      // A frame past its budget is a write unless proved inert, so its refusal is counted like any other.
      const changes = classified.changes || (classified.exhausted && !this.#provedInert(connection, decoded.ds));
      const guarded = () => !!this.#comments?.check(decoded);
      // Only the DocDO writes `suggestions` (I2), and a leased client id only ever writes a record (A§5.1 step 4).
      const leased = () => !!this.#suggestions?.touches(decoded) || !!this.#ingest?.namesLease(frame.update);
      if (changes && this.#refused(connection, attachment, () => this.#noteLimit(store, frame.update, decoded.structs), missing, guarded, leased)) return;
      // Words for a block the server has collected would be stored as empty placeholders: refused out loud instead,
      // so the window offers them back (T9.57). A frame that only names what the doc holds is never one.
      if (changes && lostOnArrival(this.document, decoded.structs)) {
        this.#refuse(connection, 'unresolved', CLOSE.writeRefused);
        return;
      }
      // Gate 2b on every step 2 or update, inert or not, whatever the role: no client frame reaches `comments`
      // (comments.md §3, I1). O(frame · log); it follows no references.
      if (!changes && guarded()) {
        this.#refuse(connection, 'protected-type', CLOSE.writeRefused);
        return;
      }
      if (!changes && roleAtLeast(attachment.role, 'editor')) {
        // The doc already holds it, so nothing persists to ack it: an editor's reconnect step 2 after its ack was lost
        // with the old socket. Acked too, so the client learns its edits are on the server (A§10.6).
        this.#acks.schedule(connection, deletes);
      }
      this.#frameDeletes = deletes;
      if (changes && !this.isReadOnly(connection)) applying = decoded;
    }
    if (moves && applying) this.#comments?.expectMoves(this.#ownMoves(connection, moves));
    if (applying) this.#comments?.removing(followerOf(attachment));
    const before = applying ? clientStates(this.document.store, applying.structs) : null;
    // A frame that removes words is read before it applies: once applied, a deleted block forgets its text.
    if (applying && applying.ds.clients.size > 0) {
      try {
        this.#removals?.frame(removerOf(attachment), this.document, applying.ds);
      } catch (error) {
        console.error('DocDO could not read a removal', error);
      }
    }
    try {
      super.onMessage(connection, message);
    } finally {
      this.#frameDeletes = undefined;
      this.#comments?.expectMoves(undefined);
      this.#comments?.removing(null);
      if (before) this.#noteWritten(connection, before);
    }
    if (frame.kind === 'sync') this.#afterFrame(connection, store, applying ? applying.structs : []);
  }

  /** Records the clocks this frame added for each client it wrote, from the states before it applied. */
  #noteWritten(connection: Connection, before: Map<number, number>): void {
    let written = this.#written.get(connection);
    const principal = attachmentOf(connection)?.principalId;
    const now = Date.now();
    for (const [client, from] of before) {
      const to = Y.getState(this.document.store, client);
      if (to <= from) continue;
      // Who wrote each client, so a later removal can say whose words went (A§14).
      if (principal) this.#removals?.log.wrote(principal, client, to, now);
      if (!written) this.#written.set(connection, (written = new Map()));
      const ranges = written.get(client) ?? [];
      const last = ranges[ranges.length - 1];
      if (last && last[1] === from) last[1] = to;
      else ranges.push([from, to]);
      if (ranges.length > WRITTEN_RANGES) ranges.shift();
      written.set(client, ranges);
    }
  }

  /**
   * Comments a picture's removal detached follow the pictures its remover's paste put back (comments.md §15). The
   * remover is a principal in one sign-in session, so a reconnect of the tab still counts; DocComments checks the rest.
   */
  #follow(connection: Connection, attachment: Attachment, store: DocStore, follows: PictureFollow[]): void {
    if (!this.#comments || holdsOf(store).size > 0 || store.meta('deleted') === '1') return;
    const written = this.#written.get(connection);
    const own = (item: Y.Item) => this.#removals?.log.writerOf(item.id.client) === attachment.principalId
      || !!written?.get(item.id.client)?.some(([from, to]) => item.id.clock >= from && item.id.clock < to);
    this.#comments.follow(followerOf(attachment), follows, own);
  }

  /**
   * The moves whose start and end both name items this socket's own writes added, so a hint can only carry a comment
   * onto text its sender wrote (its paste's copy), never onto words that were there before.
   */
  #ownMoves(connection: Connection, moves: AnchorMove[]): AnchorMove[] {
    const written = this.#written.get(connection);
    if (!written) return [];
    const own = (position: string) => {
      const item = positionItem(position);
      return !!item && !!written.get(item.client)?.some(([from, to]) => item.clock >= from && item.clock < to);
    };
    return moves.filter(([, start, end]) => own(start) && own(end));
  }

  /**
   * After a client frame applies: nothing it carried may wait in Yjs's pending queues to integrate after a later
   * write, so a parked struct or delete is dropped and the frame refused, as is a frame Yjs threw on (comments.md §3,
   * I2). Then the anchor changes it caused are written through writeComments in this turn (I8), and only then may the
   * log compact, so a snapshot never holds parked structs.
   */
  #afterFrame(connection: Connection, store: DocStore, applied: ReturnType<typeof Y.decodeUpdate>['structs']): void {
    const yStore = this.document.store;
    // y-protocols swallows what Yjs throws mid-apply, so a throw shows only as a struct that is neither integrated
    // nor parked.
    const threw = applied.some((struct) => !(struct instanceof Y.Skip) && struct.id.clock + struct.length > Y.getState(yStore, struct.id.client));
    if (threw || yStore.pendingStructs !== null || yStore.pendingDs !== null) {
      yStore.pendingStructs = null;
      yStore.pendingDs = null;
      this.#refuse(connection, 'unresolved', CLOSE.writeRefused);
    }
    this.#comments?.flush();
    store.compactIfDue(this.document);
  }

  /**
   * A step 1's answer in frames of at most about ANSWER_PIECE_BYTES, whole blocks each: updates, then the step 2, so
   * the provider reads as synced only once all of it has landed. y-partyserver sent it as one frame, and a peer behind
   * a large paste was sent megabytes it read as silence until they arrived (T3.S6b).
   */
  #answer(connection: Connection, vector: Uint8Array): void {
    const update = Y.encodeStateAsUpdate(this.document, vector);
    // In dependency order: the doc has many authors, and a piece in client order could need a later one (B212).
    const pieces = splitAnswer(update, ANSWER_PIECE_BYTES);
    for (const [index, piece] of pieces.entries()) send(connection, encodeSyncFrame(index === pieces.length - 1 ? 1 : 2, piece));
  }

  /** Defense in depth: below editor, y-partyserver never applies a step 2 or update, inert or not. */
  override isReadOnly(connection: Connection): boolean {
    return !roleAtLeast(attachmentOf(connection)?.role, 'editor');
  }

  /** Suggest-mode frames (docs/design/suggestions.md §2): the live role on every frame, one reply each. */
  override onCustomMessage(connection: Connection, message: string): void {
    const attachment = attachmentOf(connection);
    const ingest = this.#ingest;
    if (!attachment || !ingest) return;
    // A window's receipt (T9.57): small, answered by nothing, never counted as a write.
    if (message.length <= SEEN_MAX_CHARS && message.startsWith('{"t":"seen"')) {
      try {
        const receipt = JSON.parse(message) as { n?: unknown; r?: unknown };
        this.#seen(connection, receipt.n, receipt.r);
      } catch {
        // A malformed receipt confirms nothing.
      }
      return;
    }
    // The person left the note: their edits, already in, are announced now. It writes only a touch still due, and only
    // once per socket that typed since, so neither a reader nor a repeated frame hurries the touch.
    if (message === LEFT_FRAME) {
      if (this.#typed.delete(connection.id)) this.#projections?.settle();
      return;
    }
    // A socket its fork has left: what arrives late on it was replayed on the new one. O(1), no reply, not counted.
    if (retired(connection)) return;
    if (this.#coolingDown(attachment.principalId)) {
      connection.close(CLOSE.connectionLimit, SUGGEST_COOLDOWN_REASON);
      return;
    }
    let request: SuggestRequest | null = null;
    if (message.length <= SUGGEST_LIMITS.frameChars) {
      try {
        request = JSON.parse(message) as SuggestRequest;
      } catch {
        request = null;
      }
    }
    if (request !== null && (typeof request !== 'object' || typeof request.t !== 'string' || !request.t.startsWith('suggest-'))) return;
    if (!this.#rate.allow(connection)) {
      connection.close(CLOSE.writeRate, 'write rate');
      return;
    }
    // After a refusal for want of room (`doc-cap`, `ops-cap`), every growth frame the client had in flight, and a
    // rebuilt fork's lease, is refused alike in O(1) with no admission work and not counted, so a fast typist on a
    // full note stays connected. Every refusal that does reach admission counts toward the cooldown, room or not.
    if (request !== null && GROWTH.has(request.t) && this.#roomless(connection)) {
      const record = request.t === 'suggest-merge' ? request.into : request.t === 'suggest-lease' ? null : request.record;
      const limit = noRoomLimit(connection);
      const reply: SuggestReply = { t: 'suggest-refused', record: typeof record === 'string' ? record : null, reason: 'doc-cap', ...(limit ? { limit } : {}) };
      this.sendCustomMessage(connection, JSON.stringify(reply));
      return;
    }
    const who: Suggester = { id: attachment.principalId, name: attachment.name, role: attachment.role, connection: attachment.nonce ?? connection.id };
    const reply: SuggestReply = request ? handleSuggest(ingest, who, request) : { t: 'suggest-refused', record: null, reason: 'malformed' };
    // A late resume on a socket its fork has left retired that socket: no reply, nothing counted.
    if (retired(connection)) return;
    this.sendCustomMessage(connection, JSON.stringify(reply));
    if (reply.t !== 'suggest-refused') {
      noRoom(connection, 0);
      return;
    }
    if (reply.reason === 'doc-cap' || reply.reason === 'ops-cap') noRoom(connection, Date.now() + SUGGEST_LIMITS.refusals.windowMs, reply.limit);
    this.#countRefusal(attachment.principalId);
  }

  /**
   * The connection a fork's resume took its leases from (its nonce) is retired and closed (a superseded socket); only
   * ever one of the resuming principal's own.
   */
  #retireConnection(nonce: string, principal: string): void {
    for (const connection of this.getConnections()) {
      const attachment = attachmentOf(connection);
      if ((attachment?.nonce ?? connection.id) !== nonce || attachment?.principalId !== principal) continue;
      retire(connection);
      connection.close(CLOSE.normal, 'superseded');
    }
  }

  /** Whether one of `holders` (nonces) is an open, unretired socket of `principal`'s admitted after socket `nonce`. */
  #openedAfter(nonce: string, holders: ReadonlySet<string>, principal: string): boolean {
    let mine: number | undefined;
    const theirs: number[] = [];
    for (const connection of this.getConnections()) {
      const attachment = attachmentOf(connection);
      if (!attachment || attachment.principalId !== principal || retired(connection) || !isOpen(connection)) continue;
      const id = attachment.nonce ?? connection.id;
      if (id === nonce) mine = attachment.admittedAt;
      else if (holders.has(id)) theirs.push(attachment.admittedAt ?? 0);
    }
    const since = mine;
    return since !== undefined && theirs.some((at) => at > since);
  }

  /** Whether the connection is still in its no-room window: at most one counted room refusal per window. */
  #roomless(connection: Connection): boolean {
    const until = noRoomUntil(connection);
    if (until > Date.now()) return true;
    if (until) noRoom(connection, 0);
    return false;
  }

  override async onClose(connection: Connection, code?: number): Promise<void> {
    const nonce = attachmentOf(connection)?.nonce;
    // The window's last socket: a clean close ends it, any other may come back with words (T9.57).
    const closing = attachmentOf(connection);
    const window = closing?.window;
    const same = (other: Connection) => attachmentOf(other)?.window === window && attachmentOf(other)?.principalId === closing?.principalId;
    if (closing && window && ![...this.#all()].some((other) => other !== connection && isOpen(other) && same(other))) {
      // A window per socket cannot come back: its close ends it whatever the code.
      this.#keep?.closed(window, closing.principalId, window.startsWith('s-') ? 1000 : (code ?? 1006), Date.now());
      this.#keep?.collectStable(Date.now());
      this.#markSoon();
      // A dropped window is given up at its cutoff, which may come before the alarm now set.
      if (this.#store) this.#schedule(holdsOf(this.#store), connection).catch((error) => console.error('DocDO could not reschedule its alarm', error));
    }
    if (nonce) this.#ingest?.expireConnection(nonce);
    // A person's last socket leaving settles their removals and, when one of their sockets showed the note in a pane
    // (it had presence: a caret), marks the note seen by them as it is (A§14). A socket with no pane (one sending unsent
    // words in the background) sees nothing.
    const leaving = attachmentOf(connection);
    if (leaving && leaving.kind !== 'anonymous' && hasPresence(connection)) this.#viewed.add(leaving.principalId);
    if (leaving && leaving.kind !== 'anonymous'
      && ![...this.#all()].some((other) => other !== connection && isOpen(other) && attachmentOf(other)?.principalId === leaving.principalId)) {
      try {
        this.#removals?.settle(leaving.principalId);
        if (this.#viewed.delete(leaving.principalId)) this.#removals?.log.seen(leaving.principalId, Date.now());
      } catch (error) {
        console.error('DocDO could not settle removals on close', error);
      }
    }
    leavePresence(this.document.awareness, connection, this.getConnections());
    // A closed note, tab or app announces what was typed now (LEFT_FRAME covers a socket that stays open).
    if (this.#typed.delete(connection.id)) this.#projections?.settle();
    this.#dropWaiting(connection);
    this.#rate.forget(connection);
    this.#acks.cancel(connection);
    this.#waitingAnswers.delete(connection);
    // A full budget is the same as none; a spent one stays until it refills, so reconnecting does not refill it.
    const now = Date.now();
    for (const key of [...this.#answerBudgets.keys()]) {
      if (this.#budget(key, now).left >= this.#limits.answerBudget.docs) this.#answerBudgets.delete(key);
    }
    // The last socket gone: only a hold is still due, so no access tick or socket close wakes a closed doc. Sockets are
    // compared by identity: a reconnect reuses its connection id, and its replacement may already be open.
    const store = this.#store;
    if (store && ![...this.#all()].some((other) => other !== connection)) {
      this.#tickAt = null;
      this.#schedule(holdsOf(store), connection).catch((error) => console.error('DocDO could not reschedule its alarm', error));
    }
    // The last socket leaving a changed doc writes an auto version (A§14).
    if (!store || this.#versionUpdates === 0) return;
    for (const other of this.#all()) if (other.id !== connection.id && isOpen(other)) return;
    await this.#autoVersion(store);
  }

  /** Open admitted anonymous sockets drawing on the budget `key`. */
  #anonymousSockets(key: string): number {
    let count = 0;
    for (const connection of this.#all()) {
      const attachment = attachmentOf(connection);
      if (attachment?.kind === 'anonymous' && isOpen(connection) && budgetKey(attachment) === key) count += 1;
    }
    return count;
  }

  /** The persisted spent budgets, created on first use. */
  #budgetSql(): SqlStorage {
    const sql = this.ctx.storage.sql;
    if (!this.#budgetTable) {
      sql.exec('CREATE TABLE IF NOT EXISTS answer_budgets (key TEXT PRIMARY KEY, remaining REAL NOT NULL, at INTEGER NOT NULL)');
      this.#budgetTable = true;
    }
    return sql;
  }

  /** Writes a charged budget through, and drops every persisted one that has refilled. */
  #persistBudget(key: string, budget: { left: number; at: number }): void {
    const { docs, windowMs } = this.#limits.answerBudget;
    const sql = this.#budgetSql();
    sql.exec('DELETE FROM answer_budgets WHERE remaining + (? - at) * ? * 1.0 / ? >= ?', budget.at, docs, windowMs, docs);
    sql.exec('INSERT OR REPLACE INTO answer_budgets (key, remaining, at) VALUES (?, ?, ?)', key, budget.left, budget.at);
  }

  /** A budget now, refilled since it was last read. */
  #budget(key: string, now: number): { left: number; at: number } {
    const { docs, windowMs } = this.#limits.answerBudget;
    const held = this.#answerBudgets.get(key)
      ?? this.#budgetSql().exec<{ left: number; at: number }>('SELECT remaining AS left, at FROM answer_budgets WHERE key = ?', key).toArray()[0];
    const budget = { left: held ? Math.min(docs, held.left + ((now - held.at) * docs) / windowMs) : docs, at: now };
    this.#answerBudgets.set(key, budget);
    return budget;
  }

  /**
   * Whether a step 1 for `target` ('' the note, else a payload id; its doc and stored `bytes`) is answered now, checked
   * before any encode. A signed-in principal has one budget across its sockets; anonymous sockets, which all share the
   * id 'anonymous', have one per share link and client address, kept across reconnects (T3.B25). An answer costs the
   * share of the stored state it sends, from the clocks `vector` lacks, and at least MIN_TARGET_SHARE of its target, so
   * a synced client's resync costs little and a fresh one a whole target. It is answered while the budget is above
   * zero; otherwise it waits as the socket's latest step 1 for `target` and is answered once the budget refills, so an
   * honest reconnect or resync is late, never unanswered (T3.S14).
   */
  #mayAnswer(connection: Connection, attachment: Attachment, target: string, bytes: number, vector: Uint8Array, doc: () => Y.Doc): boolean {
    const budget = this.#budget(budgetKey(attachment), Date.now());
    if (budget.left <= 0) {
      this.#wait(connection, target, vector);
      return false;
    }
    // This answer covers any older step 1 for the same target.
    this.#unwait(connection, target);
    const total = (this.#store?.stateBytes ?? 0) + (this.#payloads?.totalBytes ?? 0);
    const share = total > 0 ? Math.min(1, bytes / total) : 0;
    budget.left -= Math.max(MIN_ANSWER_SHARE, share * Math.max(MIN_TARGET_SHARE, missingShare(doc(), vector)));
    this.#persistBudget(budgetKey(attachment), budget);
    return true;
  }

  /**
   * Keeps `vector` as the socket's waiting step 1 for `target`. A socket's waiting vectors are bounded (A§8 waiting
   * frames): one past the allowance waits as an empty vector, which the refill answers with the whole target.
   */
  #wait(connection: Connection, target: string, vector: Uint8Array): void {
    this.#unwait(connection, target);
    const waiting = this.#waitingAnswers.get(connection) ?? { bytes: 0, frames: new Map<string, Uint8Array>() };
    const allowance = this.#limits.waitingAnswerBytesPerConnection;
    // A copy: the vector is a view into the whole frame.
    const kept = waiting.bytes + vector.byteLength + target.length <= allowance ? vector.slice() : EMPTY_VECTOR;
    const bytes = kept.byteLength + target.length;
    if (waiting.bytes + bytes > allowance) {
      // Only a socket with thousands of payloads waiting gets here; it reconnects and asks again.
      this.#waitingAnswers.delete(connection);
      connection.close(TRY_AGAIN, 'answers full');
      return;
    }
    waiting.bytes += bytes;
    waiting.frames.set(target, kept);
    this.#waitingAnswers.set(connection, waiting);
    this.#scheduleAnswers();
  }

  #unwait(connection: Connection, target: string): void {
    const waiting = this.#waitingAnswers.get(connection);
    const held = waiting?.frames.get(target);
    if (!waiting || !held) return;
    waiting.frames.delete(target);
    waiting.bytes -= held.byteLength + target.length;
    if (waiting.frames.size === 0) this.#waitingAnswers.delete(connection);
  }

  /** Re-handles the waiting step 1s when the first waiting budget is above zero again. */
  #scheduleAnswers(): void {
    if (this.#answerTimer !== undefined) return;
    const { docs, windowMs } = this.#limits.answerBudget;
    const now = Date.now();
    let due = Infinity;
    for (const connection of this.#waitingAnswers.keys()) {
      const attachment = attachmentOf(connection);
      if (attachment) due = Math.min(due, Math.max(0, (-this.#budget(budgetKey(attachment), now).left * windowMs) / docs));
    }
    if (due === Infinity) return;
    this.#answerTimer = setTimeout(() => {
      this.#answerTimer = undefined;
      const batch = [...this.#waitingAnswers].flatMap(([connection, { frames }]) =>
        [...frames].map(([target, vector]) => [connection, target ? encodePayloadFrame(target, PAYLOAD_STEP1, vector) : encodeSyncFrame(0, vector)] as const));
      this.#waitingAnswers.clear();
      void this.#serial(() => this.#replayAnswers(batch)).catch((error) => console.error('DocDO waiting step 1s failed', error));
    }, Math.ceil(due) + 1);
  }

  /**
   * The waiting step 1s through the same validation and gates as a new frame, but not the inbox: they are bounded
   * above, and replaying them through it would close a socket with many waiting. One still over budget waits again.
   */
  async #replayAnswers(batch: (readonly [Connection, Uint8Array])[]): Promise<void> {
    const check = this.#accessCheck();
    if (check) {
      try {
        await this.#validate(check);
      } catch (error) {
        console.error('DocDO could not validate access; refusing waiting step 1s', error);
        for (const [connection] of batch) connection.close(TRY_AGAIN, 'unvalidated');
        return;
      }
    }
    for (const [connection, frame] of batch) {
      if (!isOpen(connection)) continue;
      try {
        this.#handle(connection, frame);
      } catch (error) {
        console.error('DocDO waiting step 1 failed', error);
      }
    }
  }

  /**
   * Records the doc's folder and owner and writes its starting content: the seed, or an imported body. Idempotent:
   * a repeated create changes nothing. Throws DocCapError for a body past the state cap or the converter's work budget,
   * or frontmatter past its expansion budget. Returns the created revision's export, kept as a push base: the base the
   * CLI adopts a file against (A§17).
   */
  async create(input: CreateDocInput): Promise<string> {
    const store = await this.#ready();
    this.#seed(store);
    if (store.meta('created') !== null) return this.pullMarkdown();
    // Written already, by a create whose answer was lost: only what is left is done, and the content is never written
    // again over what was typed since.
    if (store.meta('create-written') !== null) return this.#finishCreate(store, input, this.#createAnswer(store) ?? exportDocMarkdown(this.document, this.name));
    // The request is recorded before any content is written, so a create sent again knows the note is its own.
    if (input.opId) {
      store.setMeta('create-op', input.opId);
      store.setMeta('create-fp', input.opFingerprint ?? '');
    }
    const title = input.title?.trim();
    // The body is admitted with the title's bytes, so a body and title past the cap together write neither.
    const titleUpdate = title ? titleDiff(this.document, title) : null;
    const titleBytes = titleUpdate?.byteLength ?? 0;
    if (input.markdown) {
      const parts = splitFrontmatter(input.markdown);
      // Frontmatter whose aliases name far more than its text holds is refused whole, as a body past the cap is.
      if (parts.error === FRONTMATTER_EXPANSION_ERROR) throw new DocCapError();
      const hasFrontmatter = parts.hasFrontmatter && !parts.error;
      const frontmatter = hasFrontmatter ? input.markdown.slice(0, input.markdown.length - parts.body.length) : undefined;
      const sidecar = input.comments ? Object.fromEntries(coerceSidecar(input.comments)) : undefined;
      let marks: ReturnType<typeof importBody>;
      try {
        marks = importBody(
          this.document, hasFrontmatter ? parts.body : input.markdown, (diff, payloads) => this.#admitServerWrite(store, diff, payloads, titleBytes), frontmatter,
          sidecar, this.#limits.structCap - this.#size().structs,
        );
        if (input.intro) seedSheetIntro(this.document, (diff, payloads) => this.#admitServerWrite(store, diff, payloads, titleBytes));
      } catch (error) {
        // Nothing was written: the note's storage is empty again.
        if (input.opId) {
          store.setMeta('create-op', '');
          store.setMeta('create-fp', '');
        }
        // Markdown of more lines or cells than the converter's work budget or the structure guard holds is refused whole
        // too, as structure; frontmatter past its expansion budget, as bytes.
        if (error instanceof Error && (error.message === IMPORT_BUDGET_SPENT || error.message === IMPORT_STRUCTS_PAST)) throw new DocCapError('structure');
        if (error instanceof Error && error.message === FRONTMATTER_EXPANSION_ERROR) throw new DocCapError();
        throw error;
      }
      // Right after the tree diff, in the same turn (comments.md §13).
      // The import's diff may be past a log row and not yet counted in stateBytes, so the room is measured.
      // Records also stop at the structure guard, leaving the title's structs: a root is two structs, a reply one.
      if (sidecar) {
        const room = this.#commentRoom(Y.encodeStateAsUpdate(this.document).byteLength);
        const titleStructs = titleUpdate ? growthOf(this.document, titleUpdate).structs : 0;
        const structRoom = this.#limits.structCap - this.#size().structs - titleStructs;
        const records = Math.min(this.#limits.maxComments, Math.max(0, Math.floor(structRoom / COMMENT_STRUCTS)));
        this.#comments?.importSidecar(sidecar, marks, input.author ?? input.ownerId, records, room);
      }
    }
    // POST /api/docs wrote a provisional row; the title and its filename arrive through the projection.
    if (title) this.#writeTitle(store, title);
    // Taken before the first await, so no later write can reach it; kept on its own, in pieces, as the create's answer.
    const markdown = exportDocMarkdown(this.document, this.name);
    const pieces = Math.max(1, Math.ceil(markdown.length / CREATE_ANSWER_PIECE));
    for (let i = 0; i < pieces; i++) store.setMeta(`create-answer:${i}`, markdown.slice(i * CREATE_ANSWER_PIECE, (i + 1) * CREATE_ANSWER_PIECE));
    store.setMeta('create-answer', String(pieces));
    // Written, not yet finished: a create sent again only finishes it.
    store.setMeta('create-written', '1');
    this.#exported = markdown;
    this.#comments?.flush();
    return this.#finishCreate(store, input, markdown);
  }

  /** The rest of a create once its content is written: its folder, owner and projection, then `created`. */
  async #finishCreate(store: DocStore, input: CreateDocInput, markdown: string): Promise<string> {
    const title = input.title?.trim();
    store.setMeta('folder', input.folderId);
    store.setMeta('owner', input.ownerId);
    if (!title) this.#projections?.initializeEmpty();
    await this.#projections?.flush();
    const hash = await sha256Hex(markdown);
    store.setMeta('created', '1');
    this.#bases?.put(hash, markdown);
    return markdown;
  }

  /**
   * How far a create got, for POST /api/docs: `empty` (nothing written, so its row may go), `partial` (written, not
   * finished: a create sent again finishes it) or `created`; with the op id the create was made under.
   */
  async createState(): Promise<{ state: 'empty' | 'partial' | 'created'; opId: string | null; opFingerprint: string | null }> {
    const store = await this.#ready();
    const state = store.meta('created') !== null ? 'created' : store.meta('create-written') !== null ? 'partial' : 'empty';
    return { state, opId: store.meta('create-op') || null, opFingerprint: store.meta('create-fp') };
  }

  /** A create's first answer, kept on its own; null for a note made before it was kept. */
  #createAnswer(store: DocStore): string | null {
    const pieces = Number(store.meta('create-answer') ?? 0);
    if (!pieces) return null;
    const parts: string[] = [];
    for (let i = 0; i < pieces; i++) {
      const part = store.meta(`create-answer:${i}`);
      if (part === null) return null;
      parts.push(part);
    }
    return parts.join('');
  }

  /**
   * The created revision's export for a create sent again under `opId`, the answer it was first given; null when the
   * note was made under another op id or none, or not yet; `content` null once that export has left the base cache.
   */
  async createdUnder(opId: string, opFingerprint: string): Promise<{ content: string | null } | null> {
    const store = await this.#ready();
    if (store.meta('created') === null || store.meta('create-op') !== opId || store.meta('create-fp') !== opFingerprint) return null;
    return { content: this.#createAnswer(store) };
  }

  /**
   * A rename from outside the doc's sockets (REST, CLI): a minimal write to Y.Text('title') that every open client
   * merges, projected before it returns. In one serialized turn it settles a doc it last knew in Trash, then
   * re-validates the open sockets and re-resolves the caller's write authority (A§8), and writes with nothing awaited
   * after that check. Throws RenameRefusedError for a doc in Trash or held closed, or a caller who can no longer edit,
   * and DocCapError for a title past the state cap, changing nothing.
   */
  async renameTitle(text: string, caller: SocketIdentity): Promise<void> {
    const store = await this.#ready();
    const check = this.#accessCheck();
    await this.#serial(async () => {
      // Liveness settles first, so the caller's authority is the last thing read before the write.
      const liveness = this.#liveness();
      if (store.meta('deleted') === '1' && holdsOf(store).size === 0 && liveness) await this.#queue(() => this.#settle([]));
      if (check) {
        // Every open socket hears the rename, so each must still have access (A§8 pull validation).
        await this.#validate(check);
        await this.#authorize(check, caller);
      }
      if (store.meta('deleted') === '1' || holdsOf(store).size > 0) throw new RenameRefusedError('deleted');
      this.#writeTitle(store, text);
      this.#comments?.flush();
    });
    this.#projections?.touch();
    await this.#projections?.flush();
  }

  /** The caller as a fresh admission would resolve it, under the validation deadline; throws unless it may edit. */
  async #authorize(check: AccessCheck, caller: SocketIdentity): Promise<void> {
    const attachment: Attachment = { ...caller, name: '', role: 'editor' };
    const { verdicts: [verdict] } = await withDeadline(this.#limits.accessDeadlineMs, (race) => this.#verdicts(check, [{ attachment }], race));
    if (verdict === CLOSE.deleted) throw new RenameRefusedError('deleted');
    if (typeof verdict === 'number') throw new RenameRefusedError('revoked');
  }

  /** A server write of the title, admitted against the state cap first (A§5.1 Limits). */
  #writeTitle(store: DocStore, text: string): void {
    const diff = titleDiff(this.document, text);
    if (!diff) return;
    this.#admitServerWrite(store, diff, []);
    Y.applyUpdate(this.document, diff, SERVER_TITLE);
  }

  /**
   * A comment or reply from REST (comments.md §4): `author` is the server principal the Worker resolved, and the
   * Worker has checked commenter access and the per-principal rate. Records persist in this turn.
   */
  createComment(input: CommentCreate & { actor?: CommentActor }): Promise<CommentResult> {
    const { actor, ...create } = input;
    return this.#commentWrite(actor, (store, comments) => {
      const limit = this.#commentLimit(COMMENT_STRUCTS);
      if (limit) return limit;
      // The record and anchor bytes, quote included, count against the comments' share of the cap (A§5.1 Limits).
      const result = comments.create(create, this.#limits.maxComments, this.#commentRoom(store.stateBytes));
      comments.flush();
      return result;
    });
  }

  /** Resolves or reopens a thread for a commenter or above (comments.md §12). */
  resolveComment(input: { id: string; resolved: boolean; by: CommentSource; actor?: CommentActor }): Promise<CommentResult> {
    return this.#commentWrite(input.actor, (_store, comments) => this.#commentLimit(1, true) ?? comments.resolve(input.id, input.resolved, input.by));
  }

  /**
   * Edits a comment's text, or with `area` the part of the picture it covers (comments.md §12, §15); `author` is the
   * Worker's principal and must be the comment's author.
   */
  editComment(input: { id: string; author: string; text?: string; area?: unknown; actor?: CommentActor }): Promise<CommentResult> {
    return this.#commentWrite(input.actor, (store, comments) =>
      this.#commentLimit(1) ?? (input.area !== undefined
        ? comments.reshape(input.id, input.author, input.area, this.#commentRoom(store.stateBytes))
        : comments.edit(input.id, input.author, input.text ?? '', this.#commentRoom(store.stateBytes))));
  }

  /**
   * Deletes a comment or a whole thread as its author; a root delete promotes the oldest reply (comments.md §12). Always
   * admitted, as a deletion is: it removes records, and rewrites at most its thread's replies, bounded by the record cap.
   */
  deleteComment(input: { id: string; author: string; scope: CommentDeleteScope; actor?: CommentActor }): Promise<CommentResult> {
    return this.#commentWrite(input.actor, (_store, comments) => comments.remove(input.id, input.author, input.scope));
  }

  /** Adds or removes the principal's reaction on a comment (comments.md §12); a removal has the structure headroom. */
  reactComment(input: { id: string; principal: string; emoji: string; on: boolean; actor?: CommentActor }): Promise<CommentResult> {
    return this.#commentWrite(input.actor, (store, comments) =>
      this.#commentLimit(1, !input.on) ?? comments.react(input.id, input.principal, input.emoji, input.on, this.#commentRoom(store.stateBytes)));
  }

  /**
   * The note's limits for a suggestion record's write (A§5.1 Limits), as the shared #limitMet holds a frame to them: its
   * structs count toward the structure guard, and the text the record would bring in once accepted toward the text
   * limit. The state bound is the ingest's share and reserve.
   */
  #recordLimit(growth: RecordGrowth): DocLimit | null {
    const before = this.#size();
    return this.#limitMet(before, { chars: before.chars + growth.chars, structs: before.structs + growth.structs }, growth.headroom);
  }

  /**
   * The note's limits for an accept landing `update` on the body and each payload update (A§5.1 Limits), read from the
   * updates before anything is written: the body's growth with the payloads it names anew, each named payload's
   * growth, a new payload whole, and the record's closing meta. G8 holds the state bytes.
   */
  #acceptLimit(update: Uint8Array, payloads: readonly [string, Uint8Array][]): DocLimit | null {
    const before = this.#size();
    const after = this.#sizeAfter(before, update);
    // The record's closing meta.
    after.size.structs += 1;
    let headroom = after.headroom;
    for (const [id, payloadUpdate] of payloads) {
      headroom = false;
      if (this.#payloads?.has(id)) {
        const growth = growthOf(this.#payloads.doc(id), payloadUpdate, 'all');
        after.size.chars += growth.chars;
        after.size.structs += growth.structs;
        continue;
      }
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, payloadUpdate);
        const size = payloadSize(doc);
        after.size.chars += size.chars;
        after.size.structs += size.structs;
      } finally {
        doc.destroy();
      }
    }
    return this.#limitMet(before, after.size, headroom);
  }

  /**
   * The note's limits for a comment write adding up to `structs` structs (A§5.1 Limits), as the shared #limitMet holds a
   * frame to them: it adds no body text, and its structs count toward the structure guard; a resolve or a removed
   * reaction, which adds no record, has the headroom formats and properties have. The state bound is #commentRoom.
   */
  #commentLimit(structs: number, headroom = false): Extract<CommentResult, { ok: false }> | null {
    const before = this.#size();
    const limit = this.#limitMet(before, { chars: before.chars, structs: before.structs + structs }, headroom);
    return limit ? { ok: false, status: 413, error: 'doc-cap', limit } : null;
  }

  /**
   * Every comment write (A§8 pull validation, T2.5): in one serialized write the actor is re-resolved through the same
   * check whether or not it has a socket (a live session or key, at least commenter, a live doc), then the open sockets
   * are validated in one read that checks the actor again as a socket admitted at its epoch, and the write runs right
   * after with no await between. A reader or actor revoked while the actor was read is refused with no kick needed.
   * A check that cannot answer refuses. With no access check installed (the Node harness), writes apply as frames do.
   */
  async #commentWrite(actor: CommentActor | undefined, write: (store: DocStore, comments: DocComments) => CommentResult): Promise<CommentResult> {
    const store = await this.#ready();
    const comments = this.#comments;
    if (!comments) throw new Error('DocDO started without comments');
    try {
      await this.#healMissedSettle(store);
    } catch (error) {
      console.error('DocDO comment write could not confirm the doc is live', error);
      return UNCONFIRMED;
    }
    const check = this.#accessCheck();
    return this.#serial(async () => {
      if (check) {
        let refused: CommentResult | null;
        try {
          const resolvedAt = Date.now();
          const authorized = await this.#authorizeActor(check, store, actor, resolvedAt);
          refused = typeof authorized === 'string' ? null : authorized;
          if (!refused) {
            const verdict = await this.#validate(check, undefined, { ...actor, role: 'commenter', epoch: authorized } as Attachment);
            if (verdict === CLOSE.sessionEnded) refused = { ok: false, status: 401, error: 'unauthenticated' };
            else if (verdict === CLOSE.deleted) refused = { ok: false, status: 404, error: 'trashed' };
            else if (typeof verdict === 'number') refused = FORBIDDEN;
            // A kick that landed while the sockets were read outdates the actor's answer too: an ended session is
            // unauthenticated, as the D1 read says once the session row is gone; anything else is forbidden.
            else {
              const kicked = revocationCode({ ...actor, resolvedAt } as Attachment, store.revoked);
              if (kicked === CLOSE.sessionEnded) refused = { ok: false, status: 401, error: 'unauthenticated' };
              else if (kicked !== null) refused = FORBIDDEN;
            }
          }
        } catch (error) {
          console.error('DocDO could not re-authorize a comment write; refusing it', error);
          return UNCONFIRMED;
        }
        if (refused) return refused;
      }
      // A trash holds the doc closed to every write (A§8), and a settled one leaves it deleted.
      if (holdsOf(store).size > 0 || store.meta('deleted') === '1') return { ok: false, status: 404, error: 'trashed' };
      const result = write(store, comments);
      if (result.ok) this.#projections?.commented();
      return result;
    });
  }

  /**
   * The actor's verdict now: the access epoch it was resolved at while it may comment, else the refusal. Throws when D1
   * cannot answer.
   */
  async #authorizeActor(check: AccessCheck, store: DocStore, actor: CommentActor | undefined, resolvedAt: number): Promise<CommentResult | string> {
    const resolved = await this.#resolveActor(check, store, actor, resolvedAt);
    if ('ok' in resolved) return resolved;
    return roleAtLeast(resolved.role, 'commenter') && resolved.epoch !== null ? resolved.epoch : FORBIDDEN;
  }

  /**
   * The actor's live role now and the access epoch it was resolved at (null for a link holder, who has no credential to
   * stamp), or the refusal (no live credential, no access, a revocation). `anonymous`: a share-link holder with no
   * session may act, resolved through its link (a preview). Throws when D1 cannot answer.
   */
  async #resolveActor(check: AccessCheck, store: DocStore, actor: CommentActor | undefined, resolvedAt: number, anonymous = false): Promise<CommentResult | { role: Role; epoch: string | null }> {
    const unauthenticated: CommentResult = { ok: false, status: 401, error: 'unauthenticated' };
    const linkOnly = anonymous && actor?.kind === 'anonymous' && !!actor.shareToken;
    if (!actor || (!linkOnly && actor.kind !== 'user' && actor.kind !== 'agent')) return unauthenticated;
    const session = actor.kind === 'user' ? actor.sessionId : null;
    if (actor.kind === 'user' && !session) return unauthenticated;
    const { stamp, access } = await withDeadline(this.#limits.accessDeadlineMs, async (race) => {
      const read = linkOnly ? null : await race(check.stamp(this.name, session ? [session] : [], actor.kind === 'agent' ? [actor.principalId] : []));
      return { stamp: read, access: await race(check.resolve(this.name, actor)) };
    });
    if (stamp && (session ? !stamp.sessions.has(session) : !stamp.agents.has(actor.principalId))) return unauthenticated;
    if (access === 'deleted') return { ok: false, status: 404, error: 'trashed' };
    if (access === null) return { ok: false, status: 404, error: 'not-found' };
    // A kick persisted while D1 answered outdates what it said. Sign-out tells this doc the session ended before the
    // session row goes (apps/web/src/auth/route.ts), so until then D1 still lists it: that caller is unauthenticated.
    const kicked = revocationCode({ ...actor, resolvedAt } as Attachment, store.revoked);
    if (kicked === CLOSE.sessionEnded) return unauthenticated;
    if (kicked !== null) return FORBIDDEN;
    return { role: access.role as Role, epoch: stamp?.key ?? null };
  }

  /**
   * A trash is starting (A§5.1, A§8): the doc is held closed before D1 records it, so no write lands on a trashed note
   * whatever fails next. The hold is persisted before anyone hears of it, so a woken DO and a reconnect also meet 4410;
   * every open socket is told, then closed 4410. Only a settle naming the hold, or the alarm once it has waited
   * HOLD_MS, lets it go, and only from a D1 read. Idempotent.
   */
  async trash(hold: string): Promise<void> {
    const store = await this.#ready();
    const holds = holdsOf(store);
    const fresh = !holds.has(hold);
    if (fresh) {
      holds.set(hold, Date.now() + HOLD_MS);
      store.setMeta('holds', JSON.stringify(Object.fromEntries(holds)));
    }
    this.#closeAll();
    if (fresh) await this.#schedule(holds);
  }

  /**
   * Applies D1 (A§8): the doc is closed while D1 has it in Trash, and open again once D1 has it live and no other
   * trash holds it. `hold` releases that trash's hold; a release that opens the doc publishes its recovery before it
   * returns, retried by the alarm if that fails. Throws, changing nothing, when D1 cannot answer; the alarm then
   * settles the hold and publishes the recovery itself.
   */
  async settle(hold?: string): Promise<Settled> {
    const store = await this.#ready();
    let settled: Settled;
    try {
      settled = await this.#queue(() => this.#settle(hold === undefined ? [] : [hold]));
    } catch (error) {
      if (hold !== undefined) {
        this.#markRecover(store, Date.now());
        await this.#schedule(holdsOf(store));
      }
      throw error;
    }
    if (settled.open && (hold !== undefined || store.meta('recover'))) {
      this.#markRecover(store, Date.now());
      await this.#recover(store, Date.now());
      await this.#schedule(holdsOf(store));
    }
    return settled;
  }

  /** A hold whose route never settled it (A§5.1): settled from D1 once it has waited, retried while D1 cannot answer. */
  override async onAlarm(): Promise<void> {
    const store = await this.#ready();
    const now = Date.now();
    // The access tick (A§8): a socket that sends nothing still closes once its access is gone. Any alarm runs it, since
    // a woken DO does not know whether this one was a tick.
    const check = this.#accessCheck();
    if (this.#tickAt !== null && this.#tickAt <= now) this.#tickAt = null;
    if (check && this.#connected()) {
      try {
        await this.#serial(() => this.#validate(check));
      } catch (error) {
        console.error('DocDO access tick could not validate; retrying', error);
        this.#tickAt = now + ACCESS_TICK_MS;
      }
    }
    // A socket at DOC_SOCKET_MAX_MS reconnects, so the sign-out registry never outlives a socket it should name.
    for (const connection of this.#all()) {
      const attachment = attachmentOf(connection);
      if (attachment && aged(attachment, now)) connection.close(TRY_AGAIN, 'aged');
    }
    if (this.#idleAt !== null && this.#idleAt <= now) {
      this.#idleAt = null;
      try {
        await this.#serial(() => this.#checkIdle(now));
      } catch (error) {
        console.error('DocDO idle check failed', error);
      }
    }
    if (this.#feedRetryAt !== null && this.#feedRetryAt <= now) {
      this.#feedRetryAt = null;
      await this.#feedSearch();
    }
    const expired = [...holdsOf(store)].filter(([, until]) => until <= now).map(([hold]) => hold);
    if (expired.length > 0) {
      // No route let these holds go, so nobody it closed has heard the doc may be live again.
      this.#markRecover(store, now);
      try {
        await this.#queue(() => this.#settle(expired));
      } catch (error) {
        console.error('DocDO hold settle failed; retrying', error);
        await this.ctx.storage.setAlarm(now + HOLD_MS);
        return;
      }
    }
    await this.#recover(store, now);
    // Windows gone past the cutoff are given up, and what only they could still type into goes (T9.57).
    this.#keep?.collectStable(now);
    this.#sendMarks();
    await this.#schedule(holdsOf(store));
  }

  /**
   * A recovery (A§8): once the holds have ended with the doc live, everyone who can discover it and every signed-in
   * socket they closed hears it changed, so a pane left terminal reopens. Retried until it lands. Only what it
   * published is acknowledged: a holder or a recovery recorded while it was publishing stays for the next one.
   */
  async #recover(store: DocStore, now: number): Promise<void> {
    const due = store.meta('recover');
    if (!due || Number(due) > now || holdsOf(store).size > 0) return;
    const fanout = (this.constructor as typeof DocDO).fanout(this.env);
    if (store.meta('deleted') === '1' || !fanout) {
      this.#clearRecovery(store);
      return;
    }
    const generation = store.meta('delivery');
    try {
      await publishReopened(fanout, new Map([[this.name, this.#holders(store)]]));
    } catch (error) {
      console.error('DocDO recovery event failed; retrying', error);
      store.setMeta('recover', String(now + RECOVER_RETRY_MS));
      return;
    }
    if (store.meta('delivery') === generation) this.#clearRecovery(store);
  }

  /** The signed-in sockets the holds closed. */
  #holders(store: DocStore): Holder[] {
    const raw = store.meta('held-out');
    return raw ? (JSON.parse(raw) as Holder[]) : [];
  }

  /** A recovery is due at `at`; a recovery publishing now no longer acknowledges it. */
  #markRecover(store: DocStore, at: number): void {
    store.setMeta('recover', String(at));
    this.#bumpDelivery(store);
  }

  #bumpDelivery(store: DocStore): void {
    store.setMeta('delivery', String(Number(store.meta('delivery') ?? 0) + 1));
  }

  /** Nobody is left to tell: the holders and the pending recovery go. */
  #clearRecovery(store: DocStore): void {
    store.setMeta('held-out', '');
    store.setMeta('recover', '');
  }

  /**
   * The one kick path's landing (A§8): persists the revocations before closing anything, so a woken DO and a socket
   * already on its way in meet them too, then closes every socket they name: 4403 for a principal or a share token
   * (the client asks REST and rebinds read-only or ends `revoked`), 4402 for an ended session. Idempotent.
   */
  async recheck(input: RecheckInput): Promise<{ closed: number }> {
    const store = await this.#ready();
    const at = input.at ?? Date.now();
    for (const id of input.principalIds ?? []) store.revoke('principal', id, at);
    for (const id of input.tokens ?? []) store.revoke('token', id, at);
    for (const id of input.sessions ?? []) store.revoke('session', id, at);
    if (input.everyone) store.revoke('principal', EVERYONE, at);
    let closed = 0;
    for (const connection of this.#all()) {
      const attachment = attachmentOf(connection);
      const code = attachment ? revocationCode(attachment, store.revoked) : null;
      if (code === null) continue;
      connection.close(code, code === CLOSE.sessionEnded ? 'session ended' : 'revoked');
      closed += 1;
    }
    return { closed };
  }

  /** Internal RPC: preserves Yjs item identity, including relative anchors, without a markdown round trip. */
  /** Payloads go too, but only the ones an element names: a withheld payload never reaches a copy. */
  async snapshotForDuplicate(): Promise<{ title: string; state: Uint8Array; payloads: [string, Uint8Array][] }> {
    await this.#ready();
    return {
      title: this.document.getText('title').toString(),
      state: Y.encodeStateAsUpdate(this.document),
      payloads: this.#payloads?.servedStates() ?? [],
    };
  }

  async createFromSnapshot(input: Omit<CreateDocInput, 'markdown'>, state: Uint8Array, payloads: [string, Uint8Array][] = []): Promise<void> {
    const store = await this.#ready();
    if (store.meta('created') !== null) return;
    const bytes = payloads.reduce((sum, [, payload]) => sum + payload.byteLength, state.byteLength);
    // The copy is held to the limits as any write is: a source over one (a note from before them) is not copied.
    const before = this.#size();
    const limit = this.#serverWriteLimit(before, this.#sizeAfter(before, state).size, payloads);
    if (limit) throw new DocCapError(limit);
    if (bytes > this.#limits.stateCapBytes) throw new DocCapError();
    for (const [id, payload] of payloads) this.#payloads?.write(id, payload, SERVER_IMPORT);
    this.document.transact(() => {
      // Drop only this new doc's seed, then apply the independent source snapshot.
      const root = this.document.get('root', Y.XmlText);
      root.delete(0, root.length);
      Y.applyUpdate(this.document, state, SERVER_IMPORT);
      const title = this.document.getText('title');
      title.delete(0, title.length);
      title.insert(0, input.title ?? '');
    }, SERVER_IMPORT);
    this.#comments?.dropCopied();
    this.#comments?.flush();
    // A copy has no pending suggestions: the source's records were written under the source's reserved client (I2).
    this.#suggestions?.write(() => this.document.getMap(SUGGESTIONS).clear());
    store.setMeta('folder', input.folderId);
    store.setMeta('owner', input.ownerId);
    store.setMeta('create-written', '1');
    await this.#projections?.flush();
    store.setMeta('created', '1');
  }

  /**
   * The hunks a reviewer is shown and the hash and digest an accept must name (docs/design/suggestions.md §4.4), for
   * any reader. An idle record with nothing to show is rejected by the system; an outdated or broken one is badged.
   */
  previewSuggestion(input: { id: string; reviewer: Reviewer; actor?: CommentActor }): Promise<SuggestionPreview | ReviewRefusal> {
    return this.#review(input, 'viewer', () => reviewPreview(this.document, input.id));
  }

  /**
   * Accept (§4.1–4.3): editor and above, in one synchronous turn after the actor is re-authorized. The record lands
   * exactly as previewed or nothing does; its leases are spent in the same turn.
   */
  acceptSuggestion(input: { id: string; reviewer: Reviewer; actor?: CommentActor; previewHash: string; digest: string; retried?: boolean }): Promise<ReviewResult | ReviewRefusal> {
    return this.#review(input, 'editor', (reviewer) => {
      const result = acceptRecord(this.document, input.id, { previewHash: input.previewHash, digest: input.digest }, reviewer, {
        stateCap: this.#limits.stateCapBytes,
        limit: (update, payloads) => this.#acceptLimit(update, payloads),
      });
      if (result.ok) {
        this.#comments?.flush();
        this.#projections?.touch();
      }
      return input.retried ? retriedReview(this.document, input.id, result, 'accepted', reviewer) : result;
    });
  }

  /** Reject (§4.5): editor and above; only the record changes. `retried`: the Worker's second call (retriedReview). */
  rejectSuggestion(input: { id: string; reviewer: Reviewer; actor?: CommentActor; retried?: boolean }): Promise<ReviewResult | ReviewRefusal> {
    return this.#review(input, 'editor', (reviewer) => {
      const result = rejectRecord(this.document, input.id, reviewer);
      return input.retried ? retriedReview(this.document, input.id, result, 'rejected', reviewer) : result;
    });
  }

  /** Withdraw (§4.5): the author, at any role from suggester up; only the record changes. */
  withdrawSuggestion(input: { id: string; reviewer: Reviewer; actor?: CommentActor; retried?: boolean }): Promise<ReviewResult | ReviewRefusal> {
    return this.#review(input, 'suggester', (reviewer) => {
      const result = withdrawRecord(this.document, input.id, reviewer);
      return input.retried ? retriedReview(this.document, input.id, result, 'withdrawn', reviewer) : result;
    });
  }

  /**
   * One review action in the doc's serialized write (A§8 pull validation): the actor is re-resolved and its live role,
   * not the Worker's, is the reviewer's; the action runs right after with no await between. A trashed doc refuses.
   */
  async #review<T>(input: { reviewer: Reviewer; actor?: CommentActor }, floor: Role, run: (reviewer: Reviewer) => T): Promise<T | ReviewRefusal> {
    const store = await this.#ready();
    try {
      await this.#healMissedSettle(store);
    } catch (error) {
      console.error('DocDO suggestion review could not confirm the doc is live', error);
      return { ok: false, status: 503, reason: 'unconfirmed' };
    }
    const check = this.#accessCheck();
    return this.#serial(async (): Promise<T | ReviewRefusal> => {
      let reviewer = input.reviewer;
      if (check) {
        let resolved: CommentResult | { role: Role };
        try {
          await this.#validate(check);
          // A link holder with no session may only read: a preview, whose floor is viewer.
          resolved = await this.#resolveActor(check, store, input.actor, Date.now(), floor === 'viewer');
        } catch (error) {
          console.error('DocDO could not re-authorize a suggestion review; refusing it', error);
          return { ok: false, status: 503, reason: 'unconfirmed' };
        }
        if ('ok' in resolved) return { ok: false, status: resolved.ok ? 500 : resolved.status, reason: resolved.ok ? 'unconfirmed' : resolved.error };
        reviewer = { id: input.reviewer.id, role: resolved.role };
      }
      if (holdsOf(store).size > 0 || store.meta('deleted') === '1') return { ok: false, status: 404, reason: 'trashed' };
      if (!roleAtLeast(reviewer.role, floor)) return { ok: false, status: 403, reason: 'role' };
      return run(reviewer);
    });
  }

  /**
   * Each open record idle since its last check gets its preview, which rejects an empty one, at most IDLE_BATCH per
   * alarm: past that the check re-arms at once, so frames run between batches. The rest come due later. A record is
   * previewed only once storage has confirmed it checked at its `updatedAt`, so a reset in the preview never runs it
   * again until the record changes. Each record's meta is read after the awaits before it.
   */
  async #checkIdle(now: number): Promise<void> {
    let next: number | null = null;
    let previews = 0;
    const open = new Set<string>();
    for (const id of recordIds(this.document)) {
      const meta = readMeta(this.document, id);
      if (!meta || meta.status !== 'open') continue;
      open.add(id);
      if (this.#idleChecked.get(id) === meta.updatedAt) continue;
      const due = meta.updatedAt + EMPTY_IDLE_MS;
      if (due > now) {
        next = Math.min(next ?? due, due);
        continue;
      }
      if (previews === IDLE_BATCH) {
        next = now;
        continue;
      }
      previews += 1;
      this.#idleChecked.set(id, meta.updatedAt);
      this.#store?.setMeta('idle-checked', JSON.stringify(Object.fromEntries(this.#idleChecked)));
      await this.ctx.storage.sync();
      const current = readMeta(this.document, id);
      if (current?.status !== 'open' || current.updatedAt !== meta.updatedAt) continue;
      await this.#resetPoint('idle-preview');
      reviewPreview(this.document, id, { now });
    }
    // Only open records keep an entry; a preview may have just closed one.
    let pruned = false;
    for (const id of this.#idleChecked.keys()) {
      if (open.has(id) && readMeta(this.document, id)?.status === 'open') continue;
      this.#idleChecked.delete(id);
      pruned = true;
    }
    if (previews > 0 || pruned) this.#store?.setMeta('idle-checked', JSON.stringify(Object.fromEntries(this.#idleChecked)));
    if (next !== null) this.#idleAt = Math.min(this.#idleAt ?? next, next);
  }

  /** One bell notice per author and note per window, kept across wakes; the D1 row coalesces too (notifySuggestion). */
  #noticeSuggestion(record: string, author: string): void {
    const notify = (this.constructor as typeof DocDO).suggestionNotices(this.env);
    if (!notify) return;
    const key = `suggest-noticed:${author}`;
    const last = Number(this.#store?.meta(key));
    const now = Date.now();
    if (Number.isFinite(last) && last > 0 && now - last < NOTICE_COALESCE_MS) return;
    this.#store?.setMeta(key, String(now));
    const sent = notify({ docId: this.name, author, record }).catch((error: unknown) => console.error('suggestion notice failed', error));
    try {
      this.ctx.waitUntil(sent);
    } catch {
      // No request to extend (the Node harness): the notice still runs.
    }
  }

  /** The doc as a `.md` file, memoized until the next update. */
  async exportMarkdown(): Promise<string> {
    await this.#ready();
    this.#exported ??= this.#export();
    return this.#exported;
  }

  /** The doc as a `.md` file for a pull (A§17): the export, remembered as a push base under its hash. */
  async pullMarkdown(): Promise<string> {
    const markdown = await this.exportMarkdown();
    this.#bases?.put(await sha256Hex(markdown), markdown);
    return markdown;
  }

  /**
   * A CLI push (A§17), for an editor or above, in the serialized write after the actor is re-authorized (A§8): the
   * base is the cached one its hash names, or `baseText` when it hashes to it; the file is merged three ways and
   * landed through the identity-preserving reconcile as one server write, the state cap checked on the simulated
   * result. A degenerate push is refused unless forced. An auto version follows a push that changed the doc (A§14).
   * With `suggest` (a suggester or above), the same merge is written as a fork under a fresh lease and recorded as an
   * open suggestion through the suggestion ingest, so it meets every gate a live suggestion meets; the doc is unchanged
   * (docs/design/suggestions.md §5). `presence` (an agent) shows it in the face pile for about 15 s (A§10.7).
   */
  async push(input: {
    newText: string; baseHash: string; baseText?: string; force?: boolean; suggest?: boolean; authorName?: string;
    presence?: { id: string; name: string }; reviewer: Reviewer; actor?: CommentActor;
    /** The client's id for this push: sent again under it, a push that landed is answered as it was, never landed twice. */
    opId?: string;
    /**
     * Moss's files (comments.md §13): `newText` keeps its `%%m:` markers, `comments` is the file's comments.json and
     * `baseComments` the one last agreed, merged into the doc's comments in this write. `keepsSource`: the file's
     * `source` stands (a person's own sync); otherwise every comment is the pusher's as an agent. `deferNew`: clean
     * text, so new threads wait for the push that carries their markers.
     */
    comments?: Record<string, unknown>;
    baseComments?: Record<string, unknown>;
    keepsSource?: boolean;
    deferNew?: boolean;
  }): Promise<PushVerdict> {
    const withComments = input.comments !== undefined;
    if (withComments && input.suggest) return { ok: false, status: 400, reason: 'bad-request', message: 'a suggestion carries no comments' };
    const read = withComments ? readFileComments(input.comments) : null;
    const file = read?.file ?? null;
    const held = read ? [...read.held].map(([id, reason]) => ({ id, reason })) : [];
    // Only the markers of comments the file names are moss's; any other marker-shaped text is the note's.
    const split = read ? splitMarkers(input.newText, (id) => read.file.has(id) || read.held.has(id)) : null;
    if (split && split.ranges.length > MARKER_RANGES_PER_COMMENT * this.#limits.maxComments) {
      return { ok: false, status: 413, reason: 'too-many-markers', message: 'the file carries more comment markers than the note can hold comments' };
    }
    const newText = split ? split.clean : input.newText;
    const agreed = withComments ? new Map(coerceSidecar(input.baseComments ?? {})) : null;
    /**
     * The note's files, with each held entry as the file has it and its markers carried from the pushed text onto the
     * note, so writing them back loses neither the entry nor its place. One whose words are gone keeps its entry, detached.
     */
    const files = (base?: string): MossFiles => {
      const moss = this.#mossFiles(base);
      if (!read?.raw.size || !split) return moss;
      // By id in a Map, answered as an ordinary object built from its entries: an id such as __proto__ stays an own
      // key, and the answer can cross the Durable Object's call.
      const comments = new Map<string, Record<string, unknown>>(Object.entries(moss.comments));
      for (const [id, entry] of read.raw) if (entry && typeof entry === 'object' && !Array.isArray(entry)) comments.set(id, entry as Record<string, unknown>);
      const marked = heldMarkers(moss, split, read.held);
      if (!marked) return { ...moss, comments: Object.fromEntries(comments) };
      for (const id of marked.gone) {
        const entry = comments.get(id);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const quote = typeof entry.quote === 'string' && entry.quote ? entry.quote : marked.quotes.get(id);
        comments.set(id, { ...entry, detached: true, ...(quote ? { quote } : {}) });
      }
      return { ...moss, text: marked.text, comments: Object.fromEntries(comments) };
    };
    const store = await this.#ready();
    const bases = this.#bases;
    if (!bases) throw new Error('DocDO started without a base cache');
    const supplied = typeof input.baseText === 'string' ? input.baseText : null;
    if (supplied !== null) {
      if ((await sha256Hex(supplied)) !== input.baseHash) return { ok: false, status: 400, reason: 'base-mismatch' };
    }
    // The request an op id stands for: the same id with another text, base or mode is refused.
    const fingerprint = input.opId ? await sha256Hex(JSON.stringify([
      input.newText, input.baseHash, input.suggest === true, input.force === true,
      ...(withComments ? [input.comments, input.baseComments ?? null, input.keepsSource === true, input.deferNew === true] : []),
    ])) : '';
    const landed = { changed: false };
    // The clean export after this push's comments landed, read once; and the comments it made.
    let exported: string | undefined;
    let created: PlanCreated[] = [];
    // The note as it was, kept as a version before a push that replaces most of it or moves its blocks: prepared when
    // the push says it is needed, and stored in the write's own admission, so it is stored before anything lands.
    const versions = this.#versions;
    let before: Prepared | undefined;
    let kept = false;
    // Each comment's block before a push that moves blocks, so one carried into another block detaches.
    let blocks: MovedBefore | undefined;
    const verdict = await this.#review(input, input.suggest ? 'suggester' : 'editor', (reviewer): PushVerdict => {
      const ops = this.#ops;
      if (input.opId && ops) {
        const seen = ops.get(input.opId, reviewer.id, fingerprint);
        if (seen.kind === 'answer') {
          // Sent again: the files come back only while the note is still as that push left it.
          if (!withComments || !seen.answer.ok) return seen.answer;
          const moss = files();
          return moss.contentHash === seen.answer.contentHash ? { ...seen.answer, moss } : seen.answer;
        }
        if (seen.kind === 'reused') return { ok: false, status: 409, reason: 'op-reused' };
        if (seen.kind === 'done') return { ok: false, status: 409, reason: 'op-done' };
      }
      const once = (): PushVerdict => {
        const base = supplied ?? bases.get(input.baseHash);
        if (base === null) return { ok: false, status: 409, reason: 'base-missing' };
        try {
          if (input.suggest) {
            const suggested = this.#suggestPush(reviewer, input.authorName ?? reviewer.id, { base, newText: input.newText, force: input.force === true });
            if (suggested.ok && suggested.suggestionId) {
              if (supplied !== null) bases.put(input.baseHash, supplied);
              landed.changed = true;
            }
            return suggested;
          }
          // The push's comments are planned on the doc as it is and checked against its limits before anything lands.
          let plan: PlannedComment[] = [];
          if (file && agreed && this.#comments) {
            plan = planFileComments(file, agreed, this.#comments.live(), { id: reviewer.id, keepsSource: input.keepsSource === true },
              keptId, Math.floor(Date.now() / 1000), { deferNew: input.deferNew === true, held: read?.held ? new Set(read.held.keys()) : new Set() });
            const added = plan.filter((item) => item.kind === 'root' || item.kind === 'reply').length;
            const structs = this.#commentLimit(COMMENT_STRUCTS * added);
            if (structs) return { ok: false, status: 413, reason: 'too-large', ...(structs.limit ? { limit: structs.limit } : {}) };
            const refused = this.#comments.fits(plan, this.#limits.maxComments, this.#commentRoom(store.stateBytes));
            if (refused && !refused.ok) return refused.status === 413 ? { ok: false, status: 413, reason: 'too-large', limit: 'state' } : { ok: false, status: refused.status, reason: refused.error };
          }
          // Called before a write that moves blocks or replaces most of the note, while the note is as it was.
          const keepBefore = () => {
            if (versions) before ??= versions.stage(versions.prepare(this.#capture()));
            blocks ??= this.#comments?.blocksOfComments();
          };
          const land = () => landPush(this.document, this.name, { base, newText, force: input.force === true, keepBefore }, CLI_PUSH, (diff, payloads) => {
            // Thrown before anything is kept or lands: typing on its way into a row this takes out would be lost.
            if (this.#rowEdits.inUse(this.document, diff)) throw new RowInUse();
            this.#admitServerWrite(store, diff, payloads);
            if (!before || kept || !versions) return;
            // Thrown, the write is refused and the note stays as it was.
            try {
              versions.insert('auto', before, { authorIds: [], at: Date.now(), createdBy: null, dedupe: true });
            } catch (error) {
              console.error('DocDO could not keep the note as it was before a push; the push is refused', error);
              throw new VersionUnstored();
            }
            kept = true;
            if (before.staged) store.setMeta(VERSIONS_DIRTY, '1');
          });
          // A push is one act: what it removes is one deletion event, named for the agent or person who pushed (A§14).
          const pusher: Remover = { id: reviewer.id, name: input.presence?.name ?? input.authorName ?? reviewer.id, kind: input.presence ? 'agent' : 'user' };
          const outcome = this.#removals ? this.#removals.serverWrite(pusher, this.document, CLI_PUSH, land) : land();
          if (!outcome.ok) {
            return outcome.reason === 'degenerate' ? { ok: false, status: 409, reason: 'degenerate', deletedRatio: outcome.deletedRatio } : { ok: false, status: 409, reason: outcome.reason };
          }
          if (supplied !== null) bases.put(input.baseHash, supplied);
          if (outcome.changed) {
            // Before the file's markers place comments, so a comment the file puts in a moved block stays where it says.
            if (blocks) this.#comments?.followMoved(blocks);
            this.#comments?.flush();
          }
          // On the text just landed, in the same write: a marker cannot meet other words or another picture meanwhile.
          if (split) {
            exported = this.#export();
            const placed = plan.length ? this.#placeComments(plan, split, reviewer.id, exported) : { wrote: 0, created: [] };
            created = placed.created;
            landed.changed = outcome.changed || placed.wrote > 0;
            if (placed.wrote > 0) this.#projections?.commented();
          } else {
            landed.changed = outcome.changed;
          }
          if (outcome.changed) {
            this.#projections?.touch();
            this.#removals?.log.changed(reviewer.id, Date.now());
            if (!this.#versionAuthors.has(reviewer.id)) {
              this.#versionAuthors.add(reviewer.id);
              store.setMeta('version-authors', JSON.stringify([...this.#versionAuthors]));
            }
          }
          return { ok: true, applied: outcome.applied, failedHunks: outcome.failedHunks };
        } catch (error) {
          if (error instanceof DocCapError) return { ok: false, status: 413, reason: 'too-large', limit: error.limit };
          if (error instanceof VersionUnstored) return { ok: false, status: 503, reason: 'unstored' };
          if (error instanceof RowInUse) return { ok: false, status: 429, reason: 'row-in-use', retryAfterSec: ROW_IN_USE_MS / 1000 };
          if (error instanceof ReconcileRefused) return { ok: false, status: 409, reason: 'push-unverified', message: error.message };
          throw error;
        }
      };
      let verdict = once();
      // The note's files are read in the same write, so they are the doc this push left.
      if (verdict.ok && withComments) {
        const moss = files(exported);
        verdict = { ...verdict, moss, contentHash: moss.contentHash, ...(held.length ? { held } : {}) };
      }
      // Every success, in the turn that landed it, so an answer is never lost while its change stays; one that changed
      // nothing too, so a retry never lands it after later edits. The files are not stored, only the hash they had, nor
      // what the bell needs.
      if (input.opId && ops && verdict.ok) {
        const { moss: _files, ...stored } = verdict;
        void _files;
        ops.put(input.opId, reviewer.id, fingerprint, stored);
      }
      return verdict.ok && created.length ? { ...verdict, created } : verdict;
    });
    if (kept) await this.#versionsChanged();
    if (landed.changed && input.presence) this.#showAgent(input.presence);
    if (landed.changed && !input.suggest) await this.#autoVersion(store, input.reviewer.id);
    return verdict;
  }

  /**
   * A push's planned comments on the text it just landed: each new thread's passage is the file's markers for it,
   * carried from the file's text onto the doc's export by a character diff and read as an import reads them, so it
   * lands on the same words or the same picture; one whose words are gone is kept orphaned with them.
   */
  #placeComments(plan: readonly PlannedComment[], split: { clean: string; ranges: MarkerRange[] }, author: string, exported: string): { wrote: number; created: PlanCreated[] } {
    const comments = this.#comments;
    if (!comments) return { wrote: 0, created: [] };
    const passages = new Set(plan.flatMap((item) => (item.kind === 'root' ? [item.passage] : [])));
    const ranges = split.ranges.filter((range) => passages.has(range.id));
    const quotes = new Map<string, string>();
    for (const range of ranges) if (!quotes.has(range.id)) quotes.set(range.id, split.clean.slice(range.from, range.to).replace(/\s+/g, ' ').trim());
    const spans = new Map<string, { first: number; last: number; block: boolean }>();
    if (ranges.length) {
      const moved = remapRanges(ranges, split.clean, exported);
      if (moved.length) {
        // Read under placeholder ids, so an id the importer would treat specially (__proto__) reads like any other.
        const names = [...new Set(moved.map((range) => range.id))];
        const marked = renderMarkers(exported, moved.map((range) => ({ ...range, id: `m${names.indexOf(range.id)}` })));
        const parts = splitFrontmatter(marked);
        const ids = Object.fromEntries(names.map((_, at) => [`m${at}`, { text: 'x', createdAt: 0, updatedAt: 0 }]));
        try {
          const marks = readMarks(parts.hasFrontmatter && !parts.error ? parts.body : marked, ids);
          if (marks.text === unitText(this.document)) {
            for (const [id, range] of marks.ranges) spans.set(names[Number(id.slice(1))]!, { first: range.first, last: range.last, block: Boolean(range.block) });
          } else {
            console.error('push comments: the marked export does not match the live units; new threads kept orphaned');
          }
        } catch (error) {
          console.error('push comments: the markers could not be read; new threads kept orphaned', error);
        }
      }
    }
    return comments.applyPlan(plan, spans, quotes, author);
  }

  /** The note in moss's own files, read now (comments.md §13); `base`, the clean export when it was just read. */
  #mossFiles(base = this.#export()): MossFiles {
    const spans = commentSpans(this.document);
    const text = spans.length ? (this.#export(() => exportMarkedMarkdown(this.document, spans, this.name)) ?? base) : base;
    const contentHash = hexOf(sha256(new TextEncoder().encode(base)));
    // A pull's export is the next push's base, so it is kept as one (A§17).
    this.#bases?.put(contentHash, base);
    return { text, comments: sidecarOf(this.document), base, contentHash };
  }

  /** The note in moss's own files, for a sync's pull (comments.md §13): any reader, in a serialized turn. */
  async mossFiles(input: { reviewer: Reviewer; actor?: CommentActor }): Promise<({ ok: true } & MossFiles) | ReviewRefusal> {
    const result = await this.#review(input, 'viewer', () => this.#mossFiles());
    return 'ok' in result ? result : { ok: true, ...result };
  }

  /**
   * `push --suggest`, inside the push's serialized write: one lease on a connection of its own, the merge written as a
   * fork under it, each op through the ingest exactly as a live suggester's fork transactions arrive. A push that
   * changes nothing suggests nothing; a refusal after the first op withdraws the record, so no partial one stays open.
   */
  #suggestPush(reviewer: Reviewer, name: string, push: { base: string; newText: string; force: boolean }): PushVerdict {
    const ingest = this.#ingest;
    if (!ingest) throw new Error('DocDO started without the suggestion ingest');
    const who: Suggester = { id: reviewer.id, name, role: reviewer.role, connection: `cli-push:${crypto.randomUUID()}` };
    const refused = (reason: string, limit?: DocLimit): PushVerdict => ({
      ok: false, status: 409, reason: 'suggest-refused',
      message: reason === 'doc-cap' && limit ? `too large: ${LIMIT_WORDS[limit]}` : SUGGEST_REFUSALS[reason] ?? `the suggestion was refused (${reason})`,
    });
    const leased = ingest.lease(who, [], 1);
    if (!leased.ok) return refused(leased.reason);
    const lease = leased.leases[0]!;
    // The record is created at the first op, but a later op may still be refused and withdraw it: nobody hears of
    // it until every op is in.
    const held: { record: string; author: string }[] = [];
    this.#heldNotices.set(who.connection, held);
    try {
      const fork = { client: lease.client, ops: [] as { doc: string; update: Uint8Array }[], spots: new Map<string, Spot[]>() };
      const outcome = landPush(this.document, this.name, { ...push, fork }, CLI_PUSH);
      if (!outcome.ok) {
        if (outcome.reason === 'degenerate') return { ok: false, status: 409, reason: 'degenerate', deletedRatio: outcome.deletedRatio };
        return { ok: false, status: 409, reason: 'suggest-refused', message: 'a suggestion can change only the note\'s text, not its properties; nothing was suggested' };
      }
      if (fork.ops.length === 0) return { ok: true, applied: 0, failedHunks: outcome.failedHunks };
      // The ops and their guards are charged before anything is recorded: a push that does not fit is refused whole.
      const spots = fork.spots.size ? { spots: Object.fromEntries(fork.spots) } : {};
      const bytes = fork.ops.reduce((sum, op) => sum + op.update.byteLength, 0) + (fork.spots.size ? JSON.stringify(spots.spots).length * 2 : 0);
      if (!ingest.fits(bytes)) return refused('doc-cap');
      let record = lease.record;
      let refusal: { reason: string; limit?: DocLimit } | null = null;
      // One push is one stored change and one announcement: its ops and meta land in one transaction.
      writeSuggestions(this.document, () => {
        let created = false;
        for (const op of fork.ops) {
          const result = ingest.ops(who, record, op);
          if (!result.ok) {
            if (created) ingest.withdraw(who, record);
            refusal = { reason: result.reason, ...(result.limit ? { limit: result.limit } : {}) };
            return;
          }
          record = result.record;
          created = true;
        }
        patchMeta(this.document, record, { source: 'cli', ...spots });
      });
      const failed = refusal as { reason: string; limit?: DocLimit } | null;
      if (failed) return refused(failed.reason, failed.limit);
      this.#heldNotices.delete(who.connection);
      for (const notice of held) this.#noticeSuggestion(notice.record, notice.author);
      return { ok: true, applied: outcome.applied, failedHunks: outcome.failedHunks, suggestionId: record };
    } finally {
      this.#heldNotices.delete(who.connection);
      ingest.expireConnection(who.connection);
    }
  }

  /** True for the awareness client of an agent shown after a push: no socket may claim it. */
  #botClient(id: number): boolean {
    for (const bot of this.#bots.values()) if (bot.client === id) return true;
    return false;
  }

  /**
   * Shows an agent in every member's face pile for AGENT_PRESENCE_MS after its push (A§10.7), Bot-badged: a server-owned
   * awareness entry, re-sent before a client's 12 s sweep would drop it, then removed. A second push extends it.
   */
  #showAgent(agent: { id: string; name: string }): void {
    const awareness = this.document.awareness;
    let bot = this.#bots.get(agent.id);
    if (!bot) {
      let client = 0;
      while (client === 0 || awareness.getStates().has(client) || awareness.meta.has(client) || this.document.store.clients.has(client)) {
        client = crypto.getRandomValues(new Uint32Array(1))[0]! >>> 1;
      }
      bot = { client, name: agent.name, until: 0, timer: null };
      this.#bots.set(agent.id, bot);
    }
    bot.until = Date.now() + AGENT_PRESENCE_MS;
    this.#sayAgent(agent.id);
  }

  /** `send` false: the entry is refreshed or removed here, but no socket hears it. */
  #sayAgent(agentId: string, send = true): void {
    const bot = this.#bots.get(agentId);
    if (!bot) return;
    if (bot.timer) clearTimeout(bot.timer);
    bot.timer = null;
    const awareness = this.document.awareness;
    const now = Date.now();
    const recipients = () => [...this.getConnections()].filter(isOpen);
    if (now >= bot.until) {
      this.#bots.delete(agentId);
      if (!awareness.getStates().has(bot.client)) return;
      removeAwarenessStates(awareness, [bot.client], AGENT_PRESENCE);
      if (send) sendPresence(recipients(), awarenessFrame(awareness, [bot.client]));
      return;
    }
    if (send) {
      const slot = seedColor(agentId);
      const color = colorOf(slot);
      const state = { name: bot.name, color, user: { principalId: agentId, name: bot.name, color, colorSettled: true, isAgent: true, slot } };
      applyAwarenessUpdate(awareness, awarenessEntry(bot.client, (awareness.meta.get(bot.client)?.clock ?? 0) + 1, state), AGENT_PRESENCE);
      sendPresence(recipients(), awarenessFrame(awareness, [bot.client]));
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => void this.#sayAgentLater(agentId, timer), Math.min(AGENT_PRESENCE_REFRESH_MS, bot.until - now));
    bot.timer = timer;
  }

  /**
   * The timer's refresh or removal: the sockets are validated first in the serialized write (A§8), so one whose access
   * is gone closes before it hears anything, even when its kick was missed. A validation that cannot answer sends
   * nothing; the entry still expires on time. A push meanwhile owns the entry's timer, and this one stands down.
   */
  async #sayAgentLater(agentId: string, timer: ReturnType<typeof setTimeout>): Promise<void> {
    const check = this.#accessCheck();
    let validated = true;
    if (check) {
      try {
        await this.#serial(() => this.#validate(check));
      } catch (error) {
        console.error('DocDO could not validate before an agent presence frame; not sending it', error);
        validated = false;
      }
    }
    if (this.#bots.get(agentId)?.timer !== timer) return;
    this.#sayAgent(agentId, validated);
  }

  /**
   * The working view (§4.7): the note with every valid open suggestion applied, memoized until the next note, record
   * or payload update. Computing it runs the accept gates per open record, so it is bounded per doc (I5); null past it.
   */
  async exportWorking(): Promise<string | null> {
    const store = await this.#ready();
    if (this.#working !== null) return this.#working;
    if (!this.#chargeWorking(store)) return null;
    this.#working = exportWorkingMarkdown(this.document, this.name);
    return this.#working;
  }

  /** The doc's comment threads, for any reader (A§17 `comments`). */
  async listComments(input: { reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; comments: CommentListing[] } | ReviewRefusal> {
    const result = await this.#review(input, 'viewer', () => listComments(this.document));
    return Array.isArray(result) ? { ok: true, comments: result } : result;
  }

  /** The doc's open suggestions, oldest first, for any reader (A§17 `suggestions`). */
  async listSuggestions(input: { reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; suggestions: SuggestionListing[] } | ReviewRefusal> {
    const result = await this.#review(input, 'viewer', () => recordIds(this.document)
      .map((id) => readMeta(this.document, id))
      .filter((meta): meta is NonNullable<typeof meta> => meta !== null && meta.status === 'open')
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((meta): SuggestionListing => ({
        id: meta.id, author: meta.author, authorName: meta.authorName, status: meta.status, source: meta.source,
        createdAt: meta.createdAt, updatedAt: meta.updatedAt, outdated: (meta.outdated?.length ?? 0) > 0 || meta.broken !== undefined,
      })));
    return Array.isArray(result) ? { ok: true, suggestions: result } : result;
  }

  /** The doc's versions, newest first, for any reader (A§14). */
  async listVersions(input: { reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; versions: VersionMeta[] } | ReviewRefusal> {
    const result = await this.#review(input, 'viewer', () => this.#versions?.list() ?? []);
    return Array.isArray(result) ? { ok: true, versions: result } : result;
  }

  /** One version with its markdown and its whole title (the list shows 200 characters), for any reader: what View and
   * Diff vs current render. */
  async getVersion(input: { id: string; reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; version: VersionMeta & { markdown: string } } | ReviewRefusal> {
    const meta = await this.#review(input, 'viewer', () => this.#versions?.meta(input.id) ?? null);
    if (meta === null) return { ok: false, status: 404, reason: 'not-found' };
    if ('ok' in meta) return meta;
    const content = await this.#versions?.content(input.id);
    if (!content) return { ok: false, status: 404, reason: 'not-found' };
    return { ok: true, version: { ...meta, title: content.title, markdown: content.markdown } };
  }

  /** Events with only the restores that still stand: an undone one (what it put in is gone) no longer counts. */
  #standing<T extends RemovalMeta>(log: RemovalLog, events: T[]): T[] {
    if (!events.some((event) => event.restored.length)) return events;
    const now = Date.now();
    return events.map((event) => (event.restored.length ? { ...event, restored: log.standing(event, this.document, now) } : event));
  }

  /** The note's deletion events, newest first, for any reader (A§14). */
  async listRemovals(input: { reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; removals: RemovalMeta[] } | ReviewRefusal> {
    // Opening History lists the deletions, so it is what marks the note seen by this reader (A§14).
    const result = await this.#review(input, 'viewer', (reviewer) => {
      const log = this.#removals?.log;
      log?.seen(reviewer.id, Date.now());
      const listed = log?.list() ?? [];
      return log ? this.#standing(log, listed) : listed;
    });
    return Array.isArray(result) ? { ok: true, removals: result } : result;
  }

  /** One deletion event with the note as it was just before it, when kept, for any reader. */
  async getRemoval(input: { id: string; reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; removal: RemovalEvent } | ReviewRefusal> {
    // Restore pressed in the message while its run is still going: the run ends now, so the words come back at once.
    const result = await this.#review(input, 'viewer', () => {
      this.#removals?.settleById(input.id);
      const log = this.#removals?.log;
      const event = log?.get(input.id) ?? null;
      return log && event ? this.#standing(log, [event])[0]! : event;
    });
    if (result === null) return { ok: false, status: 404, reason: 'not-found' };
    if ('ok' in result) return result;
    return { ok: true, removal: result };
  }

  /**
   * An editor is restoring passage of the deletion event id with an ordinary edit of their own, which goes in only once
   * this answers ok: the server decides once, so two people (or a double click) never paste it twice, and words already
   * back in the note are not pasted again (409 already-restored). With undo, their restore was undone or never
   * landed, and it can be restored again. History says who restored it.
   */
  async removalRestored(input: { id: string; passage: number; byName: string; undo?: boolean; items?: RestoredItems; reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true } | ReviewRefusal> {
    const result = await this.#review(input, 'editor', (reviewer) => {
      const log = this.#removals?.log;
      if (!log) return 'missing' as const;
      if (input.undo) return log.release(input.id, input.passage, reviewer.id) ? 'ok' as const : 'missing' as const;
      // What the restore put in: from then on it stands while that is in the note, and an undo frees it.
      if (input.items) return log.attach(input.id, input.passage, reviewer.id, input.items) ? 'ok' as const : 'missing' as const;
      this.#removals?.settleById(input.id);
      return log.restored(input.id, { passage: input.passage, by: reviewer.id, byName: input.byName, at: Date.now() }, this.document, this.#capture().markdown);
    });
    if (result === 'missing') return { ok: false, status: 404, reason: 'not-found' };
    if (result === 'already') return { ok: false, status: 409, reason: 'already-restored' };
    if (result !== 'ok') return result;
    return { ok: true };
  }

  /**
   * Whether someone else changed the note since this reader last saw it (History's dot), and with seen, that they have
   * now: History is open. Their own edits never raise it.
   */
  async historySeen(input: { seen: boolean; reviewer: Reviewer; actor?: CommentActor }): Promise<{ ok: true; unseen: boolean } | ReviewRefusal> {
    const result = await this.#review(input, 'viewer', (reviewer) => {
      const log = this.#removals?.log;
      if (!log) return { unseen: false };
      if (input.seen) log.seen(reviewer.id, Date.now());
      return { unseen: log.unseen(reviewer.id) };
    });
    if ('ok' in result) return result;
    return { ok: true, unseen: result.unseen };
  }

  /**
   * A version of the note as it was just before a removal of words someone else wrote (A§14), within the note's
   * version bounds, stored in this turn with no R2 wait as a restore point is. None when nothing changed since the
   * last version: that version already holds the words.
   */
  #saveBefore(content: VersionContent, at: number): void {
    const versions = this.#versions;
    const store = this.#store;
    if (!versions || !store || this.#versionUpdates === 0) return;
    // At the auto versions' own pace: a run of deletions every few seconds must not push the older versions out.
    if (at - Number(store.meta('version-auto-at') ?? 0) < ACTIVITY_MS) return;
    const authorIds = [...this.#versionAuthors];
    try {
      const prepared = versions.stage(versions.prepare(content));
      versions.insert('auto', prepared, { authorIds, at, dedupe: true });
      if (prepared.staged) store.setMeta(VERSIONS_DIRTY, '1');
      this.#versionTaken(store, at);
      void this.#versionsChanged();
    } catch (error) {
      console.error('DocDO could not save a version before a removal', error);
    }
  }

  /**
   * A named version (A§14), for an editor or above. It is captured (and spilled) first; the per-person and per-note
   * caps are checked and the row inserted in one turn of the serialized write after the actor is re-authorized (T2.5),
   * so two saves cannot both take the last place. The per-person cap counts the acting user (`actingUserId`: an agent
   * counts as its owner, so minting keys adds no allowance); `createdBy` stays the saving principal. A refused save's
   * spill is swept. The Worker rate-limits named saves per acting user.
   */
  async saveVersion(input: { name: string; reviewer: Reviewer; actor?: CommentActor; actingUserId?: string }): Promise<{ ok: true; version: VersionMeta } | ReviewRefusal> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > VERSION_NAME_MAX) return { ok: false, status: 400, reason: 'bad-name' };
    await this.#ready();
    const versions = this.#versions;
    if (!versions) throw new Error('DocDO started without versions');
    const unstored: ReviewRefusal = { ok: false, status: 503, reason: 'unstored' };
    const prepared = versions.prepare(this.#capture());
    let result: { version: VersionMeta | null } | ReviewRefusal;
    try {
      await versions.spill(prepared);
      result = await this.#review(input, 'editor', (reviewer): { version: VersionMeta | null } | ReviewRefusal => {
        const person = input.actingUserId ?? reviewer.id;
        const refusal = versions.namedRefusal(person);
        if (refusal) return { ok: false, status: 409, reason: refusal };
        return { version: versions.insert('named', prepared, { name, createdBy: reviewer.id, countedBy: person }) };
      });
    } catch (error) {
      console.error('DocDO could not store a named version', error);
      result = unstored;
    }
    if ('ok' in result || !result.version) versions.discard(prepared);
    await this.#versionsChanged();
    if ('ok' in result) return result;
    return result.version ? { ok: true, version: result.version } : unstored;
  }

  /**
   * Restore (A§14), for an editor or above, in the serialized write after the actor is re-authorized: the version is
   * reconciled into the live doc as a server write (T6.1) and verified against the version's export, or refused 409
   * with nothing written. The doc as the restore finds it is stored as a restore point in the same turn, before
   * anything is applied, and a restore point that cannot be stored refuses the restore; pruning never takes the newest
   * restore points. One too large for its row is staged in local chunks in that turn and moved to R2 afterwards, so a
   * restore never waits on R2 while peers type. Detached comments the version held anchored are re-anchored on the
   * restored text. An auto version follows.
   *
   * The reconcile runs from `base`, the note and payloads as the restorer saw them when it opened Restore, so what
   * anyone inserted since merges in where it was typed and is never removed (checked before applying). A missing base,
   * one older than RESTORE_BASE_MAX_AGE_MS, or one that is not a state of the doc is refused 409 `restore-base-stale`.
   */
  async restoreVersion(input: { id: string; base?: unknown; reviewer: Reviewer; actor?: CommentActor; by?: string }): Promise<{ ok: true; restorePoint: string | null; version: string | null } | ReviewRefusal> {
    const store = await this.#ready();
    const stale: ReviewRefusal = { ok: false, status: 409, reason: 'restore-base-stale' };
    let base: DecodedBase | null = null;
    try {
      base = decodeRestoreBase(input.base, RESTORE_BASE_MAX_AGE_MS);
    } catch (error) {
      if (!(error instanceof StaleBase)) throw error;
    }
    const versions = this.#versions;
    if (!versions) throw new Error('DocDO started without versions');
    // Read first (a spill is a fetch); a version never changes, and nothing is returned before the actor is checked.
    const target = await versions.content(input.id);
    let outcome: { point: VersionMeta | null } | ReviewRefusal;
    try {
      outcome = await this.#review(input, 'editor', (reviewer): { point: VersionMeta | null } | ReviewRefusal => {
        if (!target) return { ok: false, status: 404, reason: 'not-found' };
        if (!base) return stale;
        // Open removals become events of their own before the restore replaces what they compare against.
        this.#removals?.settleAll();
        const prepared = versions.stage(versions.prepare(this.#capture()));
        const authorIds = [...this.#versionAuthors];
        const stored: { point: VersionMeta | null } = { point: null };
        let restored: RestoredSpans;
        try {
          restored = restoreContent(this.document, VERSION_RESTORE, target, (diff, payloads) => {
            this.#admitServerWrite(store, diff, payloads);
            stored.point = versions.insert('restore-point', prepared, { createdBy: reviewer.id, authorIds });
            // A wake moves a staged point the instance did not.
            if (prepared.staged) store.setMeta(VERSIONS_DIRTY, '1');
            this.#versionTaken(store, Date.now());
          }, base);
        } catch (error) {
          if (error instanceof StaleBase) return stale;
          if (error instanceof ReconcileRefused) return { ok: false, status: 409, reason: 'restore-unverified' };
          if (error instanceof DocCapError) return { ok: false, status: 413, reason: 'doc-cap', ...(error.limit === 'state' ? {} : { limit: error.limit }) };
          console.error('DocDO could not store a restore point; the restore is refused', error);
          return { ok: false, status: 503, reason: 'unstored' };
        }
        this.#comments?.flush();
        this.#comments?.reanchor(restored);
        this.#projections?.touch();
        this.#removals?.log.changed(reviewer.id, Date.now());
        return stored;
      });
    } catch (error) {
      console.error('DocDO could not restore a version', error);
      outcome = { ok: false, status: 503, reason: 'unstored' };
    }
    const pointId = 'ok' in outcome ? null : (outcome.point?.id ?? null);
    if ('ok' in outcome) {
      await this.#versionsChanged();
      return outcome;
    }
    // After the restore's own update on every socket: each window clears its undo stacks for the note, and names it.
    const restored = JSON.stringify({ t: 'restored', by: input.by ?? input.reviewer.id, point: pointId } satisfies ServerEvent);
    for (const connection of this.#all()) this.sendCustomMessage(connection, restored);
    const after = await this.#autoVersion(store, input.reviewer.id);
    if (!after) await this.#versionsChanged();
    return { ok: true, restorePoint: pointId, version: after?.id ?? null };
  }

  /**
   * After a version write: staged versions move to R2 and pruned or unwritten spills are deleted; what fails stays
   * marked for the next write or wake, and a failed move is also retried after STAGED_RETRY_MS. One move runs at a
   * time, so no two passes put the same staged key; a sweep never deletes a staged or listed key (VersionStore.sweep).
   */
  async #versionsChanged(): Promise<void> {
    const versions = this.#versions;
    const store = this.#store;
    if (!versions || !store) return;
    store.setMeta(VERSIONS_DIRTY, '1');
    await this.#migrateStaged(versions);
    try {
      await versions.sweep();
    } catch (error) {
      console.error('DocDO could not sweep version spills', error);
    }
    if (!versions.pending()) store.setMeta(VERSIONS_DIRTY, '0');
  }

  async #migrateStaged(versions: VersionStore): Promise<void> {
    if (this.#migrating) {
      this.#migrateAgain = true;
      return;
    }
    this.#migrating = true;
    try {
      do {
        this.#migrateAgain = false;
        await versions.migrate();
      } while (this.#migrateAgain);
    } catch (error) {
      console.error('DocDO could not move a staged version to R2; it is retried', error);
      if (this.#stagedRetry === null) {
        this.#stagedRetry = setTimeout(() => {
          this.#stagedRetry = null;
          void this.#versionsChanged();
        }, STAGED_RETRY_MS);
      }
    } finally {
      this.#migrating = false;
    }
  }

  /**
   * Counts one working-export computation in the per-doc window (refused ones too); false past the bound. The window
   * lives in storage (`working-exports`), so an evicted or hibernated DocDO wakes into it, never a fresh one.
   */
  #chargeWorking(store: DocStore): boolean {
    const { max, windowMs } = this.#limits.workingRate;
    if (this.#workingExports === null) {
      let stored: unknown = [];
      try {
        stored = JSON.parse(store.meta('working-exports') ?? '[]');
      } catch {
        // An unreadable window starts empty.
      }
      this.#workingExports = Array.isArray(stored) ? stored.filter((at): at is number => typeof at === 'number') : [];
    }
    const recent = windowed(this.#workingExports, Date.now(), windowMs);
    // The newest max + 1 decide the verdict.
    this.#workingExports = recent.slice(-(max + 1));
    store.setMeta('working-exports', JSON.stringify(this.#workingExports));
    return recent.length <= max;
  }

  /**
   * A sub-editor's frame whose delete scan ran past its budget is inert only if the doc already holds every delete it
   * names. Each socket gets one such proof, O(doc) at most, like the step 2 that answered its step 1: a reconnect's
   * step 2 over a long deleted history passes, and every later frame past the budget is a write.
   */
  #provedInert(connection: Connection, ds: DeleteSet): boolean {
    if (this.#proved.has(connection)) return false;
    this.#proved.add(connection);
    this.#deleted ??= Y.createDeleteSetFromStructStore(this.document.store);
    return deletesCovered(this.#deleted, ds);
  }

  /**
   * The export, read from the live doc in place. An update emitted on the doc meanwhile reached neither storage nor any
   * socket; the instance holding it is dropped, so the next one wakes from what was stored.
   */
  #export(): string;
  #export<T>(read: () => T): T;
  #export(read: () => unknown = () => exportDocMarkdown(this.document, this.name)): unknown {
    try {
      return read();
    } catch (error) {
      if (error instanceof ExportWroteError) {
        console.error(`export of ${this.name} wrote to the doc it read; dropping the instance`);
        this.ctx.abort(error.message);
      }
      throw error;
    }
  }

  /** Feeds search now, even with nothing changed: the Worker's backfill for a doc the index lacks. */
  async reindex(): Promise<void> {
    await this.#ready();
    this.#fed = null;
    await this.#feedSearch();
  }

  /** Called through a raw stub and never runs onStart, so it reads nothing from the doc (A§19). */
  probeInstance(): { instanceId: string; constructedAt: number } {
    return { instanceId: this.instanceId, constructedAt: this.constructedAt };
  }

  /** The reset test hook (A§19): drops this instance; the call that ends it rejects. */
  abortInstance(): void {
    this.ctx.abort('qa-reset');
  }

  /**
   * The armed reset test hook (A§19): arms a reset at a named heavy step (`none` disarms) until disarmed, and answers
   * how many it made; null for an unknown step.
   */
  async armReset(step: string): Promise<number | null> {
    const store = await this.#ready();
    if (step === 'none') this.ctx.storage.sql.exec("DELETE FROM meta WHERE key = 'test-reset-at'");
    else if ((RESET_STEPS as readonly string[]).includes(step)) store.setMeta('test-reset-at', step);
    else return null;
    return Number(store.meta('test-resets') ?? 0);
  }

  /** Resets the instance here when the reset test hook armed this step, once everything written so far is stored. */
  async #resetPoint(step: ResetStep): Promise<void> {
    const store = this.#store;
    if (!store || store.meta('test-reset-at') !== step) return;
    store.setMeta('test-resets', String(Number(store.meta('test-resets') ?? 0) + 1));
    await this.ctx.storage.sync();
    this.ctx.abort(`test reset at ${step}`);
  }

  /**
   * Off the upgrade path (A§5.1 onConnect): a signed-in socket registers under its session and an agent's under the
   * agent, so sign-out and key revocation can find it. A session that ended before this socket registered (its upgrade
   * was resolved before the sign-out) is remembered and the socket closes 4402.
   */
  #register(connection: Connection, attachment: Attachment, store: DocStore): void {
    const register = (this.constructor as typeof DocDO).registry(this.env);
    const sessionId = attachment.sessionId;
    if (!register || (sessionId === null && attachment.kind !== 'agent')) return;
    const registered = register(attachment.principalId, sessionId, this.name).then((answer) => {
      if (answer !== 'ended') return;
      if (sessionId !== null) store.revoke('session', sessionId, Date.now());
      else store.revoke('principal', attachment.principalId, Date.now());
      connection.close(sessionId !== null ? CLOSE.sessionEnded : CLOSE.revoked, sessionId !== null ? 'session ended' : 'revoked');
    }, (error: unknown) => {
      // Fail closed: an unregistered socket would outlive a sign-out. The client reconnects and registers again.
      console.error('DocDO socket registration failed', error);
      connection.close(TRY_AGAIN, 'unregistered');
    });
    this.ctx.waitUntil(registered);
  }

  #accessCheck(): AccessCheck | null {
    return (this.constructor as typeof DocDO).access(this.env);
  }

  /**
   * Pull validation (A§8): reads the doc's access epoch and the sockets' credentials, then closes every socket whose
   * session ended (4402) or key was revoked (4403), and re-resolves each socket admitted under an older epoch, closing
   * it on a lowered or lost role (4403) or a doc in Trash (4410). A socket that keeps its role takes the new epoch.
   * Throws, closing nothing, when D1 cannot answer. `actor`, a comment writer, is judged in the same read as a socket
   * would be and its verdict returned, so the last D1 read before its write confirms it even with no socket open.
   */
  async #validate(check: AccessCheck, only?: Connection[], actor?: Attachment): Promise<number | Resolved | null> {
    const sockets = (only ?? [...this.#all()]).flatMap((connection) => {
      const attachment = attachmentOf(connection);
      return attachment && isOpen(connection) ? [{ connection, attachment }] : [];
    });
    if (sockets.length === 0 && !actor) return null;
    const subjects = actor ? [...sockets, { attachment: actor }] : sockets;
    const { stamp, verdicts } = await withDeadline(this.#limits.accessDeadlineMs, (race) => this.#verdicts(check, subjects, race));
    for (const [i, { connection, attachment }] of sockets.entries()) {
      const verdict = verdicts[i];
      if (!isOpen(connection)) continue;
      if (verdict === null) {
        // Read fresh: a validation that ran meanwhile may have admitted it already.
        if (attachmentOf(connection)?.pending) attach(connection, { ...attachment, pending: false });
        continue;
      }
      if (typeof verdict === 'object') {
        attach(connection, { ...attachment, epoch: stamp.key, presenceAllowed: verdict.presence, pending: false });
        continue;
      }
      if (verdict === CLOSE.deleted) this.sendCustomMessage(connection, JSON.stringify({ t: 'doc-deleted' } satisfies ServerEvent));
      connection.close(verdict, verdict === CLOSE.sessionEnded ? 'session ended' : verdict === CLOSE.deleted ? 'deleted' : 'revoked');
    }
    return actor ? verdicts[sockets.length] ?? null : null;
  }

  /**
   * Each socket's verdict: null to keep it as admitted, its access when re-resolved and kept, or the code that closes
   * it. Every D1 read goes through `race`, the validation's deadline. When a resolve ran, the stamp is read again after
   * it and must be unchanged, so nothing judged on the first read lost access unseen; three changed reads throw.
   */
  async #verdicts(
    check: AccessCheck,
    sockets: { attachment: Attachment }[],
    race: <R>(read: Promise<R>) => Promise<R>,
  ): Promise<{ stamp: Stamp; verdicts: (number | Resolved | null)[] }> {
    const unique = (ids: (string | null)[]) => [...new Set(ids.filter((id): id is string => id !== null))];
    const sessions = unique(sockets.map(({ attachment }) => (attachment.kind === 'user' ? attachment.sessionId : null)));
    const agents = unique(sockets.map(({ attachment }) => (attachment.kind === 'agent' ? attachment.principalId : null)));
    let stamp = await race(check.stamp(this.name, sessions, agents));
    for (let pass = 1; ; pass += 1) {
      const current = stamp;
      const resolved = new Map<string, Promise<Resolved | 'deleted' | null>>();
      const verdicts = await race(Promise.all(sockets.map(async ({ attachment }): Promise<number | Resolved | null> => {
        if (attachment.kind === 'user' && attachment.sessionId !== null && !current.sessions.has(attachment.sessionId)) return CLOSE.sessionEnded;
        if (attachment.kind === 'agent' && !current.agents.has(attachment.principalId)) return CLOSE.revoked;
        if (current.key && attachment.epoch === current.key) return null;
        const who = [attachment.kind, attachment.principalId, attachment.sessionId, attachment.shareToken].join('|');
        let access = resolved.get(who);
        if (!access) resolved.set(who, (access = check.resolve(this.name, attachment)));
        const now = await access;
        if (now === 'deleted') return CLOSE.deleted;
        if (now === null || ROLES.indexOf(now.role) < ROLES.indexOf(attachment.role)) return CLOSE.revoked;
        // Kept, with presence as a fresh admission would allow it: a socket only a link still lifts no longer sees who is here.
        return { role: attachment.role, presence: now.presence };
      })));
      if (resolved.size === 0) return { stamp, verdicts };
      // A subject judged on the stamp may have lost access while the resolves awaited D1: a last read confirms the
      // epoch and every live credential held, else the verdicts are taken again under the new stamp.
      const again = await race(check.stamp(this.name, sessions, agents));
      const held = again.key === stamp.key && [...stamp.sessions].every((id) => again.sessions.has(id)) && [...stamp.agents].every((id) => again.agents.has(id));
      if (held) return { stamp, verdicts };
      if (pass === 3) throw new Error('access kept changing while the sockets were validated');
      stamp = again;
    }
  }

  #liveness(): TrashedInD1 | null {
    return (this.constructor as typeof DocDO).liveness(this.env);
  }

  /**
   * A doc closed without a hold may have missed the settle of a restore: D1 decides, before the hold and deleted
   * guards read it. Throws, changing nothing, when D1 cannot answer.
   */
  async #healMissedSettle(store: DocStore, admitting?: Connection): Promise<void> {
    if (store.meta('deleted') !== '1' || holdsOf(store).size > 0 || !this.#liveness()) return;
    await this.#queue(() => this.#settle([], admitting));
  }

  /**
   * `admitting`, a socket still in onConnect, is left for its own refusal. A D1 read past the access deadline throws
   * before anything changes, freeing the queue; its late answer is ignored.
   */
  async #settle(release: string[], admitting?: Connection): Promise<{ deleted: boolean; open: boolean }> {
    const trashedInD1 = this.#liveness();
    if (!trashedInD1) throw new Error('DocDO has no D1 to settle from');
    const deleted = await withDeadline(this.#limits.accessDeadlineMs, (race) => race(trashedInD1(this.name)));
    const store = await this.#ready();
    const holds = holdsOf(store);
    for (const hold of release) holds.delete(hold);
    store.setMeta('holds', JSON.stringify(Object.fromEntries(holds)));
    store.setMeta('deleted', deleted ? '1' : '0');
    if (deleted || holds.size > 0) this.#closeAll(admitting);
    // In Trash after all: nobody is told it reopened.
    if (deleted) this.#clearRecovery(store);
    return { deleted, open: !deleted && holds.size === 0 };
  }

  /**
   * The alarm goes off when the oldest hold has waited HOLD_MS, the oldest socket reaches DOC_SOCKET_MAX_MS, or a failed
   * search feed is due again; with nothing due (`closing` aside) there is none.
   */
  async #schedule(holds: Map<string, number>, closing?: Connection): Promise<void> {
    const due = [...holds.values()];
    const recover = this.#store?.meta('recover');
    if (recover && holds.size === 0) due.push(Number(recover));
    if (this.#tickAt !== null) due.push(this.#tickAt);
    if (this.#idleAt !== null) due.push(this.#idleAt);
    if (this.#feedRetryAt !== null) due.push(this.#feedRetryAt);
    const cutoff = this.#keep?.nextCutoff();
    if (cutoff != null) due.push(cutoff);
    for (const connection of this.#all()) {
      const attachment = connection === closing ? null : attachmentOf(connection);
      if (attachment) due.push(agesAt(attachment));
    }
    if (due.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...due));
  }

  /**
   * Every open socket hears the doc is gone, then closes 4410. The signed-in ones are kept, so a link holder, whom
   * discovery never names, can be told if the doc turns out live (A§8).
   */
  #closeAll(except?: Connection): void {
    const event: ServerEvent = { t: 'doc-deleted' };
    const closed: Holder[] = [];
    for (const connection of this.#all()) {
      if (connection.id === except?.id) continue;
      const attachment = attachmentOf(connection);
      if (attachment && attachment.kind !== 'anonymous') closed.push({ principalId: attachment.principalId, shareToken: attachment.shareToken });
      // What the note took from this socket is acked before it hears the note is gone, so its window knows which of
      // its last edits were saved (T9.58d).
      this.#acks.flush(connection);
      this.sendCustomMessage(connection, JSON.stringify(event));
      connection.close(CLOSE.deleted, 'deleted');
    }
    this.#keepHolders(closed);
  }

  /** Records signed-in sockets a hold shut out, for the recovery to tell; a recovery publishing now keeps them. */
  #keepHolders(closed: Holder[]): void {
    const store = this.#store;
    if (!store || closed.length === 0) return;
    const kept = new Map(this.#holders(store).map((holder) => [`${holder.principalId}\u0000${holder.shareToken ?? ''}`, holder]));
    for (const holder of closed) kept.set(`${holder.principalId}\u0000${holder.shareToken ?? ''}`, holder);
    store.setMeta('held-out', JSON.stringify([...kept.values()].slice(-MAX_HOLDERS)));
    this.#bumpDelivery(store);
  }

  async #ready(): Promise<DocStore> {
    await this.__unsafe_ensureInitialized();
    if (!this.#store) throw new Error('DocDO started without its store');
    return this.#store;
  }

  /**
   * The title from Y.Text and the body as the converter exports it, never the tree's `toString()` (L§4.14). When the
   * doc's wiki links change, its readers hear a meta event so open backlinks refresh (A§11).
   */
  async #feedSearch(): Promise<void> {
    const feed = (this.constructor as typeof DocDO).searchFeed(this.env);
    if (!feed) return;
    try {
      // Never through ready(): called from onLoad's timer and onSave, the doc is already loaded.
      this.#exported ??= this.#export();
      const markdown = this.#exported;
      const entry: IndexEntry = { docId: this.name, title: this.document.getText('title').toString(), body: splitFrontmatter(markdown).body };
      const signature = `${entry.title}\u0000${entry.body}`;
      const edits = this.#edits;
      if (signature !== this.#fed) {
        const { linksChanged } = await feed.index(entry);
        this.#fed = signature;
        if (linksChanged && this.env?.DB && this.env.PrincipalDO) await publishMeta(this.env, [this.name]);
      }
      if (this.#searchStale && edits === this.#edits) {
        this.#store?.setMeta('search-fed', SEARCH_FEED_VERSION);
        this.#searchStale = false;
      }
      this.#feedRetryAt = null;
      this.#feedFailures = 0;
    } catch (error) {
      console.error(`search feed for ${this.name} failed`, error);
      // Nothing else feeds an idle doc, so the alarm retries while the index may lack an edit.
      if (this.#searchStale && this.#store) {
        this.#feedRetryAt = Date.now() + Math.min(FEED_RETRY_MS * 2 ** this.#feedFailures, FEED_RETRY_MAX_MS);
        this.#feedFailures += 1;
        await this.#schedule(holdsOf(this.#store)).catch((scheduling) => console.error('DocDO could not schedule its feed retry', scheduling));
      }
    }
  }

  #seed(store: DocStore): void {
    if (store.meta('seeded') !== null) return;
    if (rootIsEmpty(this.document)) seedEmptyParagraph(this.document);
    store.setMeta('seeded', '1');
  }

  #persist(store: DocStore, update: Uint8Array, origin: unknown, txn?: Y.Transaction): void {
    this.#exported = null;
    this.#working = null;
    if (origin === PERSISTENCE) return;
    try {
      store.record(update);
    } catch (error) {
      // An edit the rows lack is never acknowledged: the instance goes, the next one wakes from what was stored, and
      // each window sends again what it has not had acked.
      console.error('DocDO: could not store an update; dropping the instance', error);
      this.ctx.abort('the note could not be stored');
    }
    if (txn) this.#keepWork.push({ txn, origin, seq: store.lastSeq });
    this.#edited(store);
    this.#versionTouched(store, origin);
    if (isConnection(origin)) {
      this.#lastWriteAt = Date.now();
      this.#acks.schedule(origin, this.#frameDeletes);
      this.#typed.add(origin.id);
      this.#projections?.touch();
    } else if (origin !== LEAN_KEYS) {
      // Server writes run with nothing parked: every client frame's leftovers were purged when it applied. A lean-key
      // repair runs inside a client frame's apply, before that purge, so the frame's own #afterFrame compacts.
      store.compactIfDue(this.document);
    }
  }

  /**
   * After the turn's transactions (T9.57): blocks that died while another window could still type into them are
   * kept until every such window has confirmed it saw them die; alone, they are collected at once.
   */
  #settleKeep(): void {
    const keep = this.#keep;
    const store = this.#store;
    const work = this.#keepWork.splice(0);
    if (!keep || !store || work.length === 0) return;
    const now = Date.now();
    let marks = false;
    for (const { txn, origin, seq } of work) {
      const writer = isConnection(origin) ? attachmentOf(origin) : null;
      // Words arrived for a block that had died: it leaves the list.
      for (const home of keptIn(txn)) keep.revived(home);
      const died = diedIn(txn).filter((home) => isHome(home));
      if (died.length && keep.died(died, seq, now, writer?.window ?? null)) marks = true;
    }
    if (marks) this.#markSoon();
  }

  /** A mark to every editor window that has not confirmed the newest death, soon (receipts, keep-room.ts). */
  #markSoon(): void {
    if (this.#markTimer !== undefined) return;
    this.#markTimer = setTimeout(() => {
      this.#markTimer = undefined;
      this.#sendMarks();
    }, MARK_DELAY_MS);
  }

  #sendMarks(only?: Connection): void {
    const keep = this.#keep;
    const store = this.#store;
    if (!keep || !store) return;
    const behind = keep.behind();
    const released = keep.releasable();
    if (behind.size === 0 && released.size === 0) return;
    const event = JSON.stringify({ t: 'mark', n: store.lastSeq } satisfies ServerEvent);
    for (const connection of only ? [only] : this.getConnections()) {
      const window = attachmentOf(connection)?.window;
      if (!window) continue;
      const due = released.get(window);
      // A release is a mark too: one answer covers both.
      if (due) this.sendCustomMessage(connection, JSON.stringify({ t: 'release', n: store.lastSeq, r: due.r, homes: due.homes } satisfies ServerEvent));
      else if (behind.has(window)) this.sendCustomMessage(connection, event);
    }
  }

  /** A window's answer to a mark (T9.57): blocks every window has now seen die are collected. */
  #seen(connection: Connection, n: unknown, r?: unknown): void {
    const keep = this.#keep;
    const store = this.#store;
    const attachment = attachmentOf(connection);
    const window = attachment?.window;
    if (!keep || !store || !attachment || !window || typeof n !== 'number') return;
    if (keep.seen(window, attachment.principalId, n, store.lastSeq, typeof r === 'number' ? r : null)) {
      keep.collectStable(Date.now());
      // Another window's answer may leave blocks only their deleter's window holds: it is told.
      this.#markSoon();
    }
  }

  /** An edit to the note or a payload: the search index may lack it until the next feed. */
  #edited(store: DocStore): void {
    this.#edits += 1;
    if (!this.#searchStale) {
      store.setMeta('search-fed', '');
      this.#searchStale = true;
    }
  }

  /** A change since the last auto version (A§14): counted, its author remembered, both persisted for a wake. */
  #versionTouched(store: DocStore, origin: unknown): void {
    if (origin === SERVER_SEED) return;
    this.#versionUpdates += 1;
    if (this.#versionUpdates === 1) store.setMeta('version-since', String(Date.now()));
    // The count only decides the activity trigger, so a wake may lose a few; the first change is always kept.
    if (this.#versionUpdates === 1 || this.#versionUpdates % 50 === 0) store.setMeta('version-updates', String(this.#versionUpdates));
    const author = isConnection(origin) ? attachmentOf(origin)?.principalId : undefined;
    if (author) this.#removals?.log.changed(author, Date.now());
    if (author && !this.#versionAuthors.has(author)) {
      this.#versionAuthors.add(author);
      store.setMeta('version-authors', JSON.stringify([...this.#versionAuthors]));
    }
  }

  /** Starts counting afresh after an auto version. */
  #versionTaken(store: DocStore, at: number): void {
    this.#versionUpdates = 0;
    this.#versionAuthors.clear();
    store.setMeta('version-updates', '0');
    store.setMeta('version-authors', '[]');
    store.setMeta('version-auto-at', String(at));
  }

  #capture(): VersionContent {
    return captureContent(this.document, this.name);
  }

  /**
   * An auto version of the doc as it is now, unless nothing changed or it equals the latest version. Counting restarts
   * as it is captured, so a concurrent trigger does not store the same state again; a failure puts the count and the
   * authors back, so the next trigger retries it.
   */
  async #autoVersion(store: DocStore, createdBy: string | null = null): Promise<VersionMeta | null> {
    const versions = this.#versions;
    if (!versions || this.#versionUpdates === 0) return null;
    const updates = this.#versionUpdates;
    const authorIds = [...this.#versionAuthors];
    const at = Date.now();
    const content = this.#capture();
    this.#versionTaken(store, at);
    let meta: VersionMeta | null;
    try {
      meta = await versions.add('auto', content, { authorIds, at, createdBy, dedupe: true });
    } catch (error) {
      console.error('DocDO could not store an auto version; the next trigger retries it', error);
      this.#versionUpdates += updates;
      for (const id of authorIds) this.#versionAuthors.add(id);
      store.setMeta('version-updates', String(this.#versionUpdates));
      store.setMeta('version-authors', JSON.stringify([...this.#versionAuthors]));
      // Its spill, if written, is now an orphan to sweep.
      await this.#versionsChanged();
      return null;
    }
    await this.#versionsChanged();
    return meta;
  }

  /** The activity trigger, checked on save (A§14). */
  async #activityVersion(store: DocStore): Promise<void> {
    if (this.#versionUpdates === 0) return;
    // Ten minutes into the changes, and since the last auto version.
    const since = Math.max(Number(store.meta('version-auto-at') ?? 0), Number(store.meta('version-since') ?? Date.now()));
    if (this.#versionUpdates >= ACTIVITY_UPDATES || Date.now() - since >= ACTIVITY_MS) await this.#autoVersion(store);
  }

  /** Title changes project, except the replay and the seed (A§5.1). */
  #project(projections: Projections): void {
    this.#projections = projections;
    const title = this.document.getText('title');
    title.observe((_event, transaction) => {
      if (transaction.origin === PERSISTENCE || transaction.origin === SERVER_SEED) return;
      projections.title(title.toString());
    });
  }

  /**
   * The note plus every stored payload against the cap (A§5.1 Limits); `extra` is bytes the write adds beside the
   * note's update. Simulated only near the cap, since the copy costs a full encode.
   */
  #overCap(store: DocStore, update: Uint8Array, extra = 0): boolean {
    const cap = this.#limits.stateCapBytes;
    const payloads = (this.#payloads?.totalBytes ?? 0) + extra;
    return store.stateBytes + payloads + update.byteLength > cap && stateBytesAfter(this.document, update) + payloads > cap;
  }

  /** The bytes comment writes may still add to a state of `stateBytes`, counted with every stored payload as #overCap does. */
  #commentRoom(stateBytes: number): number {
    return Math.floor(this.#limits.stateCapBytes * COMMENT_STATE_SHARE) - stateBytes - (this.#payloads?.totalBytes ?? 0);
  }

  #payloadOverCap(store: DocStore, payloads: PayloadStore, id: string, doc: Y.Doc, update: Uint8Array): boolean {
    const cap = this.#limits.stateCapBytes;
    const base = store.stateBytes + payloads.totalBytes;
    return base + update.byteLength > cap && base - payloads.bytesOf(id) + stateBytesAfter(doc, update) > cap;
  }

  /**
   * A server write (import, restore) against the cap. Past the fast bound each touched payload counts at its size after
   * its update instead of its stored bytes plus the update, so a write that shrinks or replaces a payload near the cap
   * is admitted. `extra`: bytes a write still to come adds (create's title, admitted with its body).
   */
  #admitServerWrite(store: DocStore, diff: Uint8Array, payloads: [string, Uint8Array][], extra = 0): void {
    this.#capHeld();
    const before = this.#size();
    const after = this.#sizeAfter(before, diff);
    const limit = this.#serverWriteLimit(before, after.size, payloads, after.headroom && !payloads.length);
    if (limit) throw new DocCapError(limit);
    // A write that only deletes (a shortened title) adds no bytes to speak of: a note stored past the cap can shrink.
    if (after.deletes && !payloads.length) return;
    const cap = this.#limits.stateCapBytes;
    const stored = this.#payloads;
    const total = stored?.totalBytes ?? 0;
    const added = payloads.reduce((sum, [, update]) => sum + update.byteLength, extra);
    if (store.stateBytes + diff.byteLength + total + added <= cap) return;
    let bytesAfter = total + extra;
    for (const [id, update] of payloads) {
      bytesAfter += stored?.has(id) ? stateBytesAfter(stored.doc(id), update) - stored.bytesOf(id) : update.byteLength;
    }
    if (stateBytesAfter(this.document, diff) + bytesAfter > cap) throw new DocCapError();
  }

  /** The note's size now (A§5.1 Limits). */
  #size(): NoteSize {
    const named = this.#payloads?.namedSize() ?? { chars: 0, structs: 0 };
    // Blocks kept for words their deleter never saw are left out: the note is held to its limits as m9 holds it (T9.57).
    const held = this.#keep?.heldStructs() ?? 0;
    return { chars: (this.#text?.chars ?? 0) + named.chars, structs: structCount(this.document) - held + named.structs };
  }

  /**
   * The limit a write from `before` to `after` passes while growing past it, or null: shrinking is always admitted.
   * A write that adds no text or block (`headroom`: only deletions, or only formats and properties) passes the
   * structure guard up to STRUCT_HEADROOM past it, so a full note can still be edited down; past that it lands only if
   * it adds no struct (coordinator ruling 2).
   */
  #limitMet(before: NoteSize, after: NoteSize, headroom = false): DocLimit | null {
    if (after.chars > this.#limits.textCharCap && after.chars > before.chars) return 'text';
    const guard = this.#limits.structCap + (headroom ? this.#limits.structHeadroom : 0);
    if (after.structs > guard && after.structs > before.structs) return 'structure';
    return null;
  }

  /**
   * The note's size after `update`, read from the update itself: with every stored payload it names anew, less every
   * payload it leaves no element naming. `deletes`: it only deletes (its splits still count). `headroom`: it adds no
   * text or block (only deletions, or only formats and properties) and names no payload anew.
   */
  #sizeAfter(before: NoteSize, update: Uint8Array): { size: NoteSize; deletes: boolean; headroom: boolean } {
    const growth = growthOf(this.document, update);
    const size = { chars: before.chars + growth.chars, structs: before.structs + growth.structs };
    const deletes = !growth.inserts;
    let headroom = !growth.content;
    const payloads = this.#payloads;
    if (!payloads) return { size, deletes, headroom };
    for (const id of growth.named) {
      if (!payloads.has(id) || payloads.named(id)) continue;
      const named = payloads.sizeOf(id);
      size.chars += named.chars;
      size.structs += named.structs;
      headroom = false;
    }
    for (const id of lostNames(payloads, growth.dropped, growth.named)) {
      const lost = payloads.sizeOf(id);
      size.chars -= lost.chars;
      size.structs -= lost.structs;
    }
    return { size, deletes, headroom };
  }

  /**
   * Which limit a client's note frame would pass (text, structure, then the stored bytes), or null. A frame of only
   * deletions is held to the structure guard and its headroom alone, so a note stored past the byte cap can shrink.
   */
  /**
   * The hard ceiling on what kept blocks hold (heldStructCap): past it the oldest are taken back whatever their age or
   * window, until within it. A window that later sends words for one is refused and offered its text back.
   */
  #capHeld(): void {
    const keep = this.#keep;
    if (!keep?.skeletonCount) return;
    const over = keep.heldStructs() - this.#limits.heldStructCap;
    if (over > 0) keep.takeBack(over);
  }

  #noteLimit(store: DocStore, update: Uint8Array, structs: readonly (Y.Item | Y.GC | Y.Skip)[]): DocLimit | null {
    // The limits leave kept blocks out (#size); what they hold is bounded on its own (T9.57).
    this.#capHeld();
    // The defaults keepLeanKeys would write back after it are counted with it: a struct and some bytes each.
    const repairs = predictRepairs(this.document, update, serverLeanDefaults());
    if (repairs.count > this.#limits.repairsPerFrame) return 'structure';
    const before = this.#size();
    const after = this.#sizeAfter(before, update);
    // A kept block the frame brings back counts in full again (T9.57).
    after.size.structs += repairs.count + (this.#keep?.revivedBy(structs) ?? 0);
    const limit = this.#limitMet(before, after.size, after.headroom);
    if (limit || (after.deletes && !repairs.count)) return limit;
    return this.#overCap(store, update, repairs.bytes) ? 'state' : null;
  }

  /**
   * Which limit a server write (an import's diff, a copy's state, a restore's diff) would pass, with the payloads it
   * writes, or null: a new payload counts whole, a stored one by what its update adds to it.
   */
  #serverWriteLimit(before: NoteSize, after: NoteSize, payloads: [string, Uint8Array][], headroom = false): DocLimit | null {
    for (const [id, payload] of payloads) {
      // A stored payload's update (a restore's) counts by what it adds to it; #sizeAfter counted one the note names anew.
      if (this.#payloads?.has(id)) {
        const growth = growthOf(this.#payloads.doc(id), payload, 'all');
        after.chars += growth.chars;
        after.structs += growth.structs;
        continue;
      }
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, payload);
        const size = payloadSize(doc);
        after.chars += size.chars;
        after.structs += size.structs;
      } finally {
        doc.destroy();
      }
    }
    return this.#limitMet(before, after, headroom);
  }

  #connected(): boolean {
    return !this.#all()[Symbol.iterator]().next().done;
  }

  /**
   * A payload's frame (A§10.10): through the same role, rate and size gates as the note's, classified against its own
   * doc. A step 1 is answered only while the payload is served. A write to a withheld payload is accepted only from
   * one of its readers, or for a new id the connection is minting; each connection writes a bounded number of withheld
   * ids and each principal a bounded number of withheld bytes, so nobody can crowd out another's withheld payloads.
   * Acks carry vectors built from the acked frames alone, so they reveal nothing the client did not send.
   */
  #payloadFrame(connection: Connection, attachment: Attachment, store: DocStore, payloads: PayloadStore, frame: PayloadFrame): void {
    const { id, step, data } = frame;
    try {
      if (step === PAYLOAD_STEP1) {
        if (!payloads.served(id)) return;
        if (!this.#mayAnswer(connection, attachment, id, payloads.bytesOf(id), data, () => payloads.doc(id))) return;
        send(connection, encodePayloadFrame(id, PAYLOAD_STEP2, Y.encodeStateAsUpdate(payloads.doc(id), data)));
        payloads.addReaders(id, [attachment.principalId]);
        return;
      }
      // An id the store has never seen stays unloaded unless the frame writes to it.
      const known = payloads.has(id);
      const withheld = !payloads.served(id);
      // Every write to a withheld payload by someone who cannot read it is refused, whatever it carries, so neither an
      // ack nor a refusal tells them which of its clocks the server holds.
      if (known && withheld && !payloads.isReader(id, attachment.principalId)) {
        this.#refused(connection, attachment, () => 'state');
        return;
      }
      // A leased client id writes a payload only inside a record (A§5.1 step 4), as in the body.
      const target = known ? payloads.doc(id) : (unknownPayload ??= new Y.Doc());
      const leased = () => !!this.#ingest?.namesLease(data, target);
      const budget = roleAtLeast(attachment.role, 'editor') ? Infinity : data.byteLength * CLASSIFY_BUDGET_PER_BYTE + 1024;
      const { changes, exhausted, missing, deletes } = classifySync(target, data, undefined, budget);
      // Only an editor may write a payload, so a sub-editor's frame past its budget meets the role refusal.
      if (!changes && !exhausted) {
        // An editor's resend of what is already stored: acked, since the ack that covered it may have been lost.
        if (roleAtLeast(attachment.role, 'editor')) this.#acks.schedule(connection, deletes, id, coverage(target, data));
        return;
      }
      const overCap = (): DocLimit | null => {
        if (withheld) {
          if (!this.#mayWriteWithheld(connection, payloads, id)) return 'state';
          if (payloads.withheldBy(attachment.principalId) + data.byteLength > this.#limits.withheldBytesPerIdentity) return 'state';
        }
        const growth = growthOf(target, data, 'all');
        // A payload the note names counts toward its text and structure; a withheld one only once something names it.
        // A write of only deletions has the structure headroom, as the note's does.
        if (payloads.named(id)) {
          const before = this.#size();
          const limit = this.#limitMet(before, { chars: before.chars + growth.chars, structs: before.structs + growth.structs }, !growth.inserts);
          if (limit) return limit;
        }
        // One that only deletes adds no bytes to speak of, so a note stored past the byte cap can shrink.
        if (!growth.inserts) return null;
        return this.#payloadOverCap(store, payloads, id, payloads.doc(id), data) ? 'state' : null;
      };
      if (this.#refused(connection, attachment, overCap, missing, undefined, leased)) return;
      payloads.addReaders(id, [attachment.principalId]);
      if (!payloads.applyFrame(id, data, connection)) {
        this.#refuse(connection, 'unresolved', CLOSE.writeRefused);
        return;
      }
      this.#acks.schedule(connection, deletes, id, coverage(payloads.doc(id), data));
    } catch {
      // A frame that does not decode is dropped like an unknown one.
    }
  }

  /**
   * Counts `id` among the connection's withheld ids, unless that would pass the bound; served ones no longer count.
   * The ids live in the socket's attachment too, so a hibernated socket resumes with its count (B035).
   */
  #mayWriteWithheld(connection: Connection, payloads: PayloadStore, id: string): boolean {
    let ids = this.#withheldWrites.get(connection);
    if (!ids) this.#withheldWrites.set(connection, (ids = new Map((attachmentOf(connection)?.withheld ?? []).map((key): [string, string | null] => [key, null]))));
    const key = withheldKey(id);
    if (ids.has(key)) {
      ids.set(key, id);
      return true;
    }
    let pruned = false;
    if (ids.size >= this.#limits.withheldIdsPerConnection) {
      // Keys hydrated after a wake carry no id: the stored payloads' digests name them.
      const unknown = [...ids.values()].includes(null);
      const stored = unknown ? new Map([...payloads.ids()].map((other): [string, string] => [withheldKey(other), other])) : null;
      for (const [held, heldId] of ids) {
        const known = heldId ?? stored?.get(held);
        if (known !== undefined && payloads.served(known)) {
          ids.delete(held);
          pruned = true;
        }
      }
    }
    const admitted = ids.size < this.#limits.withheldIdsPerConnection;
    if (admitted) ids.set(key, id);
    if (admitted || pruned) {
      const attachment = attachmentOf(connection);
      if (attachment) attach(connection, { ...attachment, withheld: [...ids.keys()] });
    }
    return admitted;
  }

  /** A served payload's update to every socket but the one it came from; each recipient becomes one of its readers. */
  #broadcastPayload(id: string, update: Uint8Array, origin: unknown): void {
    const frame = encodePayloadFrame(id, PAYLOAD_UPDATE, update);
    const readers: string[] = [];
    for (const connection of this.getConnections()) {
      if (connection === origin) continue;
      send(connection, frame);
      const principal = attachmentOf(connection)?.principalId;
      if (principal) readers.push(principal);
    }
    this.#payloads?.addReaders(id, readers);
  }

  /**
   * True when the write was refused and the socket closed; a refusal is never silent. `missing`: the frame needs a
   * clock the doc lacks, which Yjs would hold pending, uncounted, and integrate under a later sender's transaction.
   */
  #refused(
    connection: Connection, attachment: Attachment, overCap: () => DocLimit | null, missing = false, guarded?: () => boolean, leased?: () => boolean,
  ): boolean {
    // Suggesters never write the body: their changes travel as suggestion records (docs/design/suggestions.md I1).
    // The role decides, never the frame's contents.
    if (!roleAtLeast(attachment.role, 'editor')) {
      this.#refuse(connection, 'role', CLOSE.revoked);
      this.#countRefusal(attachment.principalId);
      return true;
    }
    if (!this.#rate.allow(connection)) {
      // Transient: the client keeps its Y.Doc and its next step 2 re-delivers everything.
      connection.close(CLOSE.writeRate, 'write rate');
      return true;
    }
    // A guard violation is refused 4409 even when it also needs a clock the doc lacks (comments.md §3).
    if (guarded?.()) return this.#refuse(connection, 'protected-type', CLOSE.writeRefused);
    if (leased?.()) {
      this.#refuse(connection, 'protected-type', CLOSE.writeRefused);
      this.#countRefusal(attachment.principalId);
      return true;
    }
    if (missing) {
      // Transient too: a reconnect's step 2 carries whatever the frame depended on.
      connection.close(CLOSE.writeRate, 'missing dependency');
      return true;
    }
    const limit = overCap();
    if (limit) return this.#refuse(connection, 'doc-cap', CLOSE.writeRefused, limit);
    return false;
  }

  #coolingDown(principalId: string): boolean {
    return this.#cooldowns?.coolingDown(principalId) ?? false;
  }

  /** `SUGGEST_LIMITS.refusals.max` refusals a window: every socket of the principal closes 4429 a while. */
  #countRefusal(principalId: string): void {
    if (!this.#cooldowns?.count(principalId)) return;
    for (const connection of this.#all()) {
      if (attachmentOf(connection)?.principalId === principalId) connection.close(CLOSE.connectionLimit, SUGGEST_COOLDOWN_REASON);
    }
  }

  #refuse(connection: Connection, reason: WriteRefusalReason, code: number, limit: DocLimit = 'state'): true {
    // `limit` is additive: a client from before it reads the bytes notice.
    const event: ServerEvent = limit === 'state' ? { t: 'write-refused', reason } : { t: 'write-refused', reason, limit };
    // What the note already took from this socket is acked before the refusal, as before a delete (T9.58d): the window
    // offers back only what was not saved, so pasting it back never doubles words that were.
    this.#acks.flush(connection);
    this.sendCustomMessage(connection, JSON.stringify(event));
    connection.close(code, `write-refused: ${reason}`);
    return true;
  }

  #ack(connection: Connection, deletes: DeleteSet, payloads: Map<string, { sv: Map<number, number>; deletes: DeleteSet }>): void {
    const event: Extract<ServerEvent, { t: 'ack' }> = {
      t: 'ack',
      sv: bytesToBase64(Y.encodeStateVector(this.document)),
      ds: bytesToBase64(Y.encodeSnapshot(Y.createSnapshot(deletes, new Map()))),
    };
    const payloadBytes = this.#payloads?.totalBytes ?? 0;
    if (payloadBytes > 0) event.pb = payloadBytes;
    if (payloads.size) {
      // Own keys whatever the ids: an id such as `__proto__` would set a plain object's prototype and leave the JSON.
      event.p = Object.fromEntries([...payloads].map(([id, covered]): [string, PayloadAck] => [id, {
        sv: bytesToBase64(Y.encodeStateVector(covered.sv)),
        ds: bytesToBase64(Y.encodeSnapshot(Y.createSnapshot(covered.deletes, new Map()))),
      }]));
    }
    // sendCustomMessage skips a socket that has closed.
    this.sendCustomMessage(connection, JSON.stringify(event));
  }
}

/**
 * The payloads an update leaves no element naming: every live element naming one is among those it deletes or
 * unnames (`dropped`), and it names none of them anew.
 */
function lostNames(payloads: PayloadStore, dropped: Set<Y.XmlElement>, named: Set<string>): string[] {
  const ids = new Set<string>();
  for (const element of dropped) {
    const id: unknown = element.getAttribute('__regId');
    if (typeof id === 'string' && !named.has(id)) ids.add(id);
  }
  return [...ids].filter((id) => {
    const live = payloads.names.live.get(id);
    return !!live?.size && [...live].every((element) => dropped.has(element));
  });
}
