// Per-doc limits (A§5.1, A§18; P:Tech "1.02 million characters per note, 50 connections").

/**
 * The product limit (owner ruling 2026-10-28, Google Docs' "up to 1.02 million characters"): the characters of text a
 * note holds, as JavaScript string length (UTF-16 code units), over every text run of its body and the text of every
 * payload it names (code, HTML, formula). Not markdown bytes, not markup.
 */
export const TEXT_CHAR_CAP = 1_020_000;

/**
 * The structure guard (owner ruling 2026-12-06): the Yjs structs a note's doc and its named payload docs hold, live,
 * deleted and collected alike, so edit history counts too. At this cap a note in any shape creates, wakes, saves,
 * exports, previews and accepts a suggestion, saves a version, restores and takes a push under the `memory` job's
 * 86.4 MB phase limit, on the layers that have those actions. About 10,000 one-line paragraphs (5 structs each,
 * A§10.11), 8,300 list items (6), 3,100 two-column table rows (16) or 670,000 characters of mixed markdown. It replaces
 * 165,000, where the `memory` job measured those heavier actions to need 153 to 274 MB.
 */
export const STRUCT_CAP = 50_000;

/**
 * How far past STRUCT_CAP a write that adds no text or block may take a note: one of only deletions (each split of a
 * run is a struct) or of only formats and properties. 5% of the cap, which the `memory` job holds at 96 MB a phase and
 * 64 MB at rest, the budget's margin. A deletion that adds no struct is admitted too (A§5.1).
 */
export const STRUCT_HEADROOM = STRUCT_CAP / 20;

/**
 * How far a write of only deletions may take a note that is already past STRUCT_CAP + STRUCT_HEADROOM: the structure
 * limit and headroom before T9.65 (165,000 + 8,250), where the `memory` job held every shape to 96 MB to create, wake,
 * save and export. Only a note stored before the limit was lowered can be past STRUCT_CAP + STRUCT_HEADROOM, so such a
 * note always takes deletions, and no write takes any note past what was measured to open (owner ruling 2026-12-06).
 */
export const STRUCT_DELETE_CEILING = 173_250;

/**
 * Encoded state bytes per struct, beyond its text, that a note within the caps may need: ids, origins, parents and
 * property keys and values (SP2 for the lean layout: the `memory` job's notes at the caps encode at about 20 bytes a
 * struct and holds every shape under this).
 */
export const STATE_BYTES_PER_STRUCT = 64;

/**
 * The storage bound every entry point also checks: the encoded state of the note plus every stored payload. Derived
 * with the earlier structure limit, (TEXT_CHAR_CAP x 3 + 165,000 x STATE_BYTES_PER_STRUCT) x 1.25, and kept when that
 * limit was lowered, so that no limit derived from it moves (owner ruling 2026-12-06). It is above what the caps derive,
 * so a note within them is always typeable and never meets this first.
 */
export const STATE_CAP_BYTES = 17_025_000;

/**
 * The longest markdown a create reads: room for TEXT_CHAR_CAP characters of any script and their markup. A transport
 * bound only: the note's limits are counted on what the import makes.
 */
export const MARKDOWN_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The largest frame a client sends on a doc socket (T3.S6). Larger updates go as pieces; a paste that would need a
 * larger piece (one block's text past it) is refused whole. The DocDO closes a socket with 2 MiB waiting (1013).
 */
export const CLIENT_FRAME_MAX_BYTES = 1024 * 1024;

/**
 * The DocDO answers a step 1 in frames of about this many bytes (T3.S6b): a frame of megabytes reads as silence on the
 * client for as long as it takes to arrive, and its heartbeat closes a silent socket after 12 s.
 */
export const ANSWER_PIECE_BYTES = 256 * 1024;

export const MAX_CONNECTIONS = 50;

/** Writes per connection per window; the overflow frame is not applied and the socket closes 4420. */
export const WRITE_RATE = { max: 300, windowMs: 5_000 } as const;

/**
 * Full-state answers (a step 1 for the note or a payload) per principal per doc, or per share link and client address
 * for anonymous viewers (T3.S14, T3.B25): `docs` whole states' worth at once, refilled over `windowMs`; each answer
 * costs the share of the stored state it sends. Past it a socket's latest step 1 per target waits for the refill, so a
 * reconnect is late, never unanswered, and never refills it.
 */
export const ANSWER_BUDGET = { docs: 8, windowMs: 20_000 } as const;

/** Open anonymous sockets per doc from one share link and client address; past it a socket closes 4429 (T3.B25). */
export const ANONYMOUS_SOCKETS_PER_ADDRESS = 8;

export const AWARENESS_MAX_BYTES = 8 * 1024;

/** Display names in a socket's attachment. */
export const NAME_MAX_CHARS = 80;

/** Acks to one connection coalesce over this window. */
export const ACK_COALESCE_MS = 250;

/** REST writes (a rename now, a push later) per principal per window, counted by its PrincipalDO (A§5.2); 429 past it. */
export const REST_WRITE_RATE = { max: 60, windowMs: 60_000 } as const;

/**
 * CLI pushes per acting user per window (A§5.2, A§17): an agent's pushes count against its owner, so more keys add no
 * rate, and no one else's pushes reach the bucket. Denied attempts count; 429 with retry-after past it.
 */
export const PUSH_RATE = { max: 60, windowMs: 60_000 } as const;

/**
 * Notes minted (created, imported or duplicated) per acting user per window, counted by their PrincipalDO before any
 * row or DocDO (A§5.2, A§18); an agent key counts against its owner. 429 past it. The heaviest journey mints well under
 * ten a minute per principal, and a person filing notes by hand far fewer.
 */
export const DOC_CREATE_RATE = { max: 60, windowMs: 60_000 } as const;

/**
 * Notes minted per acting user per day, on the same PrincipalDO, counting only the ones granted; 429 past it. A person
 * importing a large vault at the minute rate takes about half an hour for 2,000, which no journey or seed comes near.
 */
export const DAY_MS = 24 * 60 * 60 * 1000;
export const DOC_CREATE_DAILY = { max: 2_000, windowMs: DAY_MS } as const;

/** The longest moss comments.json sidecar a create reads beside its markdown (comments.md §13). A transport bound only. */
export const COMMENTS_SIDECAR_MAX_BYTES = 2 * 1024 * 1024;

/**
 * The largest `POST /api/docs` body: MARKDOWN_MAX_BYTES of markdown and a COMMENTS_SIDECAR_MAX_BYTES sidecar, each even
 * if JSON escapes every byte (`\u00XX`), plus the fields.
 */
export const CREATE_BODY_MAX_BYTES = (MARKDOWN_MAX_BYTES + COMMENTS_SIDECAR_MAX_BYTES) * 6 + 64 * 1024;

/**
 * Live (untrashed) notes one acting user has created, wherever they are and their agents' included; a create or
 * duplicate past it is 409 (A§18). Charged to the creator, never the vault, so a collaborator cannot fill an owner's.
 */
export const LIVE_NOTE_CAP = 10_000;

/** Folders and vaults one acting user (with their agents) creates per day, in any vault; 429 past it (A§18). */
export const FOLDER_CREATE_DAILY = 1_000;

/** Agent keys one person mints per day, revoked ones included; 429 past it (A§18). */
export const AGENT_KEY_DAILY = 50;

/** Share links one person makes per day, over every target, revoked ones included; 429 past it (A§18). */
export const SHARE_LINK_DAILY = 50;

/** Feedback messages one person sends per day; 429 past it (A§18). */
export const FEEDBACK_DAILY = 20;

/** Media uploads (and cross-note copies) per identity per window, counted by a PrincipalDO (A§16); 429 past it. A
 * signed-in holder of a link is also counted under the link and their IP, whichever account they use. */
export const UPLOAD_RATE = { max: 60, windowMs: 60_000 } as const;

/** Uploaded media bytes a vault can hold, summed over the assets uploaded into its folders; 413 past it. */
export const VAULT_MEDIA_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;

/** Server fetches of caller-supplied URLs (unfurls, remote images) per identity per window; 429 past it (A§18). */
export const REMOTE_FETCH_RATE = { max: 30, windowMs: 60_000 } as const;

/** Comment operations (create, reply, later edit, resolve, react) per principal per window, counted by its PrincipalDO; 429 past it. */
export const COMMENT_OP_RATE = { max: 60, windowMs: 60_000 } as const;

/** Suggestion accepts, rejects and withdraws per principal per window (an accept costs O(doc)); 429 past it. */
export const SUGGEST_REVIEW_RATE = { max: 30, windowMs: 60_000 } as const;

/** Suggestion previews per principal per window (O(doc) each; a panel previews each open card); 429 past it. */
export const SUGGEST_PREVIEW_RATE = { max: 120, windowMs: 60_000 } as const;

/** Named versions per principal per window (each stores a copy of the doc); 429 past it. */
export const NAMED_VERSION_RATE = { max: 10, windowMs: 60_000 } as const;

// A note's version history (A§14) is bounded per note by pruning, never by charging a person or a vault: nothing about
// versions refuses an edit. Notes are bounded per acting user (T3.S3b), so all version storage is bounded too.

/** Auto versions and restore points a note keeps; the oldest are pruned in the write that adds one. */
export const VERSION_AUTO_KEPT = 50;
export const VERSION_RESTORE_POINTS_KEPT = 20;

/** Bytes of auto versions and restore points a note keeps; past it the oldest auto versions, then restore points, go. */
export const VERSION_HISTORY_BYTES_PER_NOTE = 4 * STATE_CAP_BYTES;

/** The newest restore points, never pruned for bytes, so a restore always keeps its restore point. */
export const VERSION_RESTORE_POINTS_PROTECTED = 3;

/** How old a restore's base (the note as the restorer saw it when it opened Restore) may be; past it, refused 409. */
export const RESTORE_BASE_MAX_AGE_MS = 10 * 60_000;

/** Live named versions one person may keep on a note, and a note may keep; past either a save is refused 409, and a
 * named version is never pruned. */
export const NAMED_VERSIONS_PER_PERSON = 10;
export const NAMED_VERSIONS_PER_NOTE = 50;

/**
 * Working-view exports (the note with every open suggestion applied, O(doc) per record) one DocDO computes per window,
 * whoever asks; a read the DocDO serves from its cache is not counted. Each caller is also charged SUGGEST_PREVIEW_RATE.
 */
export const WORKING_EXPORT_DOC_RATE = { max: 120, windowMs: 60_000 } as const;

/** The longest comment text, in UTF-16 units; longer is 413 `text-too-long` (comments.md §4). */
export const COMMENT_TEXT_MAX = 10_000;

/**
 * How long a PrincipalDO remembers an ended session and a session's doc sockets (A§5.2): better-auth's default session
 * lifetime, 7 days, which no in-flight upgrade outlives.
 */
export const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The longest a doc socket stays open (A§5.1): the DocDO closes it 1013 at this age, from when its role was resolved,
 * and it reconnects and registers afresh. A day short of SESSION_MAX_MS, so the PrincipalDO never prunes a registry
 * row whose socket is still open.
 */
export const DOC_SOCKET_MAX_MS = SESSION_MAX_MS - 24 * 60 * 60 * 1000;

/**
 * While frames flow, a DocDO or PrincipalDO re-validates its sockets' access at most this long after the last frame
 * (A§8 pull validation), so a socket that sends nothing still closes once its access is gone. An idle DO stops ticking
 * and hibernates; its next frame validates first.
 */
export const ACCESS_TICK_MS = 5_000;

/**
 * The longest a DocDO or PrincipalDO waits for D1 to answer a validation (A§8, L§4.7): past it the validation fails
 * closed, and the sockets waiting on it close 1013 and reconnect.
 */
export const ACCESS_DEADLINE_MS = 5_000;

/** A JSON request body to /api or /api/auth (A§18); the Worker answers 413 past it before any handler reads it. */
export const JSON_BODY_CAP_BYTES = 1024 * 1024;
