import { describe, expect, it } from 'vitest';
import { createAuth } from './auth.ts';
import {
  configProblem, configuredSocialProviders, frameAncestors, frameAncestorsProblem, minPasswordLength, PLACEHOLDER_SECRET, refusalFor,
} from './config.ts';

const GOOD = { BETTER_AUTH_SECRET: 'f'.repeat(64), BETTER_AUTH_URL: 'http://127.0.0.1:8850' };
const STAGING = 'https://moss-multi-staging.example.workers.dev';

describe('fail closed', () => {
  it('serves a strong secret on loopback and on staging, with hooks only on loopback', () => {
    expect(configProblem(GOOD)).toBeNull();
    expect(configProblem({ ...GOOD, BETTER_AUTH_SECRET: 'f'.repeat(32) })).toBeNull();
    expect(configProblem({ ...GOOD, BETTER_AUTH_URL: STAGING })).toBeNull();
    expect(configProblem({ ...GOOD, MOSS_TEST_HOOKS: '1' })).toBeNull();
    expect(refusalFor(GOOD)).toBeNull();
  });

  it.each([
    ['a missing secret', { ...GOOD, BETTER_AUTH_SECRET: undefined }, /missing/],
    ['an empty secret', { ...GOOD, BETTER_AUTH_SECRET: '' }, /missing/],
    ['the placeholder secret', { ...GOOD, BETTER_AUTH_SECRET: `${PLACEHOLDER_SECRET}-0000` }, /placeholder/],
    ['a short secret', { ...GOOD, BETTER_AUTH_SECRET: 'f'.repeat(31) }, /under 32/],
    ['hooks on a non-loopback URL', { ...GOOD, BETTER_AUTH_URL: STAGING, MOSS_TEST_HOOKS: '1' }, /MOSS_TEST_HOOKS/],
    ['hooks with no BETTER_AUTH_URL', { ...GOOD, BETTER_AUTH_URL: undefined, MOSS_TEST_HOOKS: '1' }, /BETTER_AUTH_URL/],
    ['no BETTER_AUTH_URL', { ...GOOD, BETTER_AUTH_URL: undefined }, /BETTER_AUTH_URL/],
    ['a frame ancestor that is not an exact origin', { ...GOOD, MOSS_FRAME_ANCESTORS: 'https://notes.example.com/' }, /MOSS_FRAME_ANCESTORS entry 1/],
  ])('refuses %s', async (_case, env, reason) => {
    expect(PLACEHOLDER_SECRET.length).toBeGreaterThanOrEqual(32); // so the placeholder case is not a length case
    expect(configProblem(env)).toMatch(reason);
    const refusal = refusalFor(env);
    expect(refusal?.status).toBe(503);
    expect(await refusal?.json()).toEqual({ error: 'misconfigured' });
    expect(() => createAuth({ ...env, DB: {} as D1Database })).toThrow(reason);
  });
});

describe('frame ancestors', () => {
  it('takes none, or a short list of exact origins: https, or http on loopback', () => {
    for (const none of [undefined, '', ' ', ' , \n']) {
      expect(frameAncestorsProblem(none)).toBeNull();
      expect(frameAncestors({ MOSS_FRAME_ANCESTORS: none })).toEqual([]);
    }
    const list = 'https://notes.example.com, https://b.example.com:8443\nhttp://localhost:17180 http://127.0.0.1:9000';
    expect(frameAncestorsProblem(list)).toBeNull();
    expect(frameAncestors({ MOSS_FRAME_ANCESTORS: list })).toEqual(['https://notes.example.com', 'https://b.example.com:8443', 'http://localhost:17180', 'http://127.0.0.1:9000']);
    expect(configProblem({ ...GOOD, MOSS_FRAME_ANCESTORS: list })).toBeNull();
  });

  it.each([
    ['a wildcard', 'https://*.example.com'],
    ['a bare wildcard', '*'],
    ['plain http off loopback', 'http://notes.example.com'],
    ['a path', 'https://notes.example.com/app'],
    ['a trailing slash', 'https://notes.example.com/'],
    ['uppercase', 'https://Notes.example.com'],
    ['a default port', 'https://notes.example.com:443'],
    ['no scheme', 'notes.example.com'],
    ['a CSP keyword', "'self'"],
    ['another scheme', 'data:'],
    ['a directive smuggled in', 'https://notes.example.com;script-src'],
  ])('refuses %s, naming its position and never its value', (_case, entry) => {
    const problem = frameAncestorsProblem(`https://ok.example.com ${entry}`);
    expect(problem).toBe('MOSS_FRAME_ANCESTORS entry 2 is not an exact https origin');
    expect(frameAncestors({ MOSS_FRAME_ANCESTORS: `https://ok.example.com ${entry}` }), 'a bad list frames nothing').toEqual([]);
  });

  it('refuses more than ten', () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`).join(' ');
    expect(frameAncestorsProblem(eleven)).toMatch(/more than 10/);
  });
});

describe('password minimum', () => {
  it('is 8 on loopback and 12 elsewhere, and is what better-auth enforces', () => {
    expect(minPasswordLength(GOOD.BETTER_AUTH_URL)).toBe(8);
    expect(minPasswordLength(STAGING)).toBe(12);
    expect(minPasswordLength(undefined)).toBe(12);
    for (const url of [GOOD.BETTER_AUTH_URL, STAGING]) {
      const auth = createAuth({ ...GOOD, BETTER_AUTH_URL: url, DB: {} as D1Database });
      expect(auth.options.emailAndPassword?.minPasswordLength).toBe(minPasswordLength(url));
    }
  });
});

describe('social providers', () => {
  it('registers a provider only when both its id and secret exist', () => {
    expect(configuredSocialProviders({})).toEqual({});
    expect(configuredSocialProviders({ GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: '' })).toEqual({});
    expect(configuredSocialProviders({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: 'secret' })).toEqual({});
    expect(Object.keys(configuredSocialProviders({ GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' }))).toEqual(['github']);
  });
});
