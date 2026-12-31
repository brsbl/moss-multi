// A note's media (A§16): the `assets/<file>` its markdown references travel with it through the doc's asset routes,
// beside the note file as moss keeps them. The server binds a name in a doc to one set of bytes for good, so a file is
// uploaded under a name the doc does not hold yet, downloaded when it is missing here, and neither side is ever
// overwritten: a name the server stores under another name (another note's file holds it in the folder) moves the
// note's reference to that name, and a local file that differs from the doc's bytes for its name is reported.
// Uploads fail closed (T7.S9): a file goes up only from the note's own assets/, under a name no text the server ever
// showed in that folder could name (the workspace's folder taint store), when no other note in the folder holds or
// references it.
import { type Dirent, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { ASSET_DIR, MEDIA_CAP_BYTES, mediaFilename, mediaTypeOf } from '@moss-multi/protocol/media';
import type { Api } from './api.ts';
import { CliError } from './errors.ts';
import type { SyncResult } from './sync.ts';
import {
  confined, couldName, isWorkspace, type MediaState, mediaRefs, readConfined, readMediaRecord, sha256Hex, taintCheck, taintNames, trackedMetas, writeConfined,
  writeMediaRecord,
} from './workspace.ts';

export { type MediaRef, mediaRefs, refNames } from './workspace.ts';

/** `text` with each reference to a renamed file pointing at its new name. */
export function rewriteRefs(text: string, renames: Map<string, string>): string {
  let out = '';
  let last = 0;
  for (const ref of mediaRefs(text)) {
    const to = renames.get(ref.name);
    if (to === undefined) continue;
    out += text.slice(last, ref.start) + to;
    last = ref.end;
  }
  return out + text.slice(last);
}

export interface MediaContext {
  root: string;
  client: Api;
  /** Stops before any upload once aborted. */
  signal?: AbortSignal;
  /** Download what the doc holds and this folder lacks (pull and sync); upload what it lacks (add, push and sync). */
  download?: boolean;
  upload?: boolean;
  /** A file the workspace's scope denies is neither read nor written. */
  denies?: (rel: string) => boolean;
  /** With a scope, whether the local media file `name` may be read and sent; a file it refuses is only ever downloaded when missing. */
  sends?: (name: string) => boolean;
  /** With a scope, whether another note may be read to see which media it references; one that may not counts as referencing all. */
  reads?: (rel: string) => boolean;
  /** The volume folds case, so names that differ only in case are one file. */
  folds?: boolean;
  /**
   * Changed contents under a name the doc already holds, or one `fromServer` names, go up under a name of their own,
   * known by their contents, and the note follows it; without it they are reported and left as they are.
   */
  newNames?: boolean;
  /** Names the server gave the note: never uploaded under them. */
  fromServer?: (name: string) => boolean;
  /**
   * The note's media as last synced, kept by the caller (outside a workspace). With it, a local file goes up only as a
   * proven change: one the record holds, changed since, or a name the doc does not hold yet. A local file under a name
   * the doc holds other bytes for, that the record does not know, is reported and neither side changes.
   */
  record?: Record<string, MediaState>;
  /** Writes the note's text with its references moved, over expected; the workspace's own write when absent. */
  write?: (next: string, expected: string) => Promise<boolean>;
  /** Whether the note still holds its folder: checked before each transfer, and nothing is sent or placed once not. */
  owns?: () => boolean;
}

export interface MediaStep {
  results: SyncResult[];
  /** Files the server stored under another name; the note file now references the new names. */
  renames: Map<string, string>;
  /** The media record after the step. */
  record: Record<string, MediaState>;
  /** Names the note uses that are neither here nor on the server. */
  missing: string[];
}

/** A media name or folder as the volume compares it: one Unicode form, and one case where the volume folds case. */
const nameKey = (folds: boolean | undefined) => (name: string) => (folds ? name.normalize('NFC').toLowerCase() : name.normalize('NFC'));

/**
 * Why a file in the assets/ beside the note `file` may be another note's, by name: another tracked doc in that folder
 * holds it in its media record, or another note there could name it (the taint store's liberal scan, not the markdown
 * parser). A note that cannot be read counts as referencing every name, and so does a folder that cannot be listed.
 * Read once per media step.
 */
function folderOwners(ctx: MediaContext, docId: string, file: string): (name: string) => string | null {
  const { root } = ctx;
  const key = nameKey(ctx.folds);
  const folder = dirname(file);
  const owners = new Map<string, string>();
  const named: { rel: string; names: (name: string) => boolean }[] = [];
  let every: string | null = null;
  if (isWorkspace(root)) {
    for (const meta of trackedMetas(root)) {
      if (meta.docId === docId || key(dirname(meta.file)) !== key(folder)) continue;
      for (const held of Object.keys(readMediaRecord(root, meta.docId))) if (!owners.has(key(held))) owners.set(key(held), `${meta.file} also uses it`);
    }
  }
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(join(root, folder), { withFileTypes: true });
  } catch {
    every = `the notes in ${folder === '.' ? 'its folder' : folder} cannot be listed, so another may use it`;
  }
  for (const entry of entries) {
    const rel = join(folder, entry.name);
    if (entry.name === basename(file) || extname(entry.name).toLowerCase() !== '.md') continue;
    const unread = `${rel} cannot be read, so it may use it`;
    if (!entry.isFile() || ctx.denies?.(rel) || (ctx.reads && !ctx.reads(rel))) {
      every ??= unread;
      continue;
    }
    try {
      named.push({ rel, names: couldName(root, folder, readConfined(root, rel).toString('utf8')) });
    } catch {
      every ??= unread;
    }
  }
  return (name) => {
    if (every !== null) return every;
    const note = named.find((other) => other.names(name));
    return owners.get(key(name)) ?? (note ? `${note.rel} also uses it` : null);
  };
}

const capMessage = (kind: 'image' | 'video') =>
  `${kind === 'image' ? 'Images' : 'Videos'} can be at most ${MEDIA_CAP_BYTES[kind] / (1024 * 1024)} MB, so it was not uploaded`;

/** The name changed contents of `name` go up under: its stem and the contents' hash, so a resend picks the same one. */
export function contentName(name: string, hash: string): string {
  const ext = extname(name);
  return basename(name, ext).replace(/-[0-9a-f]{8}$/, '') + '-' + hash.slice(0, 8) + ext;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The media step for the note `file` of doc `docId`: each media file its text references, beside it under `assets/`,
 * is uploaded, downloaded or left alone, and recorded in a workspace so an unchanged file costs no request next time.
 * A transfer that fails is a `failed` result; a rate limit throws, so the pass stops.
 */
export async function noteMedia(ctx: MediaContext, docId: string, file: string): Promise<MediaStep> {
  const { root, client } = ctx;
  const results: SyncResult[] = [];
  const renames = new Map<string, string>();
  const missing: string[] = [];
  const original = readConfined(root, file);
  const text = original.toString('utf8');
  const tracked = !ctx.record && isWorkspace(root);
  const record = ctx.record ? { ...ctx.record } : tracked ? readMediaRecord(root, docId) : {};
  const before = JSON.stringify(record);
  const note = confined(root, file);
  const dir = join(dirname(note), ASSET_DIR);
  const seen = new Set<string>();
  // Outside a workspace nothing was ever written from the server, so only ownership decides.
  let served: ((rel: string, name: string) => string | null) | undefined;
  let owners: ((name: string) => string | null) | undefined;

  for (const { name } of mediaRefs(text)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const rel = join(dir, name);
    if (ctx.denies?.(rel)) continue;
    const failed = (message: string) => results.push({ docId, file: rel, action: 'failed', message });
    try {
      const local = localFile(root, rel);
      // A file the scope does not send is never read; only a missing one may come down.
      if (local && ctx.sends && !ctx.sends(name)) continue;
      const known = record[name];
      if (local && known && known.size === local.size && known.mtimeMs === local.mtimeMs) continue;
      const bytes = local ? readConfined(root, rel) : null;
      const hash = bytes ? sha256Hex(bytes) : null;
      const state = (h: string): MediaState => ({ hash: h, size: local?.size ?? 0, mtimeMs: local?.mtimeMs ?? 0 });
      if (hash && known?.hash === hash) {
        record[name] = state(hash);
        continue;
      }
      if (!bytes && !ctx.download) continue;
      if (ctx.owns && !ctx.owns()) break;
      const remote = await client.assetHash(docId, name);
      if (ctx.owns && !ctx.owns()) break;
      if (bytes && hash) {
        if (remote === hash) {
          record[name] = state(hash);
          continue;
        }
        if (ctx.record && remote !== null && !known) {
          failed(`${rel} is another file than the doc's picture of that name, and neither is known to have changed, so neither was changed; give one of them another name`);
          continue;
        }
        // A name the server gave, with a file here no record knows, is no change of hers: the server's bytes are waited
        // for, and nothing goes up under any name.
        if (ctx.record && remote === null && !known && ctx.fromServer?.(name)) {
          failed(`${rel} is a name the app gave this note, and its picture is not on the server yet, so the file here was not sent; it is tried again on the next sync`);
          continue;
        }
        served ??= tracked ? taintCheck(root) : () => null;
        // A name the server holds keeps its file, and a name it gave is never sent: changed contents get a name of their own.
        let up = name;
        if (ctx.newNames && ctx.upload && (remote !== null || ctx.fromServer?.(name) || served(note, name) !== null)) {
          up = contentName(name, hash);
          const there = await client.assetHash(docId, up);
          if (there === hash) {
            // The file here under that name must be these bytes too, or the two sides would show two pictures.
            const at = localFile(root, join(dir, up));
            if (at && sha256Hex(readConfined(root, join(dir, up))) !== hash) {
              failed(`${rel} changed, and ${join(dir, up)} here holds another file than its new contents on the server; it was left as it is`);
              continue;
            }
            if (!at) writeConfined(root, join(dir, up), bytes, null);
            const copied = localFile(root, join(dir, up))!;
            record[up] = { hash, size: copied.size, mtimeMs: copied.mtimeMs };
            renames.set(name, up);
            continue;
          }
          if (there !== null) {
            failed(`${rel} changed, and the name for its new contents, ${up}, holds another file on the server; it was left as it is`);
            continue;
          }
        }
        if (up === name && remote !== null) {
          failed(`${rel} is not the file the doc holds under that name, and a name on the server keeps its file; it was left as it is here and there. Save it under a new name to upload it`);
          continue;
        }
        if (!ctx.upload) continue;
        const why = up === name && ctx.fromServer?.(name) ? 'the server gave this name, and a name from the server is never sent from here' : served(note, up);
        if (why !== null) {
          failed(`${rel} was not uploaded: ${why}`);
          continue;
        }
        owners ??= folderOwners(ctx, docId, note);
        const owner = up === name ? owners(name) : null;
        if (owner !== null) {
          failed(`${rel} was not uploaded: ${owner}, and a file in a shared assets folder goes up only for the one note that uses it. Give this note its own copy under a new name`);
          continue;
        }
        const type = mediaTypeOf(name)!;
        if (bytes.byteLength > MEDIA_CAP_BYTES[type.kind]) {
          failed(capMessage(type.kind));
          continue;
        }
        if (ctx.signal?.aborted) throw new CliError(1, 'stopped');
        if (ctx.owns && !ctx.owns()) break;
        const stored = await client.uploadAsset(docId, up, bytes, type.contentType);
        // The server stores a name as its folded form (spaces as dashes) and finds it by any name that folds to it, so
        // the note keeps the name it was written with.
        if (stored === name || stored === mediaFilename(name)) {
          record[name] = state(hash);
          results.push({ docId, file: rel, action: 'uploaded' });
          continue;
        }
        // Another file holds the name, or the folded form of a spaced or bracketed name, on the server: the note follows
        // the name these bytes got, beside the file.
        const copy = join(dir, stored);
        if (ctx.denies?.(copy)) {
          failed(`uploaded as ${stored}, but the scope denies ${copy}, so the note still references ${name}`);
          continue;
        }
        const there = localFile(root, copy);
        if (there && sha256Hex(readConfined(root, copy)) !== hash) {
          failed(`uploaded as ${stored}, but ${copy} here holds another file, so the note still references ${name}`);
          continue;
        }
        if (!there) writeConfined(root, copy, bytes, null);
        const copied = localFile(root, copy)!;
        record[stored] = { hash, size: copied.size, mtimeMs: copied.mtimeMs };
        renames.set(name, stored);
        results.push({ docId, file: rel, action: 'uploaded', message: up === name ? `the server already holds another ${name} here, so it is ${stored} there and the note now references ${copy}` : `${rel} changed, so its new contents are ${stored} and the note now references ${copy}` });
        continue;
      }
      if (remote === null) missing.push(name);
      if (remote === null || !ctx.download) continue;
      const downloaded = await client.asset(docId, name);
      if (ctx.owns && !ctx.owns()) break;
      if (remote && sha256Hex(downloaded) !== remote) {
        failed(`the download of ${name} was incomplete; it is tried again on the next sync`);
        continue;
      }
      writeConfined(root, rel, downloaded, null);
      const written = localFile(root, rel)!;
      record[name] = { hash: sha256Hex(downloaded), size: written.size, mtimeMs: written.mtimeMs };
      results.push({ docId, file: rel, action: 'downloaded' });
    } catch (error) {
      if (ctx.signal?.aborted || (error instanceof CliError && error.status === 429)) {
        if (tracked && JSON.stringify(record) !== before) writeMediaRecord(root, docId, record);
        throw error;
      }
      failed(failure(error));
    }
  }
  if (tracked && JSON.stringify(record) !== before) writeMediaRecord(root, docId, record);
  if (renames.size > 0) {
    try {
      // The names the server gave are the server's: recorded before the note references them.
      if (tracked) taintNames(root, note, renames.values());
      if (!ctx.write) writeConfined(root, file, Buffer.from(rewriteRefs(text, renames)), sha256Hex(original));
      else if (!(await ctx.write(rewriteRefs(text, renames).replace(/\r\n?/g, '\n'), text.replace(/\r\n?/g, '\n')))) throw new CliError(1, 'changed');
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      // Edited meanwhile: the next pass finds the uploaded bytes bound under the new name and moves the references then.
      results.push({ docId, file, action: 'failed', message: `${file} changed during the upload, so its media references were left as they are; the next sync fixes them` });
      renames.clear();
    }
  }
  return { results, renames, record, missing };
}

/** The size and mtime of a regular file at `rel`, or null when there is none; a link or a path outside is refused. */
function localFile(root: string, rel: string): { size: number; mtimeMs: number } | null {
  const path = join(root, confined(root, rel));
  try {
    const stats = lstatSync(path);
    if (!stats.isFile()) throw new CliError(1, `${rel} is not a file`);
    return { size: stats.size, mtimeMs: stats.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
