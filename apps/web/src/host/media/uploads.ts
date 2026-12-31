// The web `images` namespace (A§9 images; A§16): moss's drop, paste and "/media → From computer" upload the file's
// bytes to its note's asset route, and moss's cross-note paste copies on the server. Moss only logs a failed upload,
// so every refusal is announced first, in the server's own sentence (A§0 #2: never dropped silently).
import { MEDIA_TYPES, mediaTypeOf } from '@moss-multi/protocol/media';
import { AnnouncedRefusal, announceRefusal } from '../refusal.ts';
import { pastedShareOf } from './pasted-shares.ts';
import { takePicked } from './pick-slots.ts';
import { shareToken, webAssetUrl } from './web-asset-url.ts';

/** moss's ImageSaveResult. */
export interface SavedMedia {
  relativePath: string;
  absolutePath: string;
  filename: string;
}

export interface UploadDeps {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** The browser's file chooser; resolves `[]` when it is dismissed. */
  chooseFiles: (accept: string) => Promise<File[]>;
  /** The page's share link, which a link editor's uploads carry as the doc socket does. */
  share?: () => string | null;
  /** Waits before an upload the server's rate refused is sent again; rejects once `signal` aborts. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** moss's ImageSaveInput, and what the web adds to it: the pasted file itself, sent as it is (moss's `data` is then
 * unread), and a signal that stops the upload, also while it waits to be sent again. */
export interface SaveInput {
  data: string;
  filename: string;
  mimeType: string;
  noteId?: string;
  file?: Blob;
  signal?: AbortSignal;
}

/** A pasted file to save as the picker's files are, its own bytes with no base64 round trip. */
export const pastedFileInput = (file: File, filename: string, noteId: string, signal?: AbortSignal): SaveInput =>
  withSignal({ data: '', file, filename, mimeType: file.type, noteId }, signal);

/** `input`, stopped once `signal` aborts. */
export const withSignal = <T extends object>(input: T, signal?: AbortSignal): T => (signal ? { ...input, signal } : input);

/** Uploads past the per-minute rate wait for the server's Retry-After and go again, so a large drop lands whole. */
export const RATE_RETRIES = 3;
export const retryAfterMs = (response: Response): number => {
  const seconds = Number(response.headers.get('retry-after'));
  return Math.min(60, Math.max(1, Number.isFinite(seconds) && seconds > 0 ? seconds : 60)) * 1000;
};
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((done, fail) => {
  const stop = () => {
    clearTimeout(timer);
    fail(signal!.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', stop);
    done();
  }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

export const MEDIA_ACCEPT = Object.keys(MEDIA_TYPES).map((extension) => `.${extension}`).join(',');

const REFUSALS: Record<number, string> = {
  403: 'You can view this note but not add media to it.',
  404: 'This note is no longer available, so the file wasn’t added.',
  413: 'That file is too large to upload.',
  415: 'Only images (png, jpg, gif, webp, svg) and video (mp4, webm, mov) can be uploaded.',
};
const UPLOAD_FAILED = 'The file couldn’t be uploaded. Try again.';
const NO_NOTE = 'Open a note before adding media.';

/** The refusal's sentence, and its code when the server gives one. */
async function refusalOf(response: Response): Promise<{ sentence: string; code?: string }> {
  try {
    const body = (await response.json()) as { message?: unknown; error?: unknown };
    const code = typeof body.error === 'string' ? body.error : undefined;
    if (typeof body.message === 'string' && body.message.trim()) return { sentence: body.message.trim(), code };
  } catch {
    // not JSON: the status says it
  }
  return { sentence: REFUSALS[response.status] ?? UPLOAD_FAILED };
}

/** A pasted screenshot can arrive named `image` or `Screenshot`; its type names the extension the server needs. */
export function uploadName(filename: string, mimeType: string): string {
  if (mediaTypeOf(filename)) return filename;
  const extension = Object.entries(MEDIA_TYPES).find(([, type]) => type.contentType === mimeType)?.[0];
  return extension ? `${filename || 'media'}.${extension}` : filename;
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createImagesApi({ request, chooseFiles, share = shareToken, wait = pause }: UploadDeps) {
  const assetPath = (noteId: string) => `/api/docs/${encodeURIComponent(noteId)}/assets`;
  const withShare = (query: URLSearchParams) => {
    const token = share();
    if (token) query.set('share', token);
    const search = query.toString();
    return search ? `?${search}` : '';
  };
  const saved = async (noteId: string, response: Response): Promise<SavedMedia> => {
    if (!response.ok) {
      const { sentence, code } = await refusalOf(response);
      throw Object.assign(announceRefusal(sentence), { status: response.status, code });
    }
    let body: { relativePath: string; filename: string };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      // An answer cut off while it is read is a failed upload of this file alone.
      throw announceRefusal(UPLOAD_FAILED);
    }
    const { relativePath, filename } = body;
    return { relativePath, absolutePath: webAssetUrl(noteId, filename), filename };
  };
  const send = async (path: string, init: RequestInit): Promise<Response> => {
    try {
      return await request(path, init);
    } catch (error) {
      // Stopped on purpose (she left the note): nothing to announce.
      if (init.signal?.aborted) throw init.signal.reason ?? error;
      throw announceRefusal(UPLOAD_FAILED);
    }
  };

  const upload = async (noteId: string | undefined, filename: string, mimeType: string, body: BodyInit, signal?: AbortSignal): Promise<SavedMedia> => {
    if (!noteId) throw announceRefusal(NO_NOTE);
    const name = uploadName(filename, mimeType);
    const contentType = mediaTypeOf(name)?.contentType ?? mimeType;
    const query = withShare(new URLSearchParams({ filename: name }));
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      const response = await send(`${assetPath(noteId)}${query}`, withSignal({ method: 'POST', headers: { 'content-type': contentType }, body }, signal));
      if (response.status !== 429 || attempt >= RATE_RETRIES) return saved(noteId, response);
      await wait(retryAfterMs(response), signal);
    }
  };

  return {
    save: (input: SaveInput) =>
      upload(input.noteId, input.filename, input.mimeType, input.file ?? decodeBase64(input.data), input.signal),
    /** Each chosen file uploads in turn; one refused file is announced and the rest still land. */
    pick: async (input: { noteId?: string } = {}): Promise<SavedMedia[]> => {
      // Taken now, before the picker opens: a pick made while this one uploads has its own.
      const picked = takePicked();
      const signal = picked?.signal;
      const results: SavedMedia[] = [];
      const files = await chooseFiles(MEDIA_ACCEPT);
      await picked?.keep?.(files);
      for (const file of files) {
        // She left the note: the rest are not sent.
        if (signal?.aborted) break;
        try {
          const saved = await upload(input.noteId, file.name, file.type, file, signal);
          results.push(saved);
          picked?.(saved);
        } catch (error) {
          if (signal?.aborted) break;
          if (!(error instanceof AnnouncedRefusal)) throw error;
          picked?.(null, error);
        }
      }
      return results;
    },
    /**
     * A pasted remote image stored as the note's own media, fetched by the server through its SSRF guard (A§18).
     * moss keeps the remote URL when this fails, so a refusal is not announced.
     */
    persistUrl: async (input: { noteId: string; url: string; filename?: string }): Promise<SavedMedia> => {
      const body = JSON.stringify({ url: input.url, ...(input.filename ? { filename: input.filename } : {}) });
      const response = await request(`${assetPath(input.noteId)}/from-url${withShare(new URLSearchParams())}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      if (!response.ok) throw new Error((await refusalOf(response)).sentence);
      const { relativePath, filename } = (await response.json()) as { relativePath: string; filename: string };
      return { relativePath, absolutePath: webAssetUrl(input.noteId, filename), filename };
    },
    /** The page's link opens the destination; the link the pasted URL carried, if any, opens only the source. */
    copyFromNoteAsset: async (input: { sourceNoteId: string; sourceRelativePath: string; destinationNoteId: string }): Promise<SavedMedia> => {
      const sourceShare = pastedShareOf(input.sourceNoteId, input.sourceRelativePath);
      const body = JSON.stringify({ sourceNoteId: input.sourceNoteId, sourceRelativePath: input.sourceRelativePath, ...(sourceShare ? { sourceShare } : {}) });
      const response = await send(`${assetPath(input.destinationNoteId)}/copy${withShare(new URLSearchParams())}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      return saved(input.destinationNoteId, response);
    },
  };
}

/** The browser's chooser: a detached `<input type=file multiple>`, clicked inside the user's gesture. */
export function chooseFilesInBrowser(accept: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = true;
    input.hidden = true;
    const done = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done([...(input.files ?? [])]), { once: true });
    input.addEventListener('cancel', () => done([]), { once: true });
    document.body.appendChild(input);
    input.click();
  });
}
