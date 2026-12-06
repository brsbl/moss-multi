// T1.F2 bounded-work measurement Worker (A§10.10): the real DocDO in workerd, driven by scripts/measure-converter.mjs
// over real sockets. Test-only: it sets the trusted principal headers itself from the query string.
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, $parseSerializedNode, type LexicalNode, type SerializedLexicalNode } from 'lexical';
import { toBase64 } from 'lib0/buffer';
import { getServerByName, routePartykitRequest } from 'partyserver';
import * as Y from 'yjs';
import { docLimitOf, encodePartyPrincipal, isDocCapError, TRUSTED } from '@moss-multi/protocol/sync';
import { sha256Hex } from '../src/doc/bases.ts';
import type { VersionBlobs } from '../src/doc/versions.ts';
import { DocDO, type SearchFeed } from '../src/doc-do.ts';
import { structCount } from '../src/note-size.ts';
import type { PayloadWork } from '../src/payloads.ts';
import { captureRestoreBase } from '../src/restore-base.ts';
import { importBody, phases, serverWrite } from '../src/server-doc.ts';
import { readMeta, recordIds } from '../src/suggest/records.ts';
import { structsPerBlock, type StructsPerBlock } from './structs-per-block.ts';
import { textHash } from './text-hash.ts';
import { IMPORT_BUDGET_SPENT, linearImportStats } from '@moss-desktop/renderer/editor/markdown/linear-import';

/** A full GC, when workerd runs with `--expose-gc` (scripts/measure-memory.mjs); `--trace-gc` prints it as `testing`. */
const collect = (globalThis as { gc?: () => void }).gc;
const tracedPhases: string[] = [];

/** The characters a save probe writes into the note's body (the one the first character is not), which the search entry it feeds must hold. */
const SAVE_MARKS = ['\u2042', '\u2051'];

/** What a save fed search: the entry's doc, body length, and which SAVE_MARKS its body holds. */
interface Fed {
  docId: string;
  bodyChars: number;
  marks: string[];
}
const fedTo = new Map<string, Fed>();

/**
 * Where spilled versions go once a measured write asks for it (`MeasuredDocDO.spills`): a table in the note's own
 * SQLite, so a version saved in one workerd is read by the next one started on a copy of its storage. Bodies are kept
 * as bytes, outside the JS heap, as a bucket keeps them. Null until then, so the phases measured before it are as they were.
 */
let spillSql: SqlStorage | null = null;
const SPILL_CHUNK_BYTES = 1024 * 1024;
const spillStore = (sql: SqlStorage): VersionBlobs => ({
  put: async (key, body) => {
    const bytes = new TextEncoder().encode(body);
    sql.exec('DELETE FROM measure_spills WHERE key = ?', key);
    for (let idx = 0, at = 0; at < bytes.byteLength || idx === 0; idx += 1, at += SPILL_CHUNK_BYTES) {
      sql.exec('INSERT INTO measure_spills (key, idx, data) VALUES (?, ?, ?)', key, idx, bytes.slice(at, at + SPILL_CHUNK_BYTES).buffer);
    }
  },
  get: async (key) => {
    const rows = sql.exec<{ data: ArrayBuffer }>('SELECT data FROM measure_spills WHERE key = ? ORDER BY idx', key).toArray();
    if (rows.length === 0) return null;
    const whole = new Uint8Array(rows.reduce((sum, row) => sum + row.data.byteLength, 0));
    let at = 0;
    for (const row of rows) {
      whole.set(new Uint8Array(row.data), at);
      at += row.data.byteLength;
    }
    return new TextDecoder().decode(whole);
  },
  delete: async (keys) => {
    for (const key of keys) sql.exec('DELETE FROM measure_spills WHERE key = ?', key);
  },
});

/** Who the measured writes act as: an editor, taken as passed since the measurement Worker installs no access check. */
const reviewerOf = (id: string) => ({ id, role: 'editor' });

/** What a note holds, for the harness to compare it before and after a measured write (scripts/measure-memory.mjs). */
interface Fingerprint {
  structs: number;
  chars: number;
  /** The state vector, each client's clock in client order, hashed. */
  sv: string;
  stateBytes: number;
  /** The export's length and hash. */
  export: string;
  /** How many versions of each kind the note holds. */
  versions: string;
  /** Each suggestion record's status. */
  records: string[];
}

/** The first run of the body's text, inside nested elements (a table's cells), never in a payload. */
function firstRun(type: Y.XmlText, depth = 0): Y.Item | null {
  for (let item = type._start; item; item = item.right) {
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentString && item.length > 0) return item;
    if (depth < 8 && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) {
      const run = firstRun(item.content.type, depth + 1);
      if (run) return run;
    }
  }
  return null;
}

/** The DocDO, plus a method that reports its payload work (a getter is not an RPC method). */
export class MeasuredDocDO extends DocDO {
  /**
   * Search as the Worker feeds it (doc-do.ts #feedSearch), so a save runs the export and the feed: the entry is
   * structured-cloned, as an RPC serialises it in the sender, and held until the call returns.
   */
  static override searchFeed = (): SearchFeed => ({
    index: async (entry) => {
      const wire = structuredClone(entry);
      fedTo.set(wire.docId, { docId: wire.docId, bodyChars: wire.body.length, marks: SAVE_MARKS.filter((mark) => wire.body.includes(mark)) });
      return { linksChanged: false };
    },
  });

  /** Spilled versions, once `spills` has run in this workerd; none before, as the DocDO without a bucket. */
  static override versionBlobs = (): VersionBlobs | null => (spillSql ? spillStore(spillSql) : null);

  work(): PayloadWork {
    return { ...this.payloadWork };
  }

  /** Gives versions a place to spill from here on (see `spillSql`). */
  spills(): void {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS measure_spills (key TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, idx))');
    spillSql = sql;
  }

  /** The note's pending alarm, or null. */
  async alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** The save y-partyserver debounces, now and with no edit: the compaction, the search feed, the activity version. */
  async settleSave(): Promise<void> {
    await this.noteSize();
    await this.onSave();
  }

  /**
   * Appends `pairs` short paragraphs, each with an empty paragraph after it, then `last` and `end`: the blocks a
   * plain-text paste of blank-line-separated short lines lands (e2e/journeys/j01-paste-blocks.spec.ts), written
   * through the same binding as an editor's, each batch a server write. Returns the structs at the end.
   */
  async pastedParagraphs(pairs: number, last: string, end: string): Promise<number> {
    await this.noteSize();
    for (let done = 0; done < pairs; ) {
      const from = done;
      const batch = Math.min(4_000, pairs - from);
      const closing = from + batch >= pairs;
      serverWrite(this.document, 'measure-paste', () => {
        const root = $getRoot();
        for (let i = 0; i < batch; i += 1) {
          root.append($createParagraphNode().append($createTextNode(`p${from + i}`)));
          root.append($createParagraphNode());
        }
        if (closing) {
          root.append($createParagraphNode().append($createTextNode(last)));
          root.append($createParagraphNode());
          root.append($createParagraphNode().append($createTextNode(end)));
        }
      });
      done += batch;
    }
    return (await this.noteSize()).structs;
  }

  /**
   * T9.57 storage measurement (throwaway branch): removes top-level blocks in one server write, as an undo of part of a
   * paste removes them: `pairs` pasted pairs (a paragraph and the empty paragraph after it) just before the paste's
   * closing three blocks, or with `rows` the last rows of the note's last table. With `collect` the live doc collects
   * the deleted blocks at once, as published Yjs does (the cost today); otherwise the patched Yjs keeps their skeletons.
   */
  async killBlocks(pairs: number, rows: number, collect: boolean): Promise<{ structs: number; stateBytes: number; dead: number }> {
    await this.noteSize();
    const doc = this.document as Y.Doc & { _collectKept?: boolean };
    doc._collectKept = collect;
    try {
      serverWrite(this.document, 'measure-kill', () => {
        if (rows > 0) {
          let table = $getRoot().getLastChild();
          while (table && table.getType() !== 'table') table = table.getPreviousSibling();
          if (!$isElementNode(table)) throw new Error('the note holds no table');
          const all = table.getChildren();
          for (const row of all.slice(all.length - rows)) row.remove();
          return;
        }
        const children = $getRoot().getChildren();
        const end = children.length - 3;
        for (const block of children.slice(end - 2 * pairs, end)) block.remove();
      });
    } finally {
      doc._collectKept = false;
    }
    let dead = 0;
    for (const structs of this.document.store.clients.values()) {
      for (const struct of structs) if (struct instanceof Y.Item && struct.deleted && struct.parentSub === null && struct.content instanceof Y.ContentType) dead += 1;
    }
    return { structs: (await this.noteSize()).structs, stateBytes: Y.encodeStateAsUpdate(this.document).byteLength, dead };
  }

  /** A pull (A§17): the export, stored as a push base under its hash. */
  async measuredPull(): Promise<{ hash: string; markdown: string }> {
    const markdown = await this.pullMarkdown();
    return { hash: await sha256Hex(markdown), markdown };
  }

  /** A CLI or agent push through the DocDO's own `push`; with `suggest`, the same push recorded as a suggestion. */
  async measuredPush(newText: string, baseHash: string, suggest: boolean, who: string): Promise<unknown> {
    this.spills();
    return this.push({ newText, baseHash, suggest, reviewer: reviewerOf(who) });
  }

  /** A named version through `saveVersion`: the capture every auto version runs, its spill and its row. */
  async measuredVersion(name: string, who: string): Promise<unknown> {
    this.spills();
    return this.saveVersion({ name, reviewer: reviewerOf(who) });
  }

  /** A suggestion's preview through `previewSuggestion`; the hunks are counted, not returned. */
  async measuredPreview(id: string): Promise<unknown> {
    this.spills();
    const preview = await this.previewSuggestion({ id, reviewer: reviewerOf('measure') });
    if (preview.ok && 'hunks' in preview) return { ok: true, hunks: preview.hunks.length, hash: preview.hash, digest: preview.digest, closed: preview.closed ?? false };
    return preview;
  }

  /** An accept through `acceptSuggestion`, naming the hash and digest a preview gave; with neither, it previews first. */
  async measuredAccept(id: string, previewHash: string, digest: string): Promise<unknown> {
    this.spills();
    const reviewer = reviewerOf('measure');
    if (!previewHash || !digest) {
      const preview = await this.previewSuggestion({ id, reviewer });
      if (!(preview.ok && 'hunks' in preview)) return { ok: false, reason: 'not-previewed', preview };
      previewHash = preview.hash;
      digest = preview.digest;
    }
    return this.acceptSuggestion({ id, reviewer, previewHash, digest });
  }

  /** A reject through `rejectSuggestion`: only the record changes. */
  async measuredReject(id: string): Promise<unknown> {
    this.spills();
    return this.rejectSuggestion({ id, reviewer: reviewerOf('measure') });
  }

  /**
   * The base a restorer's client holds when it opens Restore: the note's state vector and each named payload's
   * (captureRestoreBase on a client that holds them all). Read in a workerd of its own, before the measured restore.
   */
  async restoreBase(): Promise<{ note: string; payloads: Record<string, string> }> {
    const { payloads } = await this.snapshotForDuplicate();
    const held: Record<string, string> = {};
    for (const [id, state] of payloads) held[id] = toBase64(Y.encodeStateVectorFromUpdate(state));
    return { note: captureRestoreBase(this.document).note, payloads: held };
  }

  /**
   * A restore of version `id` through `restoreVersion`, from the note as it is now (a restorer nobody typed past):
   * from `base` (restoreBase's answer, as JSON) where the note names payloads, else from the note's own state vector.
   */
  async measuredRestore(id: string, base: string): Promise<unknown> {
    this.spills();
    await this.noteSize();
    const held = base ? (JSON.parse(base) as { note: string; payloads: Record<string, string> }) : captureRestoreBase(this.document);
    return this.restoreVersion({ id, base: { ...held, age: 0 }, reviewer: reviewerOf('measure') });
  }

  /** What the note holds now (see Fingerprint). Reads only. */
  async fingerprint(): Promise<Fingerprint> {
    const size = await this.noteSize();
    const clocks = [...Y.decodeStateVector(Y.encodeStateVector(this.document))].sort(([a], [b]) => a - b);
    const listed = await this.listVersions({ reviewer: reviewerOf('measure') });
    const kinds = new Map<string, number>();
    if (listed.ok) for (const version of listed.versions) kinds.set(version.kind, (kinds.get(version.kind) ?? 0) + 1);
    const records = recordIds(this.document).map((id) => `${id}:${readMeta(this.document, id)?.status ?? 'unreadable'}`).sort();
    const markdown = await this.exportMarkdown();
    return {
      ...size,
      sv: textHash(clocks.map(([client, clock]) => `${client}:${clock}`).join(',')),
      stateBytes: Y.encodeStateAsUpdate(this.document).byteLength,
      export: textHash(markdown),
      versions: listed.ok ? [...kinds].sort().map(([kind, count]) => `${kind} ${count}`).join(', ') || 'none' : `unlisted (${listed.reason})`,
      records,
    };
  }

  #held: Y.Doc | null = null;

  /** Collects garbage at each server write's and export's phase (`phases.mark`), recording the phases in order. */
  tracePhases(on: boolean): string[] {
    const seen = tracedPhases.splice(0);
    phases.mark = on && collect ? (phase) => {
      tracedPhases.push(phase);
      collect();
      collect();
    } : null;
    return seen;
  }

  /** Holds a plain Y.Doc of the note's state beside the note, or releases it. Returns the copy's struct count. */
  holdCopy(on: boolean): number {
    this.#held?.destroy();
    this.#held = null;
    if (!on) return 0;
    this.#held = new Y.Doc();
    Y.applyUpdate(this.#held, Y.encodeStateAsUpdate(this.document));
    let count = 0;
    for (const structs of this.#held.store.clients.values()) count += structs.length;
    return count;
  }

  /** The note's structs per block, counted in place (T3.B31b). */
  structsPerBlock(): StructsPerBlock {
    return structsPerBlock(this.document);
  }

  /** What the note's last save fed search (`fed`), for the harness to check. */
  fed(): Fed | null {
    return fedTo.get(this.name) ?? null;
  }

  /**
   * A save of the whole note, as the debounced save runs it after an edit: one edit of the body's first character to a
   * SAVE_MARKS character it is not (the text keeps its length), then the compaction and the search feed of the edited
   * note. Throws unless search received it.
   */
  async saveNow(): Promise<number> {
    await this.noteSize();
    fedTo.delete(this.name);
    const run = firstRun(this.document.get('root', Y.XmlText));
    if (!run) throw new Error('the note holds no text to edit');
    const mark = (run.content as Y.ContentString).str.startsWith(SAVE_MARKS[0]) ? SAVE_MARKS[1] : SAVE_MARKS[0];
    const parent = run.parent as Y.XmlText;
    let offset = 0;
    for (let item = parent._start; item && item !== run; item = item.right) if (!item.deleted && item.countable) offset += item.length;
    this.document.transact(() => {
      parent.delete(offset, 1);
      parent.insert(offset, mark);
    }, 'measure-save');
    await this.onSave();
    const fed = fedTo.get(this.name);
    if (!fed?.marks.includes(mark)) throw new Error(`the save fed search ${fed ? 'the note without its edit' : 'nothing'}`);
    return structCount(this.document);
  }

  /** The note's encoded state size. */
  stateBytes(): number {
    return Y.encodeStateAsUpdate(this.document).byteLength;
  }

  /**
   * Appends rows to the note's last table, copying its last row with fresh text, until the next batch would
   * take the note's structs past `target`: a table grown by edits past what an import accepts. Each batch is a server
   * write through the same binding as an editor's. Returns the structs at the end.
   */
  async growTable(target: number): Promise<number> {
    await this.noteSize();
    const serialize = (node: LexicalNode): SerializedLexicalNode => {
      const json = node.exportJSON() as SerializedLexicalNode & { children?: SerializedLexicalNode[]; text?: string };
      if ($isElementNode(node)) json.children = node.getChildren().map(serialize);
      return json;
    };
    const retext = (json: SerializedLexicalNode & { children?: SerializedLexicalNode[]; text?: string }, row: number, cell = { at: 0 }): void => {
      if (typeof json.text === 'string') json.text = cell.at++ === 0 ? `row ${row}` : `value ${row}`;
      for (const child of json.children ?? []) retext(child, row, cell);
    };
    let rows = 0;
    for (let perRow = 16; ; ) {
      const before = (await this.noteSize()).structs;
      const batch = Math.min(1_000, Math.floor((target - before) / perRow) - 1);
      if (batch < 1) return before;
      serverWrite(this.document, 'measure-grow', () => {
        let table = $getRoot().getLastChild();
        while (table && table.getType() !== 'table') table = table.getPreviousSibling();
        if (!$isElementNode(table)) throw new Error('the note holds no table');
        const last = table.getLastChild();
        if (!last) throw new Error('the table has no rows');
        const json = serialize(last);
        for (let i = 0; i < batch; i += 1) {
          const copy = structuredClone(json);
          retext(copy, 100_000 + rows + i);
          table.append($parseSerializedNode(copy));
        }
      });
      rows += batch;
      perRow = Math.max(1, ((await this.noteSize()).structs - before) / batch);
    }
  }

  /**
   * `total` small edits at random places in the body's text, as typing corrections are: an insert or a delete of one to
   * three characters, each its own transaction, a new session (client id) every 50. Returns the note's structs after
   * every `every` edits.
   */
  async scatterEdits(total: number, every: number): Promise<number[]> {
    await this.noteSize();
    const doc = this.document;
    const root = doc.get('root', Y.XmlText);
    let seed = 12_345;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const inBody = (type: unknown): boolean => {
      for (let at = type as Y.AbstractType<unknown> | null; at; at = (at._item?.parent as Y.AbstractType<unknown> | undefined) ?? null) if (at === (root as unknown)) return true;
      return false;
    };
    let runs: Y.Item[] = [];
    const counts: number[] = [];
    for (let edit = 0; edit < total; edit += 1) {
      if (edit % 500 === 0) {
        runs = [];
        for (const structs of doc.store.clients.values()) {
          for (const struct of structs) if (struct instanceof Y.Item && !struct.deleted && struct.content instanceof Y.ContentString && inBody(struct.parent)) runs.push(struct);
        }
      }
      if (edit % 50 === 0) doc.clientID = 1 + Math.floor(random() * 2_000_000_000);
      let run = runs[Math.floor(random() * runs.length)];
      for (let tries = 0; run.deleted && tries < 20; tries += 1) run = runs[Math.floor(random() * runs.length)];
      if (run.deleted) continue;
      const parent = run.parent as Y.XmlText;
      let offset = 0;
      for (let item = parent._start; item && item !== run; item = item.right) if (!item.deleted && item.countable) offset += item.length;
      const at = Math.floor(random() * (run.length + 1));
      const length = 1 + Math.floor(random() * 3);
      doc.transact(() => {
        if (random() < 0.6 || run.length - at < length) parent.insert(offset + at, 'xyz'.slice(0, length));
        else parent.delete(offset + at, length);
      }, 'measure-edits');
      if ((edit + 1) % every === 0) counts.push(structCount(doc));
    }
    return counts;
  }
}

interface Env {
  DocDO: DurableObjectNamespace<MeasuredDocDO>;
}

/** The payload ids a note's top-level blocks name. */
function namedIds(state: Uint8Array): string[] {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return (doc.get('root', Y.XmlText).toDelta() as { insert: unknown }[])
      .map((op) => (op.insert instanceof Y.XmlElement ? op.insert.getAttribute('__regId') : undefined))
      .filter((id): id is string => typeof id === 'string');
  } finally {
    doc.destroy();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ping') return new Response('ok');
    const docId = url.searchParams.get('doc') ?? '';
    if (url.pathname === '/gc') {
      if (!collect) return new Response('gc is not exposed', { status: 501 });
      collect();
      collect();
      return new Response('ok');
    }
    if (url.pathname === '/phases') {
      return Response.json(await (await getServerByName(env.DocDO, docId)).tracePhases(url.searchParams.get('on') === '1'));
    }
    if (url.pathname === '/hold-copy') {
      const structs = await (await getServerByName(env.DocDO, docId)).holdCopy(url.searchParams.get('on') === '1');
      return Response.json({ structs });
    }
    if (url.pathname === '/wake') {
      // Addressing the DocDO starts it, which loads its stored note (onLoad): the wake alone.
      await getServerByName(env.DocDO, docId);
      return new Response('ok');
    }
    if (url.pathname === '/fed') {
      return Response.json(await (await getServerByName(env.DocDO, docId)).fed());
    }
    if (url.pathname === '/save') {
      return Response.json({ structs: await (await getServerByName(env.DocDO, docId)).saveNow() });
    }
    if (url.pathname === '/structs') {
      return Response.json(await (await getServerByName(env.DocDO, docId)).structsPerBlock());
    }
    if (url.pathname === '/state') {
      // The note's state, for a client's mirror (scripts/measure-memory.mjs deletes on one to reach the ceiling).
      const { state } = await (await getServerByName(env.DocDO, docId)).snapshotForDuplicate();
      return new Response(state);
    }
    if (url.pathname === '/state-bytes') {
      return Response.json({ stateBytes: await (await getServerByName(env.DocDO, docId)).stateBytes() });
    }
    if (url.pathname === '/create') {
      // The body is the note's markdown. A doc-cap refusal is a 413, as POST /api/docs answers it.
      const stub = await getServerByName(env.DocDO, docId);
      if (url.searchParams.has('lean')) {
        // Only the create, so its heap is the create's own (scripts/measure-memory.mjs).
        try {
          await stub.create({ folderId: 'measure', ownerId: 'measure-owner', markdown: await request.text() });
        } catch (error) {
          if (isDocCapError(error)) return Response.json({ error: 'doc-cap', limit: docLimitOf(error) }, { status: 413 });
          throw error;
        }
        return new Response('ok');
      }
      const work = linearImportStats.spent;
      try {
        await stub.create({ folderId: 'measure', ownerId: 'measure-owner', markdown: await request.text() });
      } catch (error) {
        if (isDocCapError(error)) return Response.json({ error: 'doc-cap', work: linearImportStats.spent - work }, { status: 413 });
        throw error;
      }
      const { state } = await stub.snapshotForDuplicate();
      return Response.json({ ids: namedIds(state), work: linearImportStats.spent - work, stateBytes: state.byteLength });
    }
    if (url.pathname === '/export') {
      const markdown = await (await getServerByName(env.DocDO, docId)).exportMarkdown();
      if (url.searchParams.has('lean')) return Response.json({ length: markdown.length });
      return Response.json({ bytes: new TextEncoder().encode(markdown).byteLength, hash: textHash(markdown) });
    }
    if (url.pathname === '/size') {
      return Response.json(await (await getServerByName(env.DocDO, docId)).noteSize());
    }
    if (url.pathname === '/grow-table') {
      const structs = await (await getServerByName(env.DocDO, docId)).growTable(Number(url.searchParams.get('structs')));
      return Response.json({ structs });
    }
    if (url.pathname.startsWith('/w/')) {
      // Real server-side writes on an existing note, through the DocDO's own methods (scripts/measure-memory.mjs). Each
      // answers 200 with the method's verdict, so a refusal is never mistaken for a write that ran out of heap.
      const stub = await getServerByName(env.DocDO, docId);
      const param = (name: string) => url.searchParams.get(name) ?? '';
      const write = url.pathname.slice('/w/'.length);
      if (write === 'paste') return Response.json({ structs: await stub.pastedParagraphs(Number(param('pairs')), param('last'), param('end')) });
      if (write === 'kill') return Response.json(await stub.killBlocks(Number(param('pairs') || 0), Number(param('rows') || 0), param('collect') === '1'));
      if (write === 'settle') {
        await stub.settleSave();
        return Response.json({ ok: true });
      }
      if (write === 'alarm') return Response.json({ alarm: await stub.alarmAt() });
      if (write === 'pull') return Response.json(await stub.measuredPull());
      if (write === 'push') return Response.json(await stub.measuredPush(await request.text(), param('hash'), url.searchParams.has('suggest'), param('who') || 'measure'));
      if (write === 'version') return Response.json(await stub.measuredVersion(param('name') || 'measured', param('who') || 'measure'));
      if (write === 'preview') return Response.json(await stub.measuredPreview(param('id')));
      if (write === 'accept') return Response.json(await stub.measuredAccept(param('id'), param('hash'), param('digest')));
      if (write === 'reject') return Response.json(await stub.measuredReject(param('id')));
      if (write === 'restore-base') return Response.json(await stub.restoreBase());
      if (write === 'restore') return Response.json(await stub.measuredRestore(param('id'), request.method === 'POST' ? await request.text() : ''));
      if (write === 'fingerprint') return Response.json(await stub.fingerprint());
      return new Response('not found', { status: 404 });
    }
    if (url.pathname === '/scatter') {
      const stub = await getServerByName(env.DocDO, docId);
      return Response.json(await stub.scatterEdits(Number(url.searchParams.get('edits')), Number(url.searchParams.get('every'))));
    }
    if (url.pathname === '/import-fits') {
      // Whether the converter's work budget takes the markdown, on a throwaway doc outside any DocDO.
      const doc = new Y.Doc();
      try {
        importBody(doc, await request.text());
        return Response.json({ fits: true });
      } catch (error) {
        if (error instanceof Error && error.message === IMPORT_BUDGET_SPENT) return Response.json({ fits: false });
        throw error;
      } finally {
        doc.destroy();
      }
    }
    if (url.pathname === '/work') {
      const stub = await getServerByName(env.DocDO, docId);
      return Response.json(await stub.work());
    }
    if (url.pathname.startsWith('/parties/')) {
      const forwarded = new Request(request);
      const principal = url.searchParams.get('principal') ?? 'measure';
      forwarded.headers.set(TRUSTED.principal, encodePartyPrincipal({ id: principal, kind: 'user', name: principal }));
      forwarded.headers.set(TRUSTED.role, 'editor');
      forwarded.headers.set(TRUSTED.session, `session-${principal}`);
      return (await routePartykitRequest(forwarded, env as never)) ?? new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  },
};
