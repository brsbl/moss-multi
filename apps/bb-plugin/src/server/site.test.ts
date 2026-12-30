import { expect, it } from 'vitest';
import { parseSite } from './site.ts';

it('takes the Moss site as an https origin, or plain http on this machine only', () => {
  expect(parseSite('https://moss.example')).toEqual({ ok: true, origin: 'https://moss.example' });
  expect(parseSite(' https://moss.example/ ')).toEqual({ ok: true, origin: 'https://moss.example' });
  expect(parseSite('http://127.0.0.1:8787')).toEqual({ ok: true, origin: 'http://127.0.0.1:8787' });
  expect(parseSite('http://localhost:8787')).toEqual({ ok: true, origin: 'http://localhost:8787' });
  expect(parseSite('http://moss.example')).toEqual({ ok: false, reason: 'must use https' });
  expect(parseSite('https://moss.example/notes')).toEqual({ ok: false, reason: 'should be just the site, with no path' });
  expect(parseSite('https://user:pw@moss.example')).toEqual({ ok: false, reason: "can't include a user name or password" });
  expect(parseSite('javascript:alert(1)')).toEqual({ ok: false, reason: 'must use https' });
  expect(parseSite('')).toEqual({ ok: false, reason: 'unset' });
  expect(parseSite(undefined)).toEqual({ ok: false, reason: 'unset' });
});
