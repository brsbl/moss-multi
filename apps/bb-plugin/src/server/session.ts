// The Moss session, held on the bb server so it never reaches the browser: the site's cookies, or the bearer token a
// device sign-in gives. Nothing here is ever logged or answered; `describe` is the only view of it a log may take.
import type { PluginKvStorage } from './sdk.ts';

export interface Session {
  cookies: Record<string, string>;
  bearer: string | null;
}

const KEY = 'session';
const empty = (): Session => ({ cookies: {}, bearer: null });

export class SessionStore {
  #session: Session | null = null;
  constructor(private readonly kv: PluginKvStorage) {}

  async get(): Promise<Session> {
    this.#session ??= { ...empty(), ...((await this.kv.get<Session>(KEY)) ?? {}) };
    return this.#session;
  }

  /** The headers that carry the session to the Moss site. */
  async headers(): Promise<Record<string, string>> {
    const session = await this.get();
    const cookie = Object.entries(session.cookies).map(([name, value]) => `${name}=${value}`).join('; ');
    return { ...(cookie ? { cookie } : {}), ...(session.bearer ? { authorization: `Bearer ${session.bearer}` } : {}) };
  }

  /** The site's Set-Cookie lines, applied as a browser would: a value sets, an empty or expired one clears. */
  async absorb(setCookies: string[], now = Date.now()): Promise<void> {
    if (setCookies.length === 0) return;
    const session = await this.get();
    let changed = false;
    for (const line of setCookies) {
      const [pair, ...attributes] = line.split(';');
      const at = pair.indexOf('=');
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      const expired = attributes.some((a) => /^\s*max-age\s*=\s*(0|-)/i.test(a))
        || attributes.some((a) => /^\s*expires\s*=/i.test(a) && Date.parse(a.split('=').slice(1).join('=')) < now);
      if (expired || value === '') {
        if (name in session.cookies) { delete session.cookies[name]; changed = true; }
      } else if (session.cookies[name] !== value) {
        session.cookies[name] = value;
        changed = true;
      }
    }
    if (changed) await this.kv.set(KEY, session);
  }

  async setBearer(token: string): Promise<void> {
    const session = await this.get();
    session.bearer = token;
    await this.kv.set(KEY, session);
  }

  async clear(): Promise<void> {
    this.#session = empty();
    await this.kv.set(KEY, this.#session);
  }

  /** For logs: whether a session is held, never any part of it. */
  async describe(): Promise<string> {
    const session = await this.get();
    return session.bearer ? 'device session' : Object.keys(session.cookies).length ? 'cookie session' : 'signed out';
  }
}
