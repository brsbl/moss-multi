// The Moss session, held on the bb server so it never reaches the browser: the site's cookies, or the bearer token a
// device sign-in gives, kept with the site that gave them. Nothing here is ever logged or answered; `describe` is the
// only view of it a log may take.
import type { PluginKvStorage } from './sdk.ts';

export interface Session {
  /** The site the session is for; a session is never sent anywhere else. */
  site: string | null;
  cookies: Record<string, string>;
  bearer: string | null;
}

const KEY = 'session';
const empty = (): Session => ({ site: null, cookies: {}, bearer: null });

/** One request's hold on the session: what it carries up, and what its answer may change. An answer changes only the
 * session its request carried, so a late answer from a site the address has since left, or from a session since
 * dropped, changes nothing. */
export interface SessionHold {
  headers: Record<string, string>;
  /** The site's Set-Cookie lines, applied as a browser would: a value sets, an empty or expired one clears. */
  absorb(setCookies: string[], now?: number): Promise<void>;
  setBearer(token: string): Promise<void>;
  /** The site signed this session out. */
  end(): Promise<void>;
}

const headersOf = (session: Session): Record<string, string> => {
  const cookie = Object.entries(session.cookies).map(([name, value]) => `${name}=${value}`).join('; ');
  return { ...(cookie ? { cookie } : {}), ...(session.bearer ? { authorization: `Bearer ${session.bearer}` } : {}) };
};

export class SessionStore {
  /** Read once: two first calls at once share one read, so neither replaces what the other changed. */
  #session: Promise<Session> | null = null;
  /** Which session is held: one more each time a session is dropped. */
  #generation = 0;
  /** `ended` runs whenever the session is dropped: sign-out, or the site address changing. */
  constructor(private readonly kv: PluginKvStorage, private readonly ended: () => Promise<void> = async () => undefined) {}

  #get(): Promise<Session> {
    this.#session ??= this.kv.get<Session>(KEY).then((stored) => ({ ...empty(), ...(stored ?? {}) }));
    return this.#session;
  }

  /** The session for `site`: one held for another site is dropped, never sent. */
  async #for(site: string): Promise<Session> {
    const session = await this.#get();
    if (session.site === site) return session;
    const held = session.bearer !== null || Object.keys(session.cookies).length > 0;
    if (held || session.site !== null) await this.clear();
    const fresh = await this.#get();
    fresh.site = site;
    return fresh;
  }

  /** The site the session was made on, or null. */
  async site(): Promise<string | null> {
    return (await this.#get()).site;
  }

  /** A request's hold on the session for `site` (`SessionHold`). */
  async open(site: string): Promise<SessionHold> {
    const session = await this.#for(site);
    const generation = this.#generation;
    /** The session this request carried, while it is still the one held. */
    const mine = async (): Promise<Session | null> => {
      const current = await this.#get();
      return generation === this.#generation && current.site === site ? current : null;
    };
    return {
      headers: headersOf(session),
      absorb: async (setCookies, now = Date.now()) => {
        if (setCookies.length === 0) return;
        const held = await mine();
        if (held && absorbInto(held, setCookies, now)) await this.kv.set(KEY, held);
      },
      setBearer: async (token) => {
        const held = await mine();
        if (!held) return;
        held.bearer = token;
        await this.kv.set(KEY, held);
      },
      end: async () => {
        if (await mine()) await this.clear();
      },
    };
  }

  /** The headers that carry the session to `site`; none when the session is another site's. */
  async headers(site: string): Promise<Record<string, string>> {
    return (await this.open(site)).headers;
  }

  /** Drops the session, and with it every page key (`ended`): each open page must load again. */
  async clear(): Promise<void> {
    this.#generation += 1;
    const session = empty();
    this.#session = Promise.resolve(session);
    await this.kv.set(KEY, session);
    await this.ended();
  }

  /** For logs: whether a session is held, never any part of it. */
  async describe(): Promise<string> {
    const session = await this.#get();
    return session.bearer ? 'device session' : Object.keys(session.cookies).length ? 'cookie session' : 'signed out';
  }
}

/** Applies Set-Cookie lines to `session`; true when anything changed. */
function absorbInto(session: Session, setCookies: string[], now: number): boolean {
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
  return changed;
}
