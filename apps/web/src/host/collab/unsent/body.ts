// What a kept edit holds, sealed (device.ts): the write itself and the words it put in, read when it was made, so it
// can be sent again, or offered back without the note. JSON, the update as base64.
import { base64ToBytes, bytesToBase64 } from '@moss-multi/protocol/sync';
import type { SuggestRequest } from '@moss-multi/protocol/suggest';
import { leftText, typedRuns, type Part } from './words.ts';

export type EditKind = 'note' | 'payload' | 'suggest';

export interface EditBody {
  kind: EditKind;
  /** The payload doc's id, for a payload write. */
  payload?: string;
  /** The Yjs update of a note or payload write. */
  update?: Uint8Array;
  /** A suggestion's op, as it went to the DocDO. */
  request?: SuggestRequest;
  parts: Part[];
  /** The note's title when it was made, to name the note it is offered back from. */
  title: string;
}

interface Wire { kind: EditKind; payload?: string; update?: string; request?: SuggestRequest; parts: Part[]; title: string }

export function encodeBody(body: EditBody): Uint8Array {
  const wire: Wire = { kind: body.kind, parts: body.parts, title: body.title };
  if (body.payload !== undefined) wire.payload = body.payload;
  if (body.update) wire.update = bytesToBase64(body.update);
  if (body.request) wire.request = body.request;
  return new TextEncoder().encode(JSON.stringify(wire));
}

export function decodeBody(bytes: Uint8Array): EditBody | null {
  try {
    const wire = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Wire>;
    if (wire.kind !== 'note' && wire.kind !== 'payload' && wire.kind !== 'suggest') return null;
    return {
      kind: wire.kind,
      ...(typeof wire.payload === 'string' ? { payload: wire.payload } : {}),
      ...(typeof wire.update === 'string' ? { update: base64ToBytes(wire.update) } : {}),
      ...(wire.request ? { request: wire.request } : {}),
      parts: Array.isArray(wire.parts) ? wire.parts : [],
      title: typeof wire.title === 'string' ? wire.title : '',
    };
  } catch {
    return null;
  }
}

/** The words a set of one note's kept edits leaves, to offer back: deletes among them taken out. */
export function wordsOf(bodies: readonly EditBody[]): string[] {
  const writes = bodies.filter((body) => body.kind !== 'suggest');
  const words = leftText(writes.flatMap((body) => body.parts), writes.flatMap((body) => (body.update ? [body.update] : [])));
  const ops: Uint8Array[] = [];
  for (const body of bodies) {
    if (body.kind !== 'suggest' || body.request?.t !== 'suggest-ops') continue;
    try {
      ops.push(base64ToBytes(body.request.update));
    } catch {
      // an op that does not decode holds no words
    }
  }
  words.push(...typedRuns(ops));
  return words;
}
