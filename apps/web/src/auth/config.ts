// Auth configuration checks (A§7, A§18): the Worker refuses to serve rather than run with forgeable sessions,
// test hooks reachable off loopback, or a frame list it cannot read exactly.
import type { AppEnv } from '../env.ts';

/** The template value a developer copies before setting a real one; treated as no secret at all. */
export const PLACEHOLDER_SECRET = 'dev-only-secret-not-for-production';
export const MIN_SECRET_LENGTH = 32;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isLoopbackUrl(url: string | undefined): boolean {
  try {
    return LOOPBACK.has(new URL(url ?? '').hostname);
  } catch {
    return false;
  }
}

/** better-auth's minimum password length: 8 on a loopback dev stack, 12 on every deployment. */
export function minPasswordLength(url: string | undefined): number {
  return isLoopbackUrl(url) ? 8 : 12;
}

/** At most this many sites may frame the app: the setting names a few partners, never a pattern. */
export const MAX_FRAME_ANCESTORS = 10;

const frameAncestorEntries = (value: string | undefined): string[] => (value ?? '').split(/[\s,]+/).filter(Boolean);
/** Only what an origin can hold, so no entry can carry a CSP separator, quote or wildcard (a URL host allows `;`). */
const ORIGIN_CHARS = /^https?:\/\/[a-z0-9.\-[\]:]+$/;

/**
 * Why MOSS_FRAME_ANCESTORS cannot be used, or null. Each entry must be an exact origin as a browser writes it (scheme,
 * lowercase host, port only when not the default; no path, wildcard or trailing slash), https unless loopback. Names
 * the entry by position. The list is not secret: every page's frame-ancestors header names it.
 */
export function frameAncestorsProblem(value: string | undefined): string | null {
  const entries = frameAncestorEntries(value);
  if (entries.length > MAX_FRAME_ANCESTORS) return `MOSS_FRAME_ANCESTORS lists more than ${MAX_FRAME_ANCESTORS} origins`;
  for (const [index, entry] of entries.entries()) {
    let url: URL | null;
    try {
      url = new URL(entry);
    } catch {
      url = null;
    }
    const exact = url !== null && ORIGIN_CHARS.test(entry) && url.origin === entry;
    const scheme = url?.protocol === 'https:' || (url?.protocol === 'http:' && isLoopbackUrl(entry));
    if (!exact || !scheme) return `MOSS_FRAME_ANCESTORS entry ${index + 1} is not an exact https origin`;
  }
  return null;
}

/** The origins that may frame the app; empty (the default) lets only the app frame itself. */
export function frameAncestors(env: Pick<AppEnv, 'MOSS_FRAME_ANCESTORS'>): string[] {
  return frameAncestorsProblem(env.MOSS_FRAME_ANCESTORS) === null ? frameAncestorEntries(env.MOSS_FRAME_ANCESTORS) : [];
}

export type ConfigEnv = Pick<AppEnv, 'BETTER_AUTH_SECRET' | 'BETTER_AUTH_URL' | 'MOSS_TEST_HOOKS' | 'MOSS_FRAME_ANCESTORS'>;

/** Why this env must not serve, or null. Never echoes the secret. */
export function configProblem(env: ConfigEnv): string | null {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret) return 'BETTER_AUTH_SECRET is missing';
  if (secret.startsWith(PLACEHOLDER_SECRET)) return 'BETTER_AUTH_SECRET is the placeholder';
  if (secret.length < MIN_SECRET_LENGTH) return `BETTER_AUTH_SECRET is under ${MIN_SECRET_LENGTH} characters`;
  try {
    new URL(env.BETTER_AUTH_URL ?? '');
  } catch {
    return 'BETTER_AUTH_URL is missing or not a URL';
  }
  if (env.MOSS_TEST_HOOKS === '1' && !isLoopbackUrl(env.BETTER_AUTH_URL)) {
    return 'MOSS_TEST_HOOKS=1 with a non-loopback BETTER_AUTH_URL';
  }
  return frameAncestorsProblem(env.MOSS_FRAME_ANCESTORS);
}

/** The response for every request while the env is misconfigured, or null when it may serve. */
export function refusalFor(env: ConfigEnv): Response | null {
  const problem = configProblem(env);
  if (!problem) return null;
  console.error(`refusing to serve: ${problem}`);
  return new Response(JSON.stringify({ error: 'misconfigured' }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export type SocialEnv = Pick<AppEnv, 'GITHUB_CLIENT_ID' | 'GITHUB_CLIENT_SECRET' | 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET'>;

/** OAuth providers with both an id and a secret. The server registers, and the login card renders, only these. */
type Credentials = { clientId: string; clientSecret: string };

export function configuredSocialProviders(env: SocialEnv): { github?: Credentials; google?: Credentials } {
  const providers: { github?: Credentials; google?: Credentials } = {};
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    providers.github = { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET };
  }
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    providers.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  }
  return providers;
}
