// The DocDO of the tree this file is bundled against, served in workerd for the way-back proof
// (scripts/ci/way-back/way-back.mjs). The driver bundles this one file against this branch and against m9, so it uses
// only what both builds have. Test-only: it sets the trusted principal headers itself from the query string.
// Bundled with packages/sync/measure as its resolve directory, so its imports resolve as the measurement Workers' do.
import { toBase64 } from 'lib0/buffer';
import { getServerByName, routePartykitRequest } from 'partyserver';
import * as Y from 'yjs';
import { anchorText } from '@moss-multi/core/anchor-frame';
import { encodePartyPrincipal, TRUSTED } from '@moss-multi/protocol/sync';
import { sha256Hex } from '../src/doc/bases.ts';
import { DocDO } from '../src/doc-do.ts';

const OWNER = { id: 'ada', role: 'owner' };

/** The calls the driver may make, each a method of WayBackDocDO. */
const CALLS = new Set(['wbCreate', 'wbRead', 'wbComment', 'wbPush', 'wbSave', 'wbRestoreNewest', 'wbVector', 'wbTables']);

export class WayBackDocDO extends DocDO {
  /** Creates the note from markdown, as POST /api/docs does. */
  async wbCreate(markdown) {
    await this.create({ folderId: 'way-back', ownerId: 'ada', markdown });
    return this.wbRead();
  }

  /** What a person can read of the note: its export, its comments with the text each paints, its versions, its open suggestions. */
  async wbRead() {
    const before = Y.encodeStateVector(this.document);
    let markdown;
    try {
      markdown = await this.exportMarkdown();
    } catch (error) {
      // Names what an export that wrote to the doc wrote, so the cause can be read from the job log.
      if (!String(error).includes('wrote to the doc')) throw error;
      const wrote = Y.decodeUpdate(Y.encodeStateAsUpdate(this.document, before));
      const parentOf = (struct) => {
        const parent = struct.parent;
        if (typeof parent === 'string') return 'root ' + parent;
        if (parent && parent.client !== undefined) return 'in ' + parent.client + ':' + parent.clock;
        return 'beside ' + JSON.stringify(struct.origin ?? struct.rightOrigin);
      };
      const structs = wrote.structs.map((struct) => (struct.content ? struct.content.constructor.name : struct.constructor.name) + ' ' + parentOf(struct) + (struct.parentSub ? ' key ' + struct.parentSub : '') + (struct.content?.str !== undefined ? ' ' + JSON.stringify(struct.content.str) : struct.content?.arr ? ' ' + JSON.stringify(struct.content.arr) : ''));
      const deletes = [...wrote.ds.clients].map(([client, ranges]) => client + ':' + ranges.map((r) => r.clock + '+' + r.len).join(','));
      throw new Error(String(error) + '; it wrote ' + JSON.stringify(structs.slice(0, 40)) + ' and deleted ' + JSON.stringify(deletes.slice(0, 20)), { cause: error });
    }
    const listed = await this.listComments({ reviewer: OWNER });
    const map = this.document.getMap('comments');
    const comments = listed.ok
      ? listed.comments.map((comment) => {
        const anchor = comment.parentId === null ? map.get('a:' + comment.id) : undefined;
        return { ...comment, anchored: anchor ? anchorText(this.document, anchor) : null };
      })
      : listed;
    const versions = await this.listVersions({ reviewer: OWNER });
    const suggestions = await this.listSuggestions({ reviewer: OWNER });
    return { markdown, comments, versions, suggestions };
  }

  /** A root comment on the one place its quote is found, or a reply to parentId. */
  wbComment(id, text, quote, parentId) {
    return this.createComment(parentId ? { author: 'ada', id, text, parentId } : { author: 'ada', id, text, anchor: { quote } });
  }

  /** A CLI push of the note with each [from, to] replaced once; with suggest, as an open suggestion. */
  async wbPush(replacements, suggest) {
    const base = await this.pullMarkdown();
    let newText = base;
    for (const [from, to] of replacements) {
      if (!newText.includes(from)) return { ok: false, reason: 'the note does not hold "' + from + '"' };
      newText = newText.replace(from, to);
    }
    return this.push({
      newText, baseHash: await sha256Hex(base), suggest, authorName: 'Ada', reviewer: { id: 'ada', role: suggest ? 'suggester' : 'editor' },
    });
  }

  wbSave(name) {
    return this.saveVersion({ name, reviewer: OWNER });
  }

  /** Restores the newest version, from the note as it is now (the base a person who just opened Restore sends). */
  async wbRestoreNewest() {
    const listed = await this.listVersions({ reviewer: OWNER });
    if (!listed.ok) return { newest: null, result: listed };
    const newest = listed.versions[0];
    if (!newest) return { newest: null, result: { ok: false, reason: 'the note has no versions' } };
    const base = { note: toBase64(Y.encodeStateVector(this.document)), payloads: {}, age: 0 };
    return { newest, result: await this.restoreVersion({ id: newest.id, base, reviewer: OWNER, by: 'ada' }) };
  }

  /** The note's state vector, base64, so the driver knows when a frame has landed. */
  async wbVector() {
    await this.noteSize();
    return toBase64(Y.encodeStateVector(this.document));
  }

  /** Row counts of the DO's own tables: printed, never asserted. */
  async wbTables() {
    await this.noteSize();
    const sql = this.ctx.storage.sql;
    const counts = {};
    for (const { name } of sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()) {
      if (name.startsWith('_cf') || name.startsWith('sqlite')) continue;
      try {
        counts[name] = sql.exec('SELECT COUNT(*) AS n FROM "' + name.replaceAll('"', '""') + '"').one().n;
      } catch (error) {
        counts[name] = String(error);
      }
    }
    return counts;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ping') return new Response('ok');
    if (url.pathname === '/rpc') {
      const method = url.searchParams.get('m') ?? '';
      if (!CALLS.has(method)) return new Response('no such call', { status: 404 });
      try {
        const stub = await getServerByName(env.DocDO, url.searchParams.get('doc') ?? '');
        return Response.json((await stub[method](...(await request.json()))) ?? null);
      } catch (error) {
        return new Response(String(error?.stack ?? error), { status: 500 });
      }
    }
    if (url.pathname.startsWith('/parties/')) {
      const forwarded = new Request(request);
      const principal = url.searchParams.get('principal') ?? 'way-back';
      forwarded.headers.set(TRUSTED.principal, encodePartyPrincipal({ id: principal, kind: 'user', name: principal }));
      forwarded.headers.set(TRUSTED.role, 'editor');
      forwarded.headers.set(TRUSTED.session, 'session-' + principal);
      forwarded.headers.set(TRUSTED.resolvedAt, String(Date.now()));
      return (await routePartykitRequest(forwarded, env)) ?? new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  },
};
