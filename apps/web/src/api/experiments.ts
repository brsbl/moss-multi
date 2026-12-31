// A person's experiment switches (packages/protocol/src/experiments.ts): GET /api/experiments lists the ones they
// turned on, PUT /api/experiments/:id with {"on": boolean} sets one; off removes it, freeing its place under the cap. One set per person, kept in user_prefs, the same in every
// app they sign in to; a change tells their other open tabs over the workspace channel. The server stores switches
// and never reads one, so it keeps any well-formed id, including one a newer build knows and this one doesn't.
import { waitUntil } from 'cloudflare:workers';
import { publishTo } from '@moss-multi/sync/fanout';
import { EXPERIMENTS_MAX, isExperimentId, parseExperiments } from '@moss-multi/protocol/experiments';
import type { AppEnv } from '../env.ts';
import type { AuthEnv } from '../auth/auth.ts';
import { resolvePrincipal } from '../auth/principal.ts';
import { json } from '../worker/route.ts';
import { changed, NO_STORE, notFound, readJsonObject, refuse, unauthenticated } from './respond.ts';

export type ExperimentsEnv = AuthEnv & Partial<Pick<AppEnv, 'PrincipalDO'>>;

const ITEM = /^\/api\/experiments\/([^/]+)$/;

async function read(env: ExperimentsEnv, userId: string): Promise<Record<string, boolean>> {
  const row = await env.DB.prepare('SELECT experiments FROM user_prefs WHERE user_id = ?1').bind(userId).first<{ experiments: string | null }>();
  if (!row?.experiments) return {};
  try { return parseExperiments(JSON.parse(row.experiments)); } catch { return {}; }
}

async function set(request: Request, env: ExperimentsEnv, userId: string, id: string): Promise<Response> {
  if (!isExperimentId(id)) return refuse(400, 'bad-request', 'That isn’t an experiment.');
  const body = await readJsonObject(request);
  if (!body || typeof body.on !== 'boolean') return refuse(400, 'bad-request', 'Say whether the experiment is on.');
  // One statement each, so two tabs setting different switches at once both land. A new id past the cap is refused.
  const path = `$."${id}"`;
  if (body.on) {
    const result = await env.DB.prepare(`INSERT INTO user_prefs (user_id, experiments) VALUES (?1, json_object(?2, json('true')))
      ON CONFLICT (user_id) DO UPDATE SET experiments = json_set(coalesce(experiments, '{}'), ?3, json('true'))
      WHERE json_type(coalesce(experiments, '{}'), ?3) IS NOT NULL
         OR (SELECT count(*) FROM json_each(coalesce(experiments, '{}'))) < ?4`)
      .bind(userId, id, path, EXPERIMENTS_MAX).run();
    if (!changed(result)) return refuse(409, 'too-many', 'You have too many experiments set. Turn one off you no longer use.');
  } else {
    await env.DB.prepare(`UPDATE user_prefs SET experiments = json_remove(experiments, ?2) WHERE user_id = ?1 AND experiments IS NOT NULL`)
      .bind(userId, path).run();
  }
  if (env.PrincipalDO) {
    waitUntil(publishTo({ DB: env.DB, PrincipalDO: env.PrincipalDO }, userId, { type: 'experiments' })
      .catch((error: unknown) => console.error('workspace experiments push failed', error)));
  }
  return json({ experiments: await read(env, userId) }, 200, NO_STORE);
}

export async function handleExperiments(request: Request, env: ExperimentsEnv): Promise<Response> {
  const { pathname } = new URL(request.url);
  const item = ITEM.exec(pathname);
  if (pathname !== '/api/experiments' && !item) return notFound();
  const allowed = item ? ['PUT'] : ['GET'];
  if (!allowed.includes(request.method)) return json({ error: 'method-not-allowed' }, 405, { allow: allowed.join(', ') });
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  if (principal.type !== 'user') return refuse(403, 'forbidden', 'Experiments are a person’s own setting.');
  if (item) {
    let id: string;
    try { id = decodeURIComponent(item[1]!); } catch { return refuse(400, 'bad-request', 'That isn’t an experiment.'); }
    return set(request, env, principal.id, id);
  }
  return json({ experiments: await read(env, principal.id) }, 200, NO_STORE);
}
