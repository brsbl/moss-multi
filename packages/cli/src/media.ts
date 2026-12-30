// A note's media (A§16): the `assets/<file>` its markdown references travel with it through the doc's asset routes,
// beside the note file as moss keeps them. The server binds a name in a doc to one set of bytes for good, so a file is
// uploaded under a name the doc does not hold yet, downloaded when it is missing here, and neither side is ever
// overwritten: a name the server stores under another name (another note's file holds it in the folder) moves the
// note's reference to that name. A file replaced here (the record held the doc's bytes for it) goes up under a free
// name, and a doc's file whose name another file holds here comes down under a free one; the note follows either.
// Uploads fail closed (T7.S9): a file goes up only from the note's own assets/, under a name no text the server ever
// showed in that folder could name (the workspace's folder taint store), when no other note in the folder holds or
// references it.
import { randomBytes } from 'node:crypto';
import { type Dirent, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { ASSET_DIR, MEDIA_CAP_BYTES, mediaFilename, mediaTypeOf, suffixedFilename } from '@moss-multi/protocol/media';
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
   * Where a sync that keeps its state outside the notes folder keeps each doc's media record (<stateDir>/<docId>/
   * media.json); without it a workspace keeps it in its state directory.
   */
  stateDir?: string;
}

/** A doc's media record kept in `stateDir`; empty when there is none or it is unreadable. */
function readRecordAt(stateDir: string, docId: string): Record<string, MediaState> {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, docId, 'media.json'), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, MediaState> : {};
  } catch {
    return {};
  }
}

/** Written whole or not at all. */
function writeRecordAt(stateDir: string, docId: string, record: Record<string, MediaState>): void {
  const path = join(stateDir, docId, 'media.json');
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(record, null, 2) + '\n');
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export interface MediaStep {
  results: SyncResult[];
  /** Files the server stored under another name; the note file now references the new names. */
  renames: Map<string, string>;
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
  const original = readConfined(root, file);
  const text = original.toString('utf8');
  const tracked = isWorkspace(root);
  if (ctx.stateDir && !/^[A-Za-z0-9_-]+$/.test(docId)) throw new CliError(1, 'not a doc id: ' + docId);
  const record = ctx.stateDir ? readRecordAt(ctx.stateDir, docId) : tracked ? readMediaRecord(root, docId) : {};
  const keeps = ctx.stateDir !== undefined || tracked;
  const before = JSON.stringify(record);
  const save = () => {
    if (!keeps || JSON.stringify(record) === before) return;
    if (ctx.stateDir) writeRecordAt(ctx.stateDir, docId, record);
    else writeMediaRecord(root, docId, record);
  };
  const note = confined(root, file);
  const dir = join(dirname(note), ASSET_DIR);
  const seen = new Set<string>();
  // Outside a workspace nothing was ever written from the server, so only ownership decides.
  let served: ((rel: string, name: string) => string | null) | undefined;
  // Pictures replaced this pass: their old name, recorded as moved once the note references the new one.
  const moves = new Map<string, MediaState>();
  let owners: ((name: string) => string | null) | undefined;

  // The note follows the names its pictures got: also before a pause for the upload limit, so a picture that went up
  // is never sent again.
  const settle = (): void => {
    save();
    if (renames.size > 0) {
      try {
        // The names the server gave are the server's: recorded before the note references them.
        if (tracked) taintNames(root, note, renames.values());
        writeConfined(root, file, Buffer.from(rewriteRefs(text, renames)), sha256Hex(original));
        // Every older name that led to a picture moved on leads to its new name.
        for (const entry of Object.values(record)) {
          const to = entry.movedTo && renames.get(entry.movedTo);
          if (to) entry.movedTo = to;
        }
        for (const [name, moved] of moves) record[name] = moved;
        save();
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        // Edited meanwhile: the next pass finds the uploaded bytes bound under the new name and moves the references then.
        results.push({ docId, file, action: 'failed', message: `${file} changed during the upload, so its media references were left as they are; the next sync fixes them` });
        renames.clear();
      }
    }
  };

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
      // A name whose picture was replaced and moved on no longer stands for the doc's bytes under it.
      const prior = record[name];
      const known = prior?.movedTo ? undefined : prior;
      if (local && known && known.size === local.size && known.mtimeMs === local.mtimeMs) continue;
      const bytes = local ? readConfined(root, rel) : null;
      const hash = bytes ? sha256Hex(bytes) : null;
      const state = (h: string): MediaState => ({ hash: h, size: local?.size ?? 0, mtimeMs: local?.mtimeMs ?? 0 });
      if (hash && known?.hash === hash) {
        record[name] = state(hash);
        continue;
      }
      if (!bytes && !ctx.download) continue;
      const remote = await client.assetHash(docId, name);
      if (bytes && hash) {
        if (remote === hash) {
          record[name] = state(hash);
          continue;
        }
        // Replaced here: this note's file under a name the doc already holds, last synced as the doc's bytes. A name on
        // the server keeps its bytes, so the new ones go up under a free name and the note follows it.
        // A moved name referenced again whose file changed since the move was replaced once more (the note may have
        // gone back to the name before its new one landed); unchanged, it is a later reference to the doc's own file.
        const replaced = remote !== null && (known?.hash === remote || (prior?.movedTo !== undefined && prior.hash !== hash));
        if (remote !== null && !replaced) {
          // Another file holds the name here (one the doc never had from this folder): the doc's comes down beside it.
          if (!ctx.download || !ctx.upload) {
            failed(`${rel} is not the file the doc holds under that name, and a name on the server keeps its file; it was left as it is here and there. Save it under a new name to upload it`);
            continue;
          }
          const moved = await downloadBeside(ctx, docId, dir, name, remote, text);
          if (typeof moved === 'string') {
            failed(moved);
            continue;
          }
          record[moved.name] = moved.state;
          renames.set(name, moved.name);
          results.push({ docId, file: join(dir, moved.name), action: 'downloaded', message: `${rel} here is another file, so the doc's ${name} came down as ${moved.name} and the note now references it` });
          continue;
        }
        if (!ctx.upload) continue;
        served ??= tracked ? taintCheck(root) : () => null;
        const why = replaced ? null : served(note, name);
        if (why !== null) {
          failed(`${rel} was not uploaded: ${why}`);
          continue;
        }
        owners ??= folderOwners(ctx, docId, note);
        const owner = owners(name);
        if (owner !== null) {
          failed(`${rel} was not uploaded: ${owner}, and a file in a shared assets folder goes up only for the one note that uses it. Give this note its own copy under a new name`);
          continue;
        }
        const type = mediaTypeOf(name)!;
        if (bytes.byteLength > MEDIA_CAP_BYTES[type.kind]) {
          failed(capMessage(type.kind));
          continue;
        }
        // A replaced file goes up under a name free here and in the doc, so the note can follow it.
        const target = replaced ? await freeName(ctx, docId, dir, firstName(record, prior?.movedTo ?? name), text, hash) : name;
        if (target === null) {
          failed(`${rel} was replaced, but no free name was found beside it to upload it under; it was left as it is`);
          continue;
        }
        if (ctx.signal?.aborted) throw new CliError(1, 'stopped');
        const stored = await client.uploadAsset(docId, target, bytes, type.contentType);
        // The server stores a name as its folded form (spaces as dashes) and finds it by any name that folds to it, so
        // the note keeps the name it was written with. A replaced picture went up under a new name, which it follows.
        if (stored === name || (target === name && stored === mediaFilename(name))) {
          record[name] = state(hash);
          results.push({ docId, file: rel, action: 'uploaded' });
          continue;
        }
        // Changed again while it went up: the note is left alone, and the newer picture goes up on the next pass.
        if (!sameFile(root, rel, hash)) {
          results.push({ docId, file: rel, action: 'failed', message: `${rel} changed while it was uploaded; the newer picture goes up on the next sync` });
          continue;
        }
        // A name the server folds (a space, a bracket) whose folded form another file holds: the note keeps the name it
        // was written with, reported once; recorded, so the file is not sent again until it is renamed or changes. Only
        // for an upload under the picture's own name: a replaced picture follows the name it went up under.
        const folded = mediaFilename(name);
        if (target === name && folded !== name) {
          record[name] = state(hash);
          failed(`${rel} went up as ${stored}: the server stores ${name} as ${folded}, and another file there holds that name. The note still references ${name}; rename the file to upload it under its own name`);
          continue;
        }
        // Another file holds the name on the server: the note follows the name these bytes got, beside the file.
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
        if (replaced) moves.set(name, { ...state(hash), movedTo: stored });
        results.push({ docId, file: rel, action: 'uploaded', message: `the server already holds another ${name} here, so it is ${stored} there and the note now references ${copy}` });
        continue;
      }
      if (remote === null || !ctx.download) continue;
      const downloaded = await client.asset(docId, name);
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
        if (ctx.signal?.aborted) save();
        else settle();
        throw error;
      }
      failed(failure(error));
    }
  }
  // A picture replaced again under the name the note had before: it replaces the picture the note shows now.
  if (ctx.upload) {
    const named = new Set(mediaRefs(text).map((ref) => ref.name));
    for (const [name, moved] of Object.entries(record)) {
      const current = moved.movedTo;
      if (!current || named.has(name) || !named.has(current) || renames.has(current)) continue;
      const rel = join(dir, name);
      try {
        if (ctx.denies?.(rel) || (ctx.sends && !ctx.sends(name))) continue;
        // Hashed every pass: two quick replacements can share a size and a time.
        const local = localFile(root, rel);
        if (!local) continue;
        const bytes = readConfined(root, rel);
        const hash = sha256Hex(bytes);
        const state: MediaState = { hash, size: local.size, mtimeMs: local.mtimeMs, movedTo: current };
        if (hash === moved.hash || hash === record[current]?.hash) {
          record[name] = state;
          continue;
        }
        const type = mediaTypeOf(current)!;
        if (bytes.byteLength > MEDIA_CAP_BYTES[type.kind]) {
          results.push({ docId, file: rel, action: 'failed', message: capMessage(type.kind) });
          continue;
        }
        const target = await freeName(ctx, docId, dir, firstName(record, current), text, hash);
        if (target === null) {
          results.push({ docId, file: rel, action: 'failed', message: `${rel} was replaced, but no free name was found beside it to upload it under; it was left as it is` });
          continue;
        }
        if (ctx.signal?.aborted) throw new CliError(1, 'stopped');
        const stored = await client.uploadAsset(docId, target, bytes, type.contentType);
        const copy = join(dir, stored);
        // Either picture changed meanwhile: the note waits, and the next pass takes the newer one.
        const shown = record[current];
        if (!sameFile(root, rel, hash)) {
          results.push({ docId, file: rel, action: 'failed', message: `${rel} changed while it was uploaded; the newer picture goes up on the next sync` });
          continue;
        }
        if (shown && !sameFile(root, join(dir, current), shown.hash)) {
          // The picture the note shows was replaced after this one: it is the newer, and this one is not sent again.
          record[name] = state;
          results.push({ docId, file: rel, action: 'failed', message: `${join(dir, current)} changed while ${rel} was uploaded; the newer picture goes up on the next sync` });
          continue;
        }
        if (stored === current || ctx.denies?.(copy) || (localFile(root, copy) && !sameFile(root, copy, hash))) {
          results.push({ docId, file: rel, action: 'failed', message: `${rel} was uploaded as ${stored}, but it could not be put beside it here, so the note still references ${current}` });
          continue;
        }
        if (!localFile(root, copy)) writeConfined(root, copy, bytes, null);
        const copied = localFile(root, copy)!;
        record[stored] = { hash, size: copied.size, mtimeMs: copied.mtimeMs };
        renames.set(current, stored);
        moves.set(name, { ...state, movedTo: stored });
        results.push({ docId, file: rel, action: 'uploaded', message: `${rel} replaced the picture again, so it is ${stored} there and the note now references ${copy}` });
      } catch (error) {
        if (ctx.signal?.aborted || (error instanceof CliError && error.status === 429)) {
          if (ctx.signal?.aborted) save();
          else settle();
          throw error;
        }
        results.push({ docId, file: rel, action: 'failed', message: failure(error) });
      }
    }
  }
  settle();
  return { results, renames };
}

/** How many free names are tried beside a taken one before giving up. */
const FREE_NAMES = 50;

/**
 * The doc's file `name`, whose name another file holds in this assets folder, written beside it under the first
 * `-n` name free here, in the doc and in the note's text, and bound in the doc to the same bytes so the moved
 * reference resolves there too. Answers the name and its record, or why it could not.
 */
async function downloadBeside(ctx: MediaContext, docId: string, dir: string, name: string, remote: string, text: string): Promise<{ name: string; state: MediaState } | string> {
  const { root, client } = ctx;
  const free = await freeName(ctx, docId, dir, name, text, remote);
  if (free === null) return `${join(dir, name)} here is another file, and no free name was found beside it for the doc's ${name}; it was left as it is`;
  const bytes = await client.asset(docId, name);
  if (sha256Hex(bytes) !== remote) return `the download of ${name} was incomplete; it is tried again on the next sync`;
  const type = mediaTypeOf(free);
  if (!type) return `${free} is not a media name`;
  if (ctx.signal?.aborted) throw new CliError(1, 'stopped');
  const stored = await client.uploadAsset(docId, free, bytes, type.contentType);
  const rel = join(dir, stored);
  if (ctx.denies?.(rel) || (localFile(root, rel) && sha256Hex(readConfined(root, rel)) !== remote)) {
    return `the doc's ${name} is stored as ${stored} too, but ${rel} here holds another file; it was left as it is`;
  }
  if (!localFile(root, rel)) writeConfined(root, rel, bytes, null);
  const written = localFile(root, rel)!;
  return { name: stored, state: { hash: remote, size: written.size, mtimeMs: written.mtimeMs } };
}

/**
 * The first `-n` name beside `name` that this note does not reference, whose file here is missing or holds the bytes
 * `hash` names (a copy an earlier pass made), and that the doc binds to nothing or to those bytes. Null past FREE_NAMES above the highest such name here.
 */
async function freeName(ctx: MediaContext, docId: string, dir: string, name: string, text: string, hash: string): Promise<string | null> {
  const named = new Set(mediaRefs(text).map((ref) => ref.name));
  const base = name;
  // Past the highest suffix here, so a picture replaced many times always finds one.
  const stem = base.slice(0, base.lastIndexOf('.'));
  const ext = base.slice(base.lastIndexOf('.'));
  let highest = 1;
  try {
    for (const entry of readdirSync(join(ctx.root, dir))) {
      if (!entry.startsWith(stem + '-') || !entry.endsWith(ext)) continue;
      const n = Number(entry.slice(stem.length + 1, entry.length - ext.length));
      if (Number.isInteger(n) && n > highest) highest = n;
    }
  } catch {
    // No assets folder yet.
  }
  for (let n = 2; n <= highest + FREE_NAMES; n += 1) {
    const candidate = suffixedFilename(base, n);
    const rel = join(dir, candidate);
    if (named.has(candidate) || ctx.denies?.(rel)) continue;
    if (localFile(ctx.root, rel) && sha256Hex(readConfined(ctx.root, rel)) !== hash) continue;
    const held = await ctx.client.assetHash(docId, candidate);
    if (held === null || held === hash) return candidate;
  }
  return null;
}

/**
 * The name a replaced picture had first, when `name` is where it moved: new names go beside it, so a picture replaced
 * many times goes photo-2, photo-3 and not photo-2-2.
 */
function firstName(record: Record<string, MediaState>, name: string): string {
  const before = Object.keys(record).filter((key) => record[key]!.movedTo === name);
  return before.sort((a, b) => a.length - b.length || a.localeCompare(b))[0] ?? name;
}

/** Whether the regular file at `rel` holds the bytes `hash` names. */
function sameFile(root: string, rel: string, hash: string): boolean {
  return localFile(root, rel) !== null && sha256Hex(readConfined(root, rel)) === hash;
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
