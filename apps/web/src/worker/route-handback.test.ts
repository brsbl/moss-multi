// The handback door (T9.57, A§10.12 One merge rule): a protocol-2 tab, the bundle from just before the keep rule, is let
// onto its doc socket only to hand back what it holds, marked so for the DocDO; older bundles and protocol-2 REST stay
// refused. The literals are the wire's.
import { describe, expect, it, vi } from 'vitest';
import { CLIENT_PROTOCOL, OUTDATED_ERROR, PROTOCOL_HEADER, PROTOCOL_PARAM } from '@moss-multi/protocol/client-protocol';
import type { Build } from '../provenance.ts';
import { routeRequest, type PartyAuth, type RouteDeps } from './route.ts';

const HANDBACK_HEADER = 'x-moss-handback';
const HANDBACK_PROTOCOL = 2;

const BUILD: Build = {
  commit: 'a'.repeat(40),
  headSha: 'a'.repeat(40),
  dirty: false,
  diffHash: '',
  bundleHash: 'b'.repeat(64),
  clientHash: 'c'.repeat(64),
  buildTime: '2026-10-02T00:00:00.000Z',
  env: 'ci',
};
const ORIGIN = 'http://127.0.0.1:8850';
const TRUSTED = { 'x-moss-principal': 'p_real', 'x-moss-role': 'editor', 'x-moss-session': 's_real' };
const UPGRADE = {
  upgrade: 'websocket',
  connection: 'Upgrade',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-version': '13',
  'sec-websocket-protocol': 'yjs',
};

function harness(auth: PartyAuth = { ok: true, headers: TRUSTED }) {
  const forwarded: Request[] = [];
  const marker = (name: string) => vi.fn(async () => new Response(name, { headers: { 'x-handler': name } }));
  const deps: RouteDeps = {
    build: BUILD,
    testHooksAllowed: () => false,
    handleTestHook: marker('test-hook'),
    handleAuth: marker('auth'),
    handleWorkspaceSocket: marker('workspace'),
    handleApi: marker('api'),
    authenticateParty: vi.fn(async () => auth),
    routeParty: vi.fn(async (request: Request) => {
      forwarded.push(request);
      return new Response('party', { headers: { 'x-handler': 'party' } });
    }),
    refuseSocket: vi.fn((code: number) => new Response(null, { headers: { 'x-handler': 'refused', 'x-close-code': String(code) } })),
    startFetch: marker('start'),
  };
  const route = (path: string, init?: RequestInit) => routeRequest(new Request(ORIGIN + path, init), deps);
  return { deps, forwarded, route };
}

const socketPath = (protocol: number | string) => '/parties/doc-d-o/d_123?' + PROTOCOL_PARAM + '=' + protocol;

describe('the handback door', () => {
  it('forwards a protocol-2 doc socket, authenticated, with the handback header', async () => {
    const { deps, forwarded, route } = harness();
    const response = await route(socketPath(HANDBACK_PROTOCOL), { headers: UPGRADE });
    expect(response.headers.get('x-handler')).toBe('party');
    expect(deps.refuseSocket).not.toHaveBeenCalled();
    expect(deps.authenticateParty).toHaveBeenCalledWith(expect.any(Request), 'd_123');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].headers.get(HANDBACK_HEADER)).toBe('1');
    expect(forwarded[0].headers.get('x-moss-principal')).toBe('p_real');
  });

  it('closes a denied protocol-2 socket as any other, without reaching the DocDO', async () => {
    const { deps, route } = harness({ ok: false, code: 4404 });
    const response = await route(socketPath(HANDBACK_PROTOCOL), { headers: UPGRADE });
    expect(response.headers.get('x-close-code')).toBe('4404');
    expect(deps.routeParty).not.toHaveBeenCalled();
  });

  it('never marks the current protocol, and strips a handback header a client sent', async () => {
    const { forwarded, route } = harness();
    await route(socketPath(CLIENT_PROTOCOL), { headers: { ...UPGRADE, [HANDBACK_HEADER]: '1' } });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].headers.get(HANDBACK_HEADER)).toBeNull();
  });

  it.each([0, 1])('closes a protocol-%s doc socket 4426 without authenticating', async (protocol) => {
    const { deps, route } = harness();
    const response = await route(socketPath(protocol), { headers: UPGRADE });
    expect(response.headers.get('x-close-code')).toBe('4426');
    expect(deps.authenticateParty).not.toHaveBeenCalled();
    expect(deps.routeParty).not.toHaveBeenCalled();
  });

  it("answers a protocol-2 party request that is not an upgrade 426", async () => {
    const { deps, route } = harness();
    const response = await route(socketPath(HANDBACK_PROTOCOL));
    expect(response.status).toBe(426);
    expect(await response.json()).toMatchObject({ error: OUTDATED_ERROR });
    expect(deps.routeParty).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/docs/d_123/push', 'POST'],
    ['/api/docs', 'GET'],
    ['/api/workspace/ws', 'GET'],
  ])('refuses protocol-2 REST %s %s 426 before its handler', async (path, method) => {
    const { deps, route } = harness();
    const response = await route(path, { method, headers: { [PROTOCOL_HEADER]: String(HANDBACK_PROTOCOL) }, ...(method === 'POST' ? { body: '{}' } : {}) });
    expect(response.status).toBe(426);
    expect(await response.json()).toMatchObject({ error: OUTDATED_ERROR });
    expect(deps.handleApi).not.toHaveBeenCalled();
    expect(deps.handleWorkspaceSocket).not.toHaveBeenCalled();
  });
});
