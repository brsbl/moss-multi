// The one setting: the Moss site's address. It lives in the plugin's configuration in bb, never in the repository.

export const SITE_SETTING = 'siteUrl';

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** The site as an origin, or why the text is not one: https, or http on this machine only, and nothing but the site. */
export function parseSite(raw: unknown): { ok: true; origin: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, reason: 'unset' };
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "isn't a web address" };
  }
  if (url.protocol === 'http:' ? !LOOPBACK.test(url.hostname) : url.protocol !== 'https:') return { ok: false, reason: 'must use https' };
  if (url.username || url.password) return { ok: false, reason: "can't include a user name or password" };
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#\\\s@]+\/?$/i.test(text)) return { ok: false, reason: 'should be just the site, with no path' };
  return { ok: true, origin: url.origin };
}
