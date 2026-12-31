import { describe, expect, it, vi } from 'vitest';
import {
  asSessionAnswer, backToLabel, createAuthStore, FRAME_CHECK_PATH, frameKeepsCookies, INVITED_TAGLINE, looksLikeEmail, LOOKUP_TIMEOUT_MS, refusalMessage, RETRY_MS, safeNext,
  SIGN_OUT_PATH, UNREACHABLE, type AuthDeps, type AuthState,
} from './auth-state.ts';

const ADA = { id: 'u1', name: 'Ada', email: 'ada@example.invalid' };

function store(lookups: unknown[], respond: (path: string, init?: RequestInit) => Response | Promise<Response> = () => Response.json({})) {
  const answers = [...lookups];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => respond(String(input), init));
  const deps: AuthDeps = {
    lookup: vi.fn(async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    }),
    fetch,
    leave: vi.fn(),
    setAppState: vi.fn(),
    onHeld: vi.fn(),
    afterSignOut: vi.fn(async () => undefined),
    // Backoff waits end at once; a lookup's timeout ends only when woken, so a quick answer always beats it.
    sleep: vi.fn(async (ms: number, wake: Promise<void>) => (ms === LOOKUP_TIMEOUT_MS ? wake : undefined)),
  };
  const auth = createAuthStore(deps);
  const seen: AuthState['status'][] = [];
  auth.subscribe((state) => seen.push(state.status));
  return { auth, deps, fetch, seen };
}

describe('the auth store (the single auth-state writer)', () => {
  it('retries a failed lookup in place as degraded until the server answers, then boots on', async () => {
    const { auth, deps, seen } = store([new Error('network'), { kind: 'unavailable' }, 'garbage', { kind: 'signed-in', user: ADA }]);
    await expect(auth.resolve()).resolves.toEqual(ADA);
    expect(deps.lookup).toHaveBeenCalledTimes(4);
    expect(seen).toEqual(['degraded', 'degraded', 'degraded', 'signed-in']);
    expect(vi.mocked(deps.setAppState).mock.calls).toEqual([['degraded'], ['degraded'], ['degraded'], ['booting']]);
    const backoff = vi.mocked(deps.sleep!).mock.calls.map(([ms]) => ms).filter((ms) => ms !== LOOKUP_TIMEOUT_MS);
    expect(backoff).toEqual([1_000, 2_000, 4_000]);
  });

  it('asks again at once on retryNow instead of waiting out the backoff', async () => {
    const answers: unknown[] = [{ kind: 'unavailable' }, { kind: 'signed-in', user: ADA }];
    // No `sleep` dep: the real wait, 1 s before the second lookup.
    const lookup = vi.fn(async () => answers.shift());
    const auth = createAuthStore({ lookup, fetch: vi.fn<typeof globalThis.fetch>(), leave: vi.fn(), setAppState: vi.fn() });
    const degraded = new Promise<void>((done) => auth.subscribe((state) => state.status === 'degraded' && done()));
    const resolved = auth.resolve();
    await degraded;
    auth.retryNow();
    const raced = await Promise.race([resolved, new Promise((done) => setTimeout(() => done('still waiting'), 250))]);
    expect(raced).toEqual(ADA);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('counts a lookup that never answers as failed after the timeout, asks again, and takes a late answer', async () => {
    let answerLate: (value: unknown) => void = () => undefined;
    const hanging = [new Promise((done) => (answerLate = done))];
    const lookup = vi.fn(() => hanging.shift() ?? new Promise(() => undefined));
    const timers: { ms: number; fire: () => void }[] = [];
    const sleep = vi.fn((ms: number, wake: Promise<void>) => new Promise<void>((fire) => {
      timers.push({ ms, fire });
      void wake.then(() => fire());
    }));
    const setAppState = vi.fn();
    const auth = createAuthStore({ lookup, fetch: vi.fn<typeof globalThis.fetch>(), leave: vi.fn(), setAppState, sleep });
    const resolved = auth.resolve();

    await vi.waitFor(() => expect(timers.map((t) => t.ms), 'the first lookup is timed').toEqual([LOOKUP_TIMEOUT_MS]));
    expect(auth.get().status, 'nothing is decided while it is pending').toBe('unknown');
    timers[0].fire();
    await vi.waitFor(() => expect(auth.get().status, 'a lookup that never answers degrades in place').toBe('degraded'));
    expect(setAppState).toHaveBeenLastCalledWith('degraded');

    await vi.waitFor(() => expect(timers.map((t) => t.ms)).toEqual([LOOKUP_TIMEOUT_MS, RETRY_MS[0]]));
    timers[1].fire();
    await vi.waitFor(() => expect(lookup, 'then asks again with a new request').toHaveBeenCalledTimes(2));

    answerLate({ kind: 'signed-in', user: ADA });
    await expect(resolved, 'the abandoned lookup still answers for this boot').resolves.toEqual(ADA);
    expect(auth.get()).toEqual({ status: 'signed-in', user: ADA });
  });

  it('asks again at once on retryNow while a lookup is still waiting for its answer', async () => {
    const answers: Promise<unknown>[] = [Promise.resolve({ kind: 'unavailable' }), new Promise(() => undefined)];
    const lookup = vi.fn(() => answers.shift() ?? Promise.resolve({ kind: 'signed-in', user: ADA }));
    const sleep = vi.fn(async (ms: number, wake: Promise<void>) => (ms === LOOKUP_TIMEOUT_MS ? wake : undefined));
    const auth = createAuthStore({ lookup, fetch: vi.fn<typeof globalThis.fetch>(), leave: vi.fn(), setAppState: vi.fn(), sleep });
    const resolved = auth.resolve();
    await vi.waitFor(() => expect(lookup, 'the second lookup is in flight').toHaveBeenCalledTimes(2));
    expect(auth.get().status).toBe('degraded');
    auth.retryNow();
    const raced = await Promise.race([resolved, new Promise((done) => setTimeout(() => done('still waiting'), 250))]);
    expect(raced, 'Try again does not wait on the hung lookup').toEqual(ADA);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('says signed out only when the server says so', async () => {
    const { auth, seen } = store([{ kind: 'signed-out' }]);
    await expect(auth.resolve()).resolves.toBeNull();
    expect(seen).toEqual(['signed-out']);
  });

  it('signs out with JSON {}, stopping subscribers before the request returns, then leaves for /login', async () => {
    let release: () => void = () => undefined;
    const { auth, deps, fetch, seen } = store([{ kind: 'signed-in', user: ADA }], () => new Promise((done) => (release = () => done(Response.json({ success: true })))));
    await auth.resolve();
    const pending = auth.signOut();
    expect(auth.get().status, 'synchronously on the gesture').toBe('signing-out');
    expect(fetch).toHaveBeenCalledWith(SIGN_OUT_PATH, expect.objectContaining({ method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }));
    release();
    await expect(pending).resolves.toEqual({ ok: true });
    expect(seen).toEqual(['signed-in', 'signing-out', 'signed-out']);
    expect(deps.leave).toHaveBeenCalledWith('/login');
  });

  it('leaves for a given destination after sign-out, keeping /login as the default', async () => {
    const { auth, deps } = store([{ kind: 'signed-in', user: ADA }], () => Response.json({ success: true }));
    await auth.resolve();
    const back = `/login?next=${encodeURIComponent('/invite/abc')}`;
    await expect(auth.signOut(back)).resolves.toEqual({ ok: true });
    expect(auth.get().status).toBe('signed-out');
    expect(deps.leave).toHaveBeenCalledWith(back);
  });

  it('keeps the session when sign-out is refused', async () => {
    const { auth, deps } = store([{ kind: 'signed-in', user: ADA }], () => new Response('{}', { status: 500 }));
    await auth.resolve();
    expect(await auth.signOut()).toMatchObject({ ok: false });
    expect(auth.get()).toEqual({ status: 'signed-in', user: ADA });
    expect(deps.leave).not.toHaveBeenCalled();
    expect(deps.afterSignOut, 'what the device keeps stays: the session did not end').not.toHaveBeenCalled();
  });

  it('lets the device go of what it keeps only once the session has ended, before leaving', async () => {
    const { auth, deps } = store([{ kind: 'signed-in', user: ADA }], () => Response.json({ success: true }));
    await auth.resolve();
    vi.mocked(deps.afterSignOut!).mockImplementation(async () => { expect(deps.leave).not.toHaveBeenCalled(); });
    await expect(auth.signOut()).resolves.toEqual({ ok: true });
    expect(deps.afterSignOut).toHaveBeenCalledTimes(1);
  });

  it('asks the server when the sign-out response is lost, and leaves for /login when the session is gone', async () => {
    const lost = () => {
      throw new TypeError('Failed to fetch');
    };
    const gone = store([{ kind: 'signed-in', user: ADA }, { kind: 'signed-out' }], lost);
    await gone.auth.resolve();
    expect(await gone.auth.signOut(), 'better-auth ended the session; only its answer was lost').toEqual({ ok: true });
    expect(gone.auth.get().status).toBe('signed-out');
    expect(gone.deps.leave).toHaveBeenCalledWith('/login');

    const kept = store([{ kind: 'signed-in', user: ADA }, { kind: 'signed-in', user: ADA }], lost);
    await kept.auth.resolve();
    expect(await kept.auth.signOut(), 'the request never reached the server').toEqual({ ok: false, message: UNREACHABLE });
    expect(kept.auth.get()).toEqual({ status: 'signed-in', user: ADA });
    expect(kept.deps.leave).not.toHaveBeenCalled();
  });

  it('turns better-auth refusals into sentences', async () => {
    const { auth } = store([], () => Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' }, { status: 401 }));
    expect(await auth.signIn({ email: 'ada@example.invalid', password: 'nope' })).toEqual({ ok: false, message: 'That email and password don’t match an account.' });
    expect(refusalMessage(null, 422)).toMatch(/already exists/);
    expect(refusalMessage({ code: 'SOMETHING_NEW' }, 500)).toBe('Something went wrong. Try again.');
    // The day-long sign-up limit never tells the person to wait a moment.
    expect(refusalMessage({ code: 'TOO_MANY_SIGN_UPS' }, 429)).toMatch(/today/);
    expect(refusalMessage({ code: 'TOO_MANY_SIGN_UPS' }, 429)).not.toMatch(/moment/);
    // The pilot's allowlist (T8.P1): say why, and who can fix it.
    expect(refusalMessage({ code: 'SIGN_UP_NOT_ALLOWED' }, 403)).toBe('Sign-up here is invite-only. Ask the owner to add your email address.');
    // better-call's schema refusal names the field it rejected.
    expect(refusalMessage({ code: 'VALIDATION_ERROR', message: '[body.email] Invalid email address' }, 400)).toBe('That doesn’t look like an email address.');
    expect(refusalMessage({ code: 'VALIDATION_ERROR', message: '[body.name] Expected string' }, 400), 'another field stays generic').toBe('Something went wrong. Try again.');
  });

  it('checks an email’s shape before asking the server', () => {
    for (const ok of ['ada@example.invalid', 'a.b+c@sub.example.org']) expect(looksLikeEmail(ok), ok).toBe(true);
    for (const bad of ['ada@example', 'ada', 'ada@', '@example.invalid', 'a b@example.invalid', 'ada@@example.invalid', 'ada@example.']) {
      expect(looksLikeEmail(bad), bad).toBe(false);
    }
  });

  it('names the active password minimum when a password is too short', async () => {
    expect(refusalMessage({ code: 'PASSWORD_TOO_SHORT' }, 400, { minPasswordLength: 12 })).toBe('That password is too short. Use at least 12 characters.');
    expect(refusalMessage({ code: 'PASSWORD_TOO_SHORT' }, 400), 'with no known minimum it still asks for a longer one').toMatch(/too short/);
    const { auth } = store([], () => Response.json({ code: 'PASSWORD_TOO_SHORT', message: 'Password too short' }, { status: 400 }));
    expect(await auth.signUp({ email: 'ada@example.invalid', password: 'abc' }, { minPasswordLength: 12 })).toEqual({
      ok: false,
      message: 'That password is too short. Use at least 12 characters.',
    });
  });

  it('signs a new account in, deriving a name from the email when none is given', async () => {
    const { auth, fetch } = store([], () => Response.json({ token: 't', user: ADA }));
    expect(await auth.signUp({ email: 'ada@example.invalid', password: 'long-enough-pw', name: ' ' })).toEqual({ ok: true, user: ADA });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ email: 'ada@example.invalid', password: 'long-enough-pw', name: 'ada' });
    expect(auth.get().status).toBe('signed-in');
  });
});

describe('session answers and next paths', () => {
  it('accepts only well-formed answers', () => {
    expect(asSessionAnswer({ kind: 'signed-in', user: ADA })).toEqual({ kind: 'signed-in', user: ADA });
    expect(asSessionAnswer({ kind: 'signed-out' })).toEqual({ kind: 'signed-out' });
    for (const bad of [null, undefined, {}, { kind: 'signed-in', user: { id: '' } }, new Response('x'), 'signed-out']) {
      expect(asSessionAnswer(bad)).toEqual({ kind: 'unavailable' });
    }
  });

  it('returns only to same-origin paths, never to /login', () => {
    expect(safeNext('/d/abc?x=1#h')).toBe('/d/abc?x=1#h');
    expect(safeNext('/d/abc/../xyz?next=//evil.example#//x')).toBe('/d/xyz?next=//evil.example#//x');
    expect(safeNext('/%2F%2Fevil.example'), 'an encoded slash stays a path').toBe('/%2F%2Fevil.example');
    for (const bad of [undefined, '', 'https://evil.example/', '//evil.example/x', '/\\evil.example', '/login?next=/', '/login', '/x/../login']) {
      expect(safeNext(bad), String(bad)).toBe('/');
    }
  });

  it('says an invite is for an email without naming it, and offers the way back to a share link', () => {
    expect(INVITED_TAGLINE).toBe('You’ve been invited. Sign in or create an account with the email address this invite is for. If you’re not sure which, ask the person who invited you.');
    expect(backToLabel('/d/abc?share=00ff')).toBe('Back to the note');
    expect(backToLabel('/f/abc?share=00ff')).toBe('Back to the folder');
    for (const none of ['/', '/d/abc', '/invite/abc', '/d/abc?x=1', '/d/abc?share=']) expect(backToLabel(none), none).toBeNull();
  });

  it('never returns a path that normalizes to a protocol-relative //host', () => {
    const escapes = ['/x/..//evil.example', '/.//evil.example', '/%2e%2e//evil.example', '/a/../\\evil.example', '/..//evil.example/x?y#z', '/./\\evil.example', '/x/..//[evil'];
    for (const next of escapes) expect(safeNext(next), next).toBe('/');
  });
});

describe('an API answer that says the caller is not signed in (T9.17)', () => {
  const settles = (promise: Promise<unknown>) =>
    Promise.race([promise.then(() => 'settled', () => 'settled'), new Promise((done) => setTimeout(() => done('pending'), 50))]);
  const api = (status: number) => vi.fn<typeof globalThis.fetch>(async () => new Response('{}', { status }));

  it('asks the session once and, when it has ended, ends the tab in place and holds the call', async () => {
    const { auth, deps, seen } = store([{ kind: 'signed-in', user: ADA }, { kind: 'signed-out' }]);
    await auth.resolve();
    const fetcher = auth.sessionAware(api(401));
    const first = fetcher('/api/docs', { method: 'POST' });
    const second = fetcher('/api/folders/f1', { method: 'PATCH' });
    expect(await settles(first), 'the failed action never reports its own failure').toBe('pending');
    expect(await settles(second)).toBe('pending');
    expect(deps.lookup, 'one lookup for both').toHaveBeenCalledTimes(2);
    expect(auth.get()).toEqual({ status: 'signed-out', ended: true });
    expect(seen).toEqual(['signed-in', 'signed-out']);
    expect(deps.leave, 'the tab stays where it is').not.toHaveBeenCalled();
    expect(deps.onHeld, 'each held call lets its action go').toHaveBeenCalledTimes(2);
    expect(await settles(fetcher('/api/docs/d1/versions')), 'a later 401 in the ended tab is held too').toBe('pending');
    expect(deps.lookup).toHaveBeenCalledTimes(2);
  });

  it('keeps the session when the lookup still says signed in, or cannot answer (R10)', async () => {
    for (const answer of [{ kind: 'signed-in', user: ADA }, { kind: 'unavailable' }, new Error('network')]) {
      const { auth, deps } = store([{ kind: 'signed-in', user: ADA }, answer]);
      await auth.resolve();
      const response = await auth.sessionAware(api(401))('/api/docs', { method: 'POST' });
      expect(response.status, 'the 401 reaches its caller').toBe(401);
      expect(deps.onHeld).not.toHaveBeenCalled();
      expect(auth.get()).toEqual({ status: 'signed-in', user: ADA });
      expect(deps.leave).not.toHaveBeenCalled();
    }
  });

  it('never ends the session on a 503 or a network failure', async () => {
    const { auth, deps } = store([{ kind: 'signed-in', user: ADA }, { kind: 'signed-out' }]);
    await auth.resolve();
    expect((await auth.sessionAware(api(503))('/api/docs', { method: 'POST' })).status).toBe(503);
    const down = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(auth.sessionAware(down)('/api/docs')).rejects.toThrow('Failed to fetch');
    expect(deps.lookup, 'no lookup: only a 401 is checked').toHaveBeenCalledTimes(1);
    expect(auth.get()).toEqual({ status: 'signed-in', user: ADA });
  });

  it('leaves a signed-out link visitor’s 401 as it is', async () => {
    const { auth, deps } = store([{ kind: 'signed-out' }]);
    await auth.resolve();
    expect((await auth.sessionAware(api(401))('/api/docs/d1/content')).status).toBe(401);
    expect(deps.lookup).toHaveBeenCalledTimes(1);
    expect(auth.get()).toEqual({ status: 'signed-out' });
  });
});

describe("the framed card's cookie check", () => {
  const answers = (...kept: (boolean | 'error' | 'throw')[]) => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(FRAME_CHECK_PATH);
      const next = kept.shift();
      if (next === 'throw') throw new TypeError('offline');
      return next === 'error' ? new Response('{}', { status: 503 }) : Response.json({ kept: next });
    });
    return fetcher as unknown as typeof fetch;
  };

  it('is kept when the probe comes back, and blocked only when the second answer says it did not', async () => {
    expect(await frameKeepsCookies(answers(false, true))).toBe(true);
    expect(await frameKeepsCookies(answers(true))).toBe(true);
    expect(await frameKeepsCookies(answers(false, false))).toBe(false);
  });

  it('never blocks on a failed check: the card stays, and says what is wrong when the person signs in', async () => {
    expect(await frameKeepsCookies(answers('throw'))).toBe(true);
    expect(await frameKeepsCookies(answers(false, 'error'))).toBe(true);
    expect(await frameKeepsCookies(answers('error', 'error'))).toBe(true);
  });
});
