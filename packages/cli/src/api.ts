// The REST client (A§17). Every call carries the agent key or the device-flow session as a bearer, never a cookie,
// so the origin gate passes it (A§18). Content is read as raw bytes: nothing here decodes, trims or appends.
// No request follows a redirect: a 3xx is an error, so a credential is only ever sent to the configured server.
import { MARKDOWN_MAX_BYTES } from '@moss-multi/protocol/limits';
import { LIMIT_WORDS, type MossFiles, type PushLimit, type PushRequest, type PushResponse } from '@moss-multi/protocol/push';
import { CliError, NOT_SIGNED_IN } from './errors.ts';

export interface DocRow {
  id: string;
  title: string;
  filename: string;
  folderId: string;
  vaultId: string | null;
  role: string;
  updatedAt: number;
  /** When the doc was created (absent from a server that predates it). */
  createdAt?: number;
  /** When a comment on it last changed; absent when none has, or from a server that predates it. */
  commentsAt?: number;
}

export interface VaultRow {
  id: string;
  name: string;
  role: string;
  owned: boolean;
}

export interface VersionRow {
  id: string;
  kind: string;
  name: string | null;
  createdAt: number;
  title: string;
}

export interface CommentRow {
  id: string;
  parentId: string | null;
  author: { id: string; name: string; type: 'user' | 'agent' };
  text: string;
  quote: string | null;
  status: 'anchored' | 'orphaned' | null;
  resolved: boolean;
  createdAt: number;
  /** A root on a picture: its source and alt text as they are now. */
  /** Which copy it is, when the note holds several: copy `copy` of `copies` in reading order. */
  picture?: { src: string; alt: string; copy?: number; copies?: number };
  /** The part of the picture it covers, in 0 to 1 from its top-left; absent on a whole-picture comment. */
  area?: { x: number; y: number; w: number; h: number };
  /** The picture was replaced after the area was drawn. */
  pictureChanged?: boolean;
  /** A root on a picture: its name when it was commented on, kept once the comment is detached. */
  pictureLabel?: string;
}

export interface SuggestionRow {
  id: string;
  author: { id: string; name: string };
  status: string;
  source: string;
  createdAt: number;
  updatedAt: number;
  outdated: boolean;
}

export interface Me {
  type: 'user' | 'agent';
  id: string;
  name: string;
  email?: string;
}

export interface ApiOptions {
  serverUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
  /**
   * Stops the client (`watch` on Ctrl+C): a read in flight is aborted and none starts after it. A write is never
   * aborted once sent, so its answer can be recorded; nor is a read marked `finish`, which records one.
   */
  signal?: AbortSignal;
  /** Waits before an upload the server's rate refused is sent again; it ends early once `signal` aborts. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** How often an upload the rate refused is sent again (UPLOAD_RATE_RETRIES); 0 for a caller that waits itself. */
  uploadRetries?: number;
}

/** Uploads past the per-minute rate wait for the server's Retry-After and go again, so a board of many pictures lands
 * in one run. */
export const UPLOAD_RATE_RETRIES = 3;

export type Api = ReturnType<typeof createApi>;

function messageOf(text: string): string | null {
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown };
    const message = typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : null;
    // Kept as sent (`sync --json` reports it); human output escapes it where it is printed.
    return message;
  } catch {
    return null;
  }
}

const LIMITS = new Set<string>(['text', 'structure', 'state', 'markdown']);

/** The words for a 413: the note limit a write met (A§5.1), else the server's own message. */
function tooLargeWords(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: unknown; limit?: unknown; message?: unknown };
    if (typeof body.limit === 'string' && LIMITS.has(body.limit)) return `too large: ${LIMIT_WORDS[body.limit as PushLimit]}`;
    if (body.error === 'doc-cap') return `too large: ${LIMIT_WORDS.state}`;
    if (typeof body.message === 'string') return `too large: ${body.message}`;
  } catch {
    // Not JSON: the bare words below.
  }
  return 'too large';
}

/** What a refused push says: the limit it met, in plain words, or the server's reason. */
export function pushRefusal(response: Exclude<PushResponse, { ok: true }>): string {
  if (response.reason === 'too-large') return `too large: ${LIMIT_WORDS[response.limit && LIMITS.has(response.limit) ? response.limit : 'state']}`;
  if (response.reason === 'push-unverified' || response.reason === 'suggest-refused') return response.message;
  return response.reason;
}

const encoder = new TextEncoder();
/** Markdown past the bound a push or create may carry is refused here, before it is sent. */
const overMarkdown = (text: string | undefined): boolean => text !== undefined && encoder.encode(text).byteLength > MARKDOWN_MAX_BYTES;

/** A refused request as a CliError with exit code 1; `what` names the thing asked for in a 404. */
export async function refusal(response: Response, what = 'that doc', read?: string): Promise<CliError> {
  const status = response.status;
  if (status === 401) return new CliError(1, NOT_SIGNED_IN, status);
  if (status === 404) return new CliError(1, `not found: ${what} does not exist or you can't open it`, status);
  if (status === 429) {
    const after = response.headers.get('retry-after');
    const error = new CliError(1, `rate limited${after ? `: try again in ${after} s` : ''}`, status);
    if (after && Number(after) >= 0) error.retryAfterSec = Number(after);
    return error;
  }
  const text = read ?? (await response.text().catch(() => ''));
  if (status === 413) return new CliError(1, tooLargeWords(text), status);
  const message = messageOf(text);
  if (status === 403) return new CliError(1, `forbidden${message && message !== 'forbidden' ? `: ${message}` : ''}`, status);
  return new CliError(1, `the server refused the request (HTTP ${status})${message ? `: ${message}` : ''}`, status);
}

/** `fetch` with redirects refused: a 3xx answer (or an opaque redirect) becomes an error naming where it pointed. */
export async function fetchNoRedirect(fetchImpl: typeof fetch, url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetchImpl(url, { ...init, redirect: 'manual' });
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    const location = response.headers.get('location');
    let where = 'elsewhere';
    try {
      if (location) where = new URL(location, url).origin === new URL(url).origin ? new URL(location, url).pathname : new URL(location, url).origin;
    } catch {
      // An unparseable Location still refuses.
    }
    throw new CliError(1, `the server answered with a redirect (HTTP ${response.status}) to ${where}; moss-multi does not follow redirects, so set MOSS_MULTI_SERVER to the address it should use`);
  }
  return response;
}

/** Waits `ms`, or until `signal` aborts. */
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
  if (signal?.aborted) return done();
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    done();
  };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener('abort', finish, { once: true });
});

export function createApi(options: ApiOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.serverUrl;

  async function call(path: string, init: RequestInit = {}, finish = false): Promise<Response> {
    const read = (init.method ?? 'GET') === 'GET' || init.method === 'HEAD';
    const stoppable = read && !finish && options.signal ? { signal: options.signal } : {};
    const headers = new Headers(init.headers);
    if (options.token) headers.set('authorization', `Bearer ${options.token}`);
    if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
    try {
      return await fetchNoRedirect(fetchImpl, `${base}${path}`, { ...init, ...stoppable, headers });
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError(1, `cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function json<T>(path: string, init: RequestInit = {}, what?: string): Promise<T> {
    const response = await call(path, init);
    if (!response.ok) throw await refusal(response, what);
    return (await response.json()) as T;
  }

  const doc = (id: string) => `/api/docs/${encodeURIComponent(id)}`;
  const body = (value: unknown) => JSON.stringify(value);

  return {
    serverUrl: base,
    me: async () => (await json<{ principal: Me }>('/api/me')).principal,
    listDocs: async () => (await json<{ docs: DocRow[] }>('/api/docs')).docs,
    /** The docs whose content changed since `since` (every doc when null), and the value to send next. */
    listDocsSince: async (since: number | null) => {
      const listed = await json<{ docs: DocRow[]; next?: unknown }>(since === null ? '/api/docs' : `/api/docs?changedSince=${Math.max(0, Math.floor(since))}`);
      if (typeof listed.next !== 'number') throw new CliError(1, 'the server does not list docs changed since a time; update it');
      return { docs: listed.docs, next: listed.next };
    },
    /** One doc's row: its title and when its copy was made, read live. */
    docRow: async (id: string) => (await json<{ doc: DocRow }>(doc(id))).doc,
    listVaults: async () => (await json<{ vaults: VaultRow[] }>('/api/vaults')).vaults,
    /** The doc's markdown file, byte for byte; `finish`: the read records a write already made, so it is never aborted. */
    content: async (id: string, finish = false): Promise<Uint8Array> => {
      const response = await call(`${doc(id)}/content`, {}, finish);
      if (!response.ok) throw await refusal(response);
      return new Uint8Array(await response.arrayBuffer());
    },
    /**
     * `titleLine`: a leading `# Title` line is the title (moss interchange); `comments`: moss's comments.json. The
     * answer's `content` is the created revision's export (absent from a server that predates it).
     */
    create: async (input: { id?: string; opId?: string; title?: string; markdown?: string; folderId?: string; titleLine?: boolean; comments?: Record<string, unknown> }) => {
      if (overMarkdown(input.markdown)) throw new CliError(1, `too large: ${LIMIT_WORDS.markdown}`, 413);
      const created = await json<{ doc: { id: string; title: string; filename: string; folderId: string }; content?: unknown; replayed?: unknown }>('/api/docs', { method: 'POST', body: body(input) }, 'that folder');
      return { doc: created.doc, content: typeof created.content === 'string' ? created.content : undefined, replayed: created.replayed === true };
    },
    rename: async (id: string, title: string) =>
      (await json<{ doc: { id: string; title: string } }>(doc(id), { method: 'PATCH', body: body({ title }) })).doc,
    trash: async (id: string) => {
      const response = await call(doc(id), { method: 'DELETE' });
      if (!response.ok) throw await refusal(response);
      return (await response.json()) as { doc: { id: string } };
    },
    /** A push answers a PushResponse even when it refuses; anything else is an error. */
    /** `opId`: sent again under it, a push that landed is answered as it was and lands nothing more. */
    push: async (id: string, request: PushRequest & { opId?: string }): Promise<PushResponse> => {
      if (overMarkdown(request.newText)) return { ok: false, reason: 'too-large', limit: 'markdown' };
      const response = await call(`${doc(id)}/push`, { method: 'POST', body: body(request) });
      const text = await response.text();
      try {
        const parsed = JSON.parse(text) as PushResponse & { ok?: unknown };
        if (typeof parsed.ok === 'boolean') {
          const after = response.headers.get('retry-after');
          return !parsed.ok && parsed.reason === 'rate-limited' && after ? { ...parsed, retryAfterSec: Number(after) } : parsed;
        }
      } catch {
        // Not a push answer: map the status below.
      }
      throw await refusal(response, 'that doc', text);
    },
    /** The note in moss's own files (comments.md §13): marked text, comments.json, and the clean export. */
    moss: async (id: string): Promise<MossFiles> => json<MossFiles>(`${doc(id)}/moss`),
    /** The sha256 of the doc's media file `name` (its ETag), or null when the doc has none by that name. */
    assetHash: async (id: string, name: string): Promise<string | null> => {
      const response = await call(`${doc(id)}/assets/${encodeURIComponent(name)}`, { method: 'HEAD' });
      if (response.status === 404) return null;
      if (!response.ok) throw await refusal(response, `assets/${name}`, '');
      return /^"([0-9a-f]{64})"$/.exec(response.headers.get('etag') ?? '')?.[1] ?? '';
    },
    /** The doc's media file `name`, byte for byte. */
    asset: async (id: string, name: string): Promise<Uint8Array> => {
      const response = await call(`${doc(id)}/assets/${encodeURIComponent(name)}`);
      if (!response.ok) throw await refusal(response, `assets/${name}`);
      return new Uint8Array(await response.arrayBuffer());
    },
    /** Uploads `bytes` into the doc as `name`; answers the name the doc stores them under, which may differ. */
    uploadAsset: async (id: string, name: string, bytes: Uint8Array, contentType: string): Promise<string> => {
      const send = () => call(`${doc(id)}/assets?filename=${encodeURIComponent(name)}`, { method: 'POST', body: bytes as NonNullable<RequestInit['body']>, headers: { 'content-type': contentType } });
      let response = await send();
      for (let attempt = 0; response.status === 429 && attempt < (options.uploadRetries ?? UPLOAD_RATE_RETRIES) && !options.signal?.aborted; attempt += 1) {
        const seconds = Number(response.headers.get('retry-after'));
        await response.body?.cancel().catch(() => undefined);
        await (options.wait ?? sleep)(Math.min(60, Math.max(1, Number.isFinite(seconds) && seconds > 0 ? seconds : 60)) * 1000, options.signal);
        // Stopped during the wait (Ctrl+C): nothing more is sent.
        if (options.signal?.aborted) throw new CliError(1, 'stopped');
        response = await send();
      }
      const text = await response.text();
      if (!response.ok) {
        const message = messageOf(text);
        // The server's own words for what it refused (size, type, quota, rate), past the generic mapping.
        if (response.status === 429) {
          const limited = await refusal(response, 'that doc', text);
          throw message ? Object.assign(new CliError(1, message, 429), { retryAfterSec: limited.retryAfterSec }) : limited;
        }
        if (message && ![401, 404].includes(response.status) && message !== 'forbidden') throw new CliError(1, message, response.status);
        throw await refusal(response, 'that doc', text);
      }
      const answer = JSON.parse(text) as { filename?: unknown };
      if (typeof answer.filename !== 'string') throw new CliError(1, 'the server answered the upload without a file name');
      return answer.filename;
    },
    /** The file's server form: what a note created from `markdown` would export (`titleLine`: moss interchange). */
    convert: async (markdown: string, titleLine: boolean): Promise<string> => {
      if (overMarkdown(markdown)) throw new CliError(1, `too large: ${LIMIT_WORDS.markdown}`, 413);
      return (await json<{ content: string }>('/api/convert', { method: 'POST', body: body({ markdown, titleLine }) })).content;
    },
    /** Withdraws the caller's own open suggestion. */
    withdrawSuggestion: async (id: string, sid: string) =>
      (await json<{ suggestion: { id: string; status: string } }>(`${doc(id)}/suggestions/${encodeURIComponent(sid)}/withdraw`, { method: 'POST', body: '{}' })).suggestion,
    resolveComment: async (id: string, cid: string, resolved = true) =>
      (await json<{ comment: { id: string; resolved: boolean } }>(`${doc(id)}/comments/${encodeURIComponent(cid)}/resolve`, { method: 'POST', body: body({ resolved }) })).comment,
    versions: async (id: string) => (await json<{ versions: VersionRow[] }>(`${doc(id)}/versions`)).versions,
    snapshot: async (id: string, name: string) =>
      (await json<{ version: VersionRow }>(`${doc(id)}/versions`, { method: 'POST', body: body({ name }) })).version,
    comment: async (id: string, input: {
      id: string; text: string; parentId?: string; anchor?: { quote: string } | { kind: 'block'; picture: string };
      area?: { x: number; y: number; w: number; h: number };
    }) =>
      (await json<{ comment: { id: string; quote: string | null } }>(`${doc(id)}/comments`, { method: 'POST', body: body(input) })).comment,
    comments: async (id: string) => (await json<{ comments: CommentRow[] }>(`${doc(id)}/comments`)).comments,
    suggestions: async (id: string) => (await json<{ suggestions: SuggestionRow[] }>(`${doc(id)}/suggestions`)).suggestions,
    share: async (id: string, input: { email: string; role: string } | { agentId: string; role: string }) =>
      json<{ shared?: { email?: unknown; role?: unknown } }>(`${doc(id)}/members`, { method: 'POST', body: body(input) }),
    /** The doc's open invites with their copyable links (owners only). */
    invites: async (id: string) => (await json<{ invites: { email: string; role: string; url: string }[] }>(`${doc(id)}/invites`)).invites,
    /** The auth routes refuse an unsafe request without an Origin; the server's own origin is the one they accept. */
    signOut: async (): Promise<boolean> =>
      (await call('/api/auth/sign-out', { method: 'POST', body: '{}', headers: { origin: new URL(base).origin } })).ok,
  };
}
