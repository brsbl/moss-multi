// A note's comments.json and its comment markers, as the notes sync carries them (comments.md §13): the push carries the
// file's comments.json, the one both sides last agreed on, and the text with its markers; the server merges them in the
// push's own write and answers with its own files. These read the sidecar through the sync's one gate, compare two
// copies of it, write the server's back only over what was read, and move the server's markers onto the file's own text.
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { COMMENTS_SIDECAR_MAX_BYTES } from '@moss-multi/protocol/limits';
import type { MossFiles } from '@moss-multi/protocol/push';
import { markerMatches } from '@moss-multi/protocol/title-line';
import { type Marker, parseMoss, remapMarkers, renderMoss } from '../moss-format.ts';
import { confined, writeConfined } from '../workspace.ts';
import { admitFile, hashOf } from './folder.ts';

export type Comments = Record<string, unknown>;

/** The sidecar beside the note file rel. */
export const sidecarOf = (rel: string): string => join(dirname(rel), 'comments.json');

/** Key-sorted JSON, so two copies of one comments.json compare equal whatever order moss wrote their keys in. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stable((value as Comments)[key])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export interface Sidecar {
  /** 'missing': no file; 'unreadable': one the gate refuses or that is not a JSON object, never written over. */
  state: 'read' | 'missing' | 'unreadable';
  /** The comments it holds; {} unless it was read. A push of {} drops nothing on the server. */
  value: Comments;
  /** The bytes' hash when read. */
  hash: string;
}

/** The note's comments.json, read through the gate at the sidecar bound. */
export function readComments(root: string, rel: string): Sidecar {
  const side = sidecarOf(rel);
  try {
    if (!lstatSync(join(root, confined(root, side)), { throwIfNoEntry: false })) return { state: 'missing', value: {}, hash: '' };
    const bytes = admitFile(root, side, COMMENTS_SIDECAR_MAX_BYTES);
    const value = JSON.parse(bytes.toString('utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { state: 'unreadable', value: {}, hash: '' };
    return { state: 'read', value: value as Comments, hash: hashOf(bytes) };
  } catch {
    return { state: 'unreadable', value: {}, hash: '' };
  }
}

/** comments.json's size, time and identity, or '' when there is none: a pass looks at these, not the bytes. */
export function commentsSig(root: string, rel: string): string {
  try {
    const s = lstatSync(join(root, confined(root, sidecarOf(rel))), { throwIfNoEntry: false });
    return s ? s.size + ':' + s.mtimeMs + ':' + s.ino : '';
  } catch {
    // A link, or a path the folder refuses: read as unreadable.
    return 'refused';
  }
}

/**
 * Writes value as the note's comments.json when the file is still as it was read (still missing, or the same bytes);
 * false when it changed meanwhile, or could not be read, so it is never written over.
 */
export function writeComments(root: string, rel: string, read: Sidecar, value: Comments): boolean {
  const now = readComments(root, rel);
  if (now.state !== read.state || now.hash !== read.hash) return false;
  try {
    writeConfined(root, sidecarOf(rel), Buffer.from(JSON.stringify(value, null, 2) + '\n'), read.state === 'missing' ? null : read.hash);
    return true;
  } catch {
    return false;
  }
}

const idsOf = (token: string) => token.slice(4, token.lastIndexOf(':')).split(',').map((id) => id.trim());

/**
 * The file's text as the push sends it: no title line, and only the markers of comments the push carries, so markers of
 * a comment comments.json does not hold stay out, as the file's server form leaves them out.
 */
export function markedText(file: string, comments: Comments): string {
  const note = parseMoss(file);
  let out = '';
  let last = 0;
  for (const marker of note.markers) {
    if (!idsOf(marker.token).every((id) => Object.hasOwn(comments, id))) continue;
    out += note.clean.slice(last, marker.at) + marker.token;
    last = marker.at;
  }
  return out + note.clean.slice(last);
}

/** A marker, and whether moss put it on a line of its own, as it marks a block (a picture in its own paragraph). */
type LineMarker = Marker & { line?: 'start' | 'end' };

/**
 * Markers on clean text where a block's sit on lines of their own: the line break each one adds is taken out of the
 * clean text and kept with the marker, so the text reads as the server's clean text does.
 */
function onLines(clean: string, markers: readonly Marker[]): { clean: string; markers: LineMarker[] } {
  const cut = new Set<number>();
  const marked = markers.map((marker): LineMarker => {
    const { at, token } = marker;
    if (token.endsWith(':start%%') && clean[at] === '\n' && (at === 0 || clean[at - 1] === '\n') && !cut.has(at)) {
      cut.add(at);
      return { ...marker, line: 'start' };
    }
    if (token.endsWith(':end%%') && clean[at - 1] === '\n' && (at === clean.length || clean[at] === '\n') && !cut.has(at - 1)) {
      cut.add(at - 1);
      return { ...marker, line: 'end' };
    }
    return marker;
  });
  if (!cut.size) return { clean, markers: marked };
  const cuts = [...cut].sort((a, b) => a - b);
  const before = (at: number) => cuts.filter((c) => c < at).length;
  let out = '';
  let last = 0;
  for (const c of cuts) {
    out += clean.slice(last, c);
    last = c + 1;
  }
  return { clean: out + clean.slice(last), markers: marked.map((marker) => ({ ...marker, at: marker.at - before(marker.at) })) };
}

/**
 * Clean text with markers as the server reads them: a block marker's own line break is not the note's, and goes with
 * the marker's token.
 */
export function serverForm(clean: string, markers: readonly Marker[]): { clean: string; markers: Marker[] } {
  const read = onLines(clean, markers);
  return { clean: read.clean, markers: read.markers.map(written) };
}

/** The marker as the file writes it: a block's with its own line break. */
const written = (marker: LineMarker): Marker => ({ at: marker.at, token: marker.line === 'start' ? marker.token + '\n' : marker.line === 'end' ? '\n' + marker.token : marker.token });

/**
 * The file with the server's markers in place of its own, carried from the server's text onto the file's by a character
 * diff, so the file keeps its own bytes everywhere else. A block's markers (a picture's) sit on lines of their own, in
 * the server's text and the file's. A marker of a comment the server's comments.json does not name, or of one in keep
 * (held: the server never took it), stays where it is. The file itself when they are already the same, or when one of
 * the file's markers covers both such a comment and one the server places (two overlapping), as moving one would split
 * the other; null when the server's marked text is not its clean text with markers.
 */
export function withServerMarkers(file: string, moss: MossFiles, keep: ReadonlySet<string> = new Set()): string | null {
  const placed = (id: string) => Object.hasOwn(moss.comments, id) && !keep.has(id);
  const found: Marker[] = [];
  let text = '';
  let last = 0;
  for (const match of markerMatches(moss.text)) {
    text += moss.text.slice(last, match.index);
    found.push({ at: text.length, token: match.token });
    last = match.index + match.token.length;
  }
  const server = onLines(text + moss.text.slice(last), found);
  if (server.clean !== moss.base) return null;
  const note = parseMoss(file);
  const own = onLines(note.clean, note.markers);
  if (own.markers.some((marker) => idsOf(marker.token).some(placed) && !idsOf(marker.token).every(placed))) return file;
  const kept = own.markers.filter((marker) => !idsOf(marker.token).some(placed));
  const theirs = server.markers.filter((marker) => idsOf(marker.token).every(placed));
  const moved = [...(remapMarkers(theirs, server.clean, own.clean) as LineMarker[]), ...kept];
  const key = (list: LineMarker[]) => stable([...list].sort((a, b) => a.at - b.at || (a.token < b.token ? -1 : 1)).map((m) => [m.at, m.token, m.line ?? '']));
  if (key(moved) === key(own.markers)) return file;
  return renderMoss(own.clean, note.title ?? '', moved.map(written));
}

/** On a pull, the server's comments with the file's held entries kept as the file has them: the server never took them. */
export function withHeld(server: Comments, file: Comments, held: readonly string[] | undefined): Comments {
  const out: Comments = { ...server };
  for (const id of held ?? []) if (Object.hasOwn(file, id)) out[id] = file[id];
  return out;
}
