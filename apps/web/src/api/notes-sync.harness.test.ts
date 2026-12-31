// The notes sync (packages/cli/src/notes) against the real server in the Node harness: the REST routes, the DocDO and
// PrincipalDO, real D1. Cases where the server's own text differs from what a file can hold.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { liveCredentials } from '../../../../packages/sync/src/access-epoch.ts';
import { DocDO } from '../../../../packages/sync/src/doc-do.ts';
import { d1Projections } from '../../../../packages/sync/src/doc/projections.ts';
import { PrincipalDO } from '../../../../packages/sync/src/principal-do.ts';
import { Backing, openDoc } from '../../../../packages/sync/test/harness/do-harness.ts';
import { FakeState } from '../../../../packages/sync/test/harness/workerd.ts';
import { createApi, type Api } from '../../../../packages/cli/src/api.ts';
import { restRemote } from '../../../../packages/cli/src/notes/remote.ts';
import { NotesSync } from '../../../../packages/cli/src/notes/service.ts';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { BASE, insertAgent, SECRET, signedUpUser, type TestUser } from '../test/principals.ts';
import { docAccessCheck } from '../worker/doc-access.ts';
import { handleApi } from './router.ts';

let d1: TestD1;


class NotesDocDO extends DocDO {
  static override projectionTarget = () => d1Projections(d1.db);
  static override registry = () => null;
  static override liveness = () => async (docId: string) => {
    const row = await d1.db.prepare('SELECT deleted_at FROM docs WHERE id = ?').bind(docId).first<{ deleted_at: number | null }>();
    return !row || row.deleted_at !== null;
  };
  static override access = () => docAccessCheck({ DB: d1.db });
}

class NotesPrincipalDO extends PrincipalDO {
  static override credentials = () => (sessions: string[], agents: string[]) => liveCredentials(d1.db, sessions, agents);
  static override rechecker = () => async () => undefined;
}

function namespace<T extends object>(make: (name: string) => T) {
  const made = new Map<string, T>();
  const get = (name: string) => {
    let instance = made.get(name);
    if (!instance) made.set(name, (instance = make(name)));
    return instance;
  };
  return { get, idFromName: (name: string) => ({ name, toString: () => name }) };
}

const docs = namespace((name) => openDoc(new Backing(name), NotesDocDO as never));
const docNs = { idFromName: docs.idFromName, get: (id: { name: string }) => docs.get(id.name).dobj };
/** Budgets are not what these tests are about (their own tests hold them): every token is granted. */
const metered = false;
const principals = namespace((name) => new NotesPrincipalDO(new FakeState(new Backing(name)) as never, {} as never));
const principalNs = {
  idFromName: principals.idFromName,
  get: (id: { name: string }) => new Proxy(principals.get(id.name), {
    get(target, prop) {
      if (!metered && typeof prop === 'string' && /^take\w+Token$/.test(prop)) return async () => true;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
};

let env: Parameters<typeof handleApi>[1] & { BETTER_AUTH_SECRET: string; BETTER_AUTH_URL: string };
let ada: TestUser;
let agentKey: string;
let client: Api;
let scratch: string;

const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => handleApi(new Request(input as string, init), env)) as typeof fetch;

beforeAll(async () => {
  d1 = await migratedD1();
  env = { DB: d1.db, ASSETS: d1.assets, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE, DocDO: docNs as never, PrincipalDO: principalNs as never } as never;
  ada = await signedUpUser(env, 'notes-ada', 'Ada');
  agentKey = (await insertAgent(d1.db, ada)).key;
  client = createApi({ serverUrl: BASE, token: agentKey, fetchImpl });
  scratch = mkdtempSync(join(tmpdir(), 'notes-sync-'));
}, 60_000);
afterAll(async () => {
  await d1?.dispose();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});


const serverText = async (docId: string) => new TextDecoder().decode(await client.content(docId));

describe('the notes sync against the real server', () => {
  it('an agent filling in a note that held only its title: the push lands, the note goes on, file and app agree', async () => {
    const root = mkdtempSync(join(scratch, 'notes-'));
    const stateDir = mkdtempSync(join(scratch, 'state-'));
    mkdirSync(join(root, 'Ledger'));
    const path = join(root, 'Ledger', 'Ledger.md');
    let stamp = Date.now() / 1000;
    const save = (text: string) => {
      writeFileSync(path, text);
      stamp += 2;
      utimesSync(path, stamp, stamp);
    };
    save('# Ledger\n');
    const sync = new NotesSync({ root, stateDir, remote: restRemote(client), listInApp: false });
    await sync.round();
    const st = sync.noteOf(join('Ledger', 'Ledger.md'))!;
    expect(st.stopped).toBeUndefined();
    const body = 'Alpha one two three.\n\nBravo four five six.\n';
    save('# Ledger\n\n' + body);
    for (let i = 0; i < 2; i++) await sync.syncNote(st);
    expect(st.stopped?.why).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('# Ledger\n\n' + body);
    // The server keeps the fresh note's empty paragraph after the pushed blocks: its text ends in a newline the file cannot hold.
    expect(await serverText(st.docId)).toBe(body);
    // And on: a later save lands too.
    save('# Ledger\n\n' + body.replace('three', 'three again'));
    for (let i = 0; i < 2; i++) await sync.syncNote(st);
    expect(st.stopped?.why).toBeUndefined();
    expect(await serverText(st.docId)).toContain('three again');
  });
});
