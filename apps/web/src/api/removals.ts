// Deletion events and History's dot (A§14): GET /api/docs/:id/removals lists the note's deletion events, and marks the
// note seen by the reader (History lists them as it opens); /removals/:rid returns one with the note as it was, for any
// signed-in reader; POST /removals/:rid/restored {passage} records, before the words go back, that an editor is
// restoring a passage with an ordinary edit of their own (409 already-restored when it was, or its words are back), and
// {passage, undo: true} that it never went in, and {passage, items} what it put in, so it stands while that does. Whether someone else changed the note since the reader last saw it comes on the doc socket.
// The DocDO re-authorizes the actor in its serialized write (A§8), so the Worker's role is never the last word.
import { getServerByName } from 'partyserver';
import { roleAtLeast, type Role } from '@moss-multi/protocol/roles';
import { resolvePrincipal, shareTokenOf } from '../auth/principal.ts';
import { createDb } from '../db/client.ts';
import { json } from '../worker/route.ts';
import { resolveDocAccess } from './access.ts';
import type { DocsEnv } from './docs.ts';
import { NO_STORE, notFound, readJsonObject } from './respond.ts';

export const REMOVALS_ROUTE = /^\/api\/docs\/([^/]+)\/removals(?:\/([^/]+)(\/restored)?)?$/;

/** Event ids, as the DocDO mints them. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

type Action = 'list' | 'get' | 'restored';

const FLOOR: Record<Action, Role> = { list: 'viewer', get: 'viewer', restored: 'editor' };

interface Verdict {
  ok: boolean;
  status?: number;
  reason?: string;
  removals?: unknown[];
  removal?: unknown;
}

/** /api/docs/:id/removals[/:rid[/restored]]. */
export async function handleRemovals(request: Request, env: DocsEnv, match: RegExpExecArray): Promise<Response> {
  const [, docId, rid, restored] = match;
  const action: Action = restored ? 'restored' : rid ? 'get' : 'list';
  const method = action === 'restored' ? 'POST' : 'GET';
  if (request.method !== method) return json({ error: 'method-not-allowed' }, 405, { allow: method });
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return json({ error: 'unauthenticated', message: 'Sign in to see version history' }, 401, NO_STORE);
  if (rid !== undefined && !ID.test(rid)) return json({ error: 'bad-request' }, 400, NO_STORE);
  const body = method === 'POST' ? ((await readJsonObject(request)) ?? {}) : {};
  const access = await resolveDocAccess(createDb(env.DB), principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  if (!roleAtLeast(access.role, FLOOR[action])) {
    return json({ error: 'forbidden', message: action === 'restored' ? 'Only an editor can restore.' : "You can't open this note." }, 403, NO_STORE);
  }
  const passage = (body as { passage?: unknown }).passage;
  if (action === 'restored' && (typeof passage !== 'number' || !Number.isInteger(passage) || passage < 0)) return json({ error: 'bad-request' }, 400, NO_STORE);
  const input = {
    reviewer: { id: principal.id, role: access.role },
    actor: {
      kind: principal.type,
      principalId: principal.id,
      sessionId: principal.type === 'user' ? principal.sessionId : null,
      shareToken: shareTokenOf(request),
    },
  };
  const stub = await getServerByName(env.DocDO, docId);
  let verdict: Verdict;
  if (action === 'list') verdict = (await stub.listRemovals(input)) as Verdict;
  else if (action === 'get') verdict = (await stub.getRemoval({ ...input, id: rid })) as Verdict;
  else {
    const raw = (body as { items?: { client?: unknown; from?: unknown; to?: unknown } }).items;
    const int = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    const items = raw && int(raw.client) && int(raw.from) && int(raw.to) && raw.to > raw.from ? { client: raw.client, from: raw.from, to: raw.to } : undefined;
    verdict = (await stub.removalRestored({ ...input, id: rid, passage: passage as number, byName: principal.name, undo: (body as { undo?: unknown }).undo === true, ...(items ? { items } : {}) })) as Verdict;
  }
  if (!verdict.ok) return json({ error: verdict.reason ?? 'refused' }, verdict.status ?? 409, NO_STORE);
  if (action === 'list') return json({ removals: verdict.removals ?? [] }, 200, NO_STORE);
  if (action === 'get') return json({ removal: verdict.removal }, 200, NO_STORE);
  return json({ ok: true }, 200, NO_STORE);
}
