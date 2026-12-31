import { describe, expect, it } from 'vitest';
import { API_PATH, SOCKET_PATH, crossSite, innerPath, refuseCall, refusePage } from './guard.ts';

const h = (init: Record<string, string>) => new Headers({ host: 'bb.example', ...init });

describe('crossSite', () => {
  it('accepts the page on bb\'s own address and refuses every other sender', () => {
    expect(crossSite(h({ 'sec-fetch-site': 'same-origin', origin: 'https://bb.example' }))).toBe(false);
    expect(crossSite(h({ origin: 'https://evil.example' }))).toBe(true);
    // An HTML block's sandboxed frame is an opaque origin.
    expect(crossSite(h({ origin: 'null' }))).toBe(true);
    expect(crossSite(h({ 'sec-fetch-site': 'same-site' }))).toBe(true);
    expect(crossSite(h({ 'sec-fetch-site': 'cross-site' }))).toBe(true);
    // Behind bb connect the browser's host is the forwarded one.
    expect(crossSite(new Headers({ host: '127.0.0.1:1', 'x-forwarded-host': 'bb.example', origin: 'https://bb.example' }))).toBe(false);
  });
});

describe('refusePage', () => {
  const nav = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
  it('serves the page only to the owner, as a page or frame of bb\'s own address', () => {
    expect(refusePage('GET', h(nav), true)).toBeNull();
    expect(refusePage('GET', h({ ...nav, 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document' }), true)).toBeNull();
    expect(refusePage('GET', h(nav), false)?.reason).toBe('not-owner');
    expect(refusePage('POST', h(nav), true)?.status).toBe(405);
    expect(refusePage('GET', h({ ...nav, 'sec-fetch-site': 'cross-site' }), true)?.reason).toBe('cross-site');
  });
  it('never gives the page, and so its key, to a script', () => {
    expect(refusePage('GET', h({ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }), true)?.reason).toBe('not-a-navigation');
    expect(refusePage('GET', h({ ...nav, 'sec-fetch-dest': 'image' }), true)?.reason).toBe('not-a-page');
  });
});

describe('refuseCall', () => {
  const own = h({ 'sec-fetch-site': 'same-origin' });
  it('needs the owner, bb\'s own address and the page key', () => {
    expect(refuseCall('GET', own, true, true, '/api/workspace')).toBeNull();
    expect(refuseCall('GET', own, false, true, '/api/workspace')?.reason).toBe('not-owner');
    expect(refuseCall('GET', h({ origin: 'https://evil.example' }), true, true, '/api/workspace')?.reason).toBe('cross-site');
    expect(refuseCall('GET', h({ origin: 'null' }), true, true, '/api/workspace')?.reason).toBe('cross-site');
    expect(refuseCall('POST', own, true, false, '/api/workspace')?.reason).toBe('no-page-key');
  });
  it('says when the key a page sent has ended, so the page loads again for a new one', () => {
    const sent = h({ 'sec-fetch-site': 'same-origin', 'x-moss-next-page': 'ended-key' });
    expect(refuseCall('GET', sent, true, false, '/api/workspace')).toEqual({ status: 403, reason: 'page-ended' });
    expect(refuseCall('GET', sent, false, false, '/api/workspace')?.reason, 'only to the owner').toBe('not-owner');
  });
  it('lets the page show a note\'s picture without a key, and nothing else', () => {
    const image = h({ 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'image' });
    expect(refuseCall('GET', image, true, false, '/api/docs/d1/assets/a.png')).toBeNull();
    expect(refuseCall('GET', image, true, false, '/api/workspace')?.reason).toBe('no-page-key');
    expect(refuseCall('POST', image, true, false, '/api/docs/d1/assets/a.png')?.reason).toBe('no-page-key');
    expect(refuseCall('GET', h({ 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' }), true, false, '/api/docs/d1/assets/a.png')?.reason).toBe('no-page-key');
    expect(refuseCall('GET', h({ 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' }), true, false, '/api/docs/d1/assets/a.png')?.reason).toBe('cross-site');
  });
});

describe('innerPath', () => {
  it('carries only root paths on the Moss site that the route serves', () => {
    expect(innerPath('/api/workspace?vault=v', API_PATH)).toBe('/api/workspace?vault=v');
    expect(innerPath('/_serverFn/abc', API_PATH)).toBe('/_serverFn/abc');
    expect(innerPath('/', API_PATH)).toBeNull();
    expect(innerPath('/frame/html', API_PATH)).toBeNull();
    expect(innerPath('//evil.example/api/x', API_PATH)).toBeNull();
    expect(innerPath('/\\evil.example/api', API_PATH)).toBeNull();
    expect(innerPath('https://evil.example/api/x', API_PATH)).toBeNull();
    expect(innerPath('/api/../frame/html', API_PATH)).toBeNull();
    expect(innerPath(null, API_PATH)).toBeNull();
  });
  it('admits the two kinds of socket only', () => {
    expect(innerPath('/api/workspace/ws', SOCKET_PATH)).toBe('/api/workspace/ws');
    expect(innerPath('/parties/doc-d-o/d1', SOCKET_PATH)).toBe('/parties/doc-d-o/d1');
    expect(innerPath('/parties/doc-d-o/d1/x', SOCKET_PATH)).toBeNull();
    expect(innerPath('/api/workspace', SOCKET_PATH)).toBeNull();
  });
});
