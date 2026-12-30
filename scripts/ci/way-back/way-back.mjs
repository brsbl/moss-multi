#!/usr/bin/env node
// Going back to m9 over the same Durable Object storage. This branch changes how a note merges (a block someone
// removed without having seen another person's typing in it keeps those words), and brsbl must be able to serve the
// same stored notes with the m9 build and find every word and comment. In workerd, with on-disk DO storage shared by
// every run:
//   0. m9's DocDO: a note made and edited only by m9 (deletions, nested lists, a table, comments) is read and recorded.
//   1. This branch's DocDO: that note is opened without an edit and must read exactly as on m9. Then, over sockets,
//      Ada removes a line, a list item and a table row while Ben's words typed into each are held in flight, and his
//      frames are delivered after hers; comments are added on Ben's kept words and elsewhere, and an open suggestion.
//      One note is saved and left to compact; the other gets one more kept line and a named version, and workerd is
//      killed with that update still in uncompacted rows. What each note should hold is recorded: every word, every
//      comment with the text it is anchored on.
//   2. m9's DocDO again, on the same storage: each note is exported, its comments listed with their anchored text, its
//      versions listed and the newest restored; every recorded word and comment must be found before and after the
//      restore, and the m9 note must still read as m9 recorded it.
// Prints exactly what is missing and exits non-zero when anything is. Run from this repo's root with WAY_BACK_OLD set to
// an installed m9 tree (CI: git archive of origin/m9, then pnpm install --frozen-lockfile there). Environment:
// WAY_BACK_OLD (required), WAY_BACK_PORT (default 9960), WAY_BACK_DIR (work directory, default .cache/way-back).
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const NEW_TREE = fileURLToPath(new URL('../../..', import.meta.url));
const WORK = resolve(process.env.WAY_BACK_DIR ?? join(NEW_TREE, '.cache/way-back'));
const STORAGE = join(WORK, 'storage');
const PORT = Number(process.env.WAY_BACK_PORT ?? 9960);
/** y-partyserver saves 2 s after the last update (at most 10 s); the save compacts the note's rows. */
const SAVE_WAIT_MS = 6_000;
const LAND_MS = 15_000;
/** Origin of what a client applies from the server. */
const FROM_SERVER = Symbol('from-server');
/** Node's WebSocket client. */
const Socket = globalThis.WebSocket;

const problems = [];
function fail(where, message) {
  problems.push(where + ': ' + message);
  console.log('::error::' + where + ': ' + message.replaceAll('\n', ' | '));
}
const note = (line) => console.log(line);

// ---------------------------------------------------------------------------------------------------------------
// The two builds.

function buildOf(name, tree) {
  const fromSync = createRequire(join(tree, 'packages/sync/package.json'));
  const fromWrangler = createRequire(fromSync.resolve('wrangler'));
  return { name, tree, fromSync, esbuild: fromWrangler('esbuild'), workerd: fromWrangler('workerd').default, dir: join(WORK, name) };
}

/** worker.mjs bundled against the build's own tree, as scripts/measure-converter.mjs bundles the measurement Workers. */
async function bundle(build) {
  const vendor = join(build.tree, 'vendor/moss/packages');
  const aliases = [
    [/^@moss\/shared$/, vendor + '/shared/src/index.ts'],
    [/^@moss\/shared\//, vendor + '/shared/src/'],
    [/^@\//, vendor + '/shared/src/'],
    [/^@moss-desktop\//, vendor + '/desktop/src/'],
    [/^@moss-multi\/host\//, build.tree + '/apps/web/src/host/'],
  ];
  const plugin = {
    name: 'moss-aliases',
    setup(esbuild) {
      esbuild.onResolve({ filter: /^@(moss\/shared|moss-desktop\/|moss-multi\/host\/|\/)/ }, async (args) => {
        for (const [pattern, target] of aliases) {
          if (!pattern.test(args.path)) continue;
          const path = args.path.replace(pattern, target);
          const result = await esbuild.resolve(path.startsWith('/') ? path : './' + path, { resolveDir: args.resolveDir, kind: args.kind });
          return result.errors.length ? { errors: result.errors } : { path: result.path };
        }
        return undefined;
      });
    },
  };
  mkdirSync(build.dir, { recursive: true });
  await build.esbuild.build({
    stdin: { contents: readFileSync(join(HERE, 'worker.mjs'), 'utf8'), resolveDir: join(build.tree, 'packages/sync/measure'), sourcefile: 'way-back-worker.mjs', loader: 'js' },
    outfile: join(build.dir, 'worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    target: 'es2022',
    external: ['node:*', 'cloudflare:*'],
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [plugin],
    logLevel: 'error',
  });
  writeFileSync(join(build.dir, 'workerd.capnp'), config());
}

/** Both builds' workerd config is the same: one Worker, its SQLite-backed DocDO in STORAGE, so each opens the other's notes. */
function config() {
  return 'using Workerd = import "/workerd/workerd.capnp";\n\n' +
    'const config :Workerd.Config = (\n' +
    '  services = [\n' +
    '    (name = "main", worker = .wayBack),\n' +
    '    (name = "disk", disk = (path = ' + JSON.stringify(STORAGE) + ', writable = true)),\n' +
    '  ],\n' +
    '  sockets = [(name = "http", address = "127.0.0.1:' + PORT + '", http = (), service = "main")],\n' +
    ');\n\n' +
    'const wayBack :Workerd.Worker = (\n' +
    '  modules = [(name = "worker.js", esModule = embed "worker.js")],\n' +
    '  compatibilityDate = "2025-09-02",\n' +
    '  compatibilityFlags = ["nodejs_compat"],\n' +
    '  durableObjectNamespaces = [(className = "WayBackDocDO", uniqueKey = "way-back-docdo", enableSql = true)],\n' +
    '  durableObjectStorage = (localDisk = "disk"),\n' +
    '  bindings = [(name = "DocDO", durableObjectNamespace = (className = "WayBackDocDO"))],\n' +
    ');\n';
}

async function assertFree(port) {
  await new Promise((done, reject) => {
    const server = createServer();
    server.once('error', (error) => reject(new Error('port ' + port + ' is taken (' + error.code + '); set WAY_BACK_PORT')));
    server.listen(port, '127.0.0.1', () => server.close(done));
  });
}

async function start(build) {
  await assertFree(PORT);
  const child = spawn(build.workerd, ['serve', '--experimental', join(build.dir, 'workerd.capnp')], { cwd: build.dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const logs = { value: '' };
  const keep = (chunk) => {
    logs.value = (logs.value + chunk).slice(-64_000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const server = { build, child, logs, clients: [], origin: 'http://127.0.0.1:' + PORT, kit: await kitOf(build) };
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(build.name + ' workerd exited before it served\n' + logs.value.slice(-4_000));
    try {
      if ((await fetch(server.origin + '/ping', { headers: { connection: 'close' }, signal: AbortSignal.timeout(2_000) })).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(build.name + ' workerd did not serve in 60 s\n' + logs.value.slice(-4_000));
    await sleep(100);
  }
  note('[' + build.name + '] workerd serving on the shared storage');
  return server;
}

/** Stops workerd. SIGKILL leaves whatever the DocDO had not compacted in its update rows. */
async function stop(server, signal = 'SIGTERM') {
  if (signal !== 'SIGKILL') for (const client of server.clients) client.close();
  if (server.child.exitCode !== null) return;
  const exited = new Promise((done) => server.child.once('exit', done));
  const kill = (how) => {
    try {
      process.kill(-server.child.pid, how);
    } catch {
      server.child.kill(how);
    }
  };
  kill(signal);
  if (!(await Promise.race([exited.then(() => true), sleep(10_000).then(() => false)]))) {
    kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);
  }
  for (const client of server.clients) client.close();
  note('[' + server.build.name + '] workerd stopped (' + signal + ')');
}

async function rpc(server, doc, method, ...args) {
  const response = await fetch(server.origin + '/rpc?doc=' + encodeURIComponent(doc) + '&m=' + method, {
    method: 'POST', body: JSON.stringify(args), headers: { connection: 'close' }, signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error('[' + server.build.name + '] ' + method + ' on ' + doc + ': HTTP ' + response.status + ' ' + text.slice(0, 1_500));
  return JSON.parse(text);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------------------------------------------------------
// Clients: a Y.Doc per person on a real doc socket, with that build's Yjs, as that build's browser bundle holds one.
// Edits are made on the Lexical binding's Yjs tree (a block is an XmlText with a __type attribute), as the binding
// writes them: a removed block is one delete of its embed, typing is an insert into the block's text.

async function kitOf(build) {
  const Y = build.fromSync('yjs');
  const sync = build.fromSync('y-protocols/sync');
  const encoding = build.fromSync('lib0/encoding');
  const decoding = build.fromSync('lib0/decoding');
  const { CUSTOM_PREFIX } = await import(pathToFileURL(join(build.tree, 'packages/protocol/src/sync.ts')).href);
  const { CLIENT_PROTOCOL, PROTOCOL_PARAM } = await import(pathToFileURL(join(build.tree, 'packages/protocol/src/client-protocol.ts')).href);
  return { Y, sync, encoding, decoding, CUSTOM_PREFIX, CLIENT_PROTOCOL, PROTOCOL_PARAM };
}

let sockets = 0;

class Client {
  constructor(server, doc, name) {
    this.server = server;
    this.kit = server.kit;
    this.docId = doc;
    this.name = name;
    this.doc = new this.kit.Y.Doc();
    this.held = false;
    this.outbox = [];
    this.inbox = [];
    this.refusals = [];
    this.closed = null;
    this.ws = null;
  }

  static async open(server, doc, name) {
    const client = new Client(server, doc, name);
    server.clients.push(client);
    await client.connect();
    return client;
  }

  async connect() {
    const { CLIENT_PROTOCOL, PROTOCOL_PARAM, encoding, sync } = this.kit;
    sockets += 1;
    const url = this.server.origin.replace(/^http/, 'ws') + '/parties/doc-d-o/' + encodeURIComponent(this.docId) +
      '?_pk=' + this.name + '-' + sockets + '&principal=' + this.name + '&' + PROTOCOL_PARAM + '=' + CLIENT_PROTOCOL;
    const ws = new Socket(url);
    ws.binaryType = 'arraybuffer';
    await new Promise((done, reject) => {
      ws.addEventListener('open', done, { once: true });
      ws.addEventListener('error', () => reject(new Error(this.name + "'s socket did not open")), { once: true });
    });
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      if (this.held) this.inbox.push(event.data);
      else this.receive(event.data);
    });
    ws.addEventListener('close', (event) => {
      this.closed = event.code + ' ' + event.reason;
    });
    this.doc.on('update', (update, origin) => {
      if (origin === FROM_SERVER) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      sync.writeUpdate(encoder, update);
      this.send(encoding.toUint8Array(encoder));
    });
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    sync.writeSyncStep1(encoder, this.doc);
    this.send(encoding.toUint8Array(encoder));
    if (!(await caughtUp(this))) throw new Error(this.name + ' did not receive the note');
  }

  send(frame) {
    if (this.held) this.outbox.push(frame);
    else if (this.ws.readyState === Socket.OPEN) this.ws.send(frame);
  }

  receive(data) {
    const { CUSTOM_PREFIX, decoding, encoding, sync } = this.kit;
    if (typeof data === 'string') {
      if (!data.startsWith(CUSTOM_PREFIX)) return;
      const event = JSON.parse(data.slice(CUSTOM_PREFIX.length));
      if (event.t === 'write-refused') this.refusals.push(event);
      return;
    }
    const decoder = decoding.createDecoder(new Uint8Array(data));
    if (decoding.readVarUint(decoder) !== 0) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    sync.readSyncMessage(decoder, encoder, this.doc, FROM_SERVER);
    if (encoding.length(encoder) > 1) this.send(encoding.toUint8Array(encoder));
  }

  /** Holds this client's frames in flight, both ways, as a slow or dropped socket does. */
  hold() {
    this.held = true;
  }

  /** Delivers what was held: this client's frames first, then what the server sent meanwhile. */
  release() {
    this.held = false;
    for (const frame of this.outbox.splice(0)) this.ws.send(frame);
    for (const data of this.inbox.splice(0)) this.receive(data);
  }

  close() {
    if (this.ws && this.ws.readyState === Socket.OPEN) this.ws.close(1000);
  }
}

function covers(a, b) {
  for (const [client, clock] of b) if ((a.get(client) ?? 0) < clock) return false;
  return true;
}

async function serverVector(server, doc) {
  return server.kit.Y.decodeStateVector(new Uint8Array(Buffer.from(await rpc(server, doc, 'wbVector'), 'base64')));
}

/** Whether the server has everything the client made, within LAND_MS. */
async function landed(client) {
  const { Y } = client.kit;
  const deadline = Date.now() + LAND_MS;
  while (Date.now() < deadline) {
    if (covers(await serverVector(client.server, client.docId), Y.decodeStateVector(Y.encodeStateVector(client.doc)))) return true;
    await sleep(100);
  }
  return false;
}

/** Whether the client has everything the server holds, within LAND_MS. */
async function caughtUp(client) {
  const { Y } = client.kit;
  const deadline = Date.now() + LAND_MS;
  while (Date.now() < deadline) {
    if (covers(Y.decodeStateVector(Y.encodeStateVector(client.doc)), await serverVector(client.server, client.docId))) return true;
    await sleep(100);
  }
  return false;
}

function embeds(xml) {
  const out = [];
  let index = 0;
  for (const op of xml.toDelta()) {
    if (typeof op.insert === 'string') index += op.insert.length;
    else {
      out.push({ node: op.insert, index });
      index += 1;
    }
  }
  return out;
}

function textOf(Y, node) {
  if (!(node instanceof Y.XmlText)) return '';
  return node.toDelta().map((op) => (typeof op.insert === 'string' ? op.insert : textOf(Y, op.insert))).join('');
}

/** The innermost block of the given type whose text holds the given words. */
function findBlock(client, type, contains) {
  const { Y } = client.kit;
  const search = (xml) => {
    for (const { node } of embeds(xml)) {
      if (!(node instanceof Y.XmlText)) continue;
      const inner = search(node);
      if (inner) return inner;
      const kind = node.getAttribute('__type');
      if ((typeof type === 'string' ? kind === type : type.test(String(kind))) && textOf(Y, node).includes(contains)) return node;
    }
    return null;
  };
  const found = search(client.doc.get('root', Y.XmlText));
  if (!found) throw new Error(client.name + ' finds no ' + type + ' holding "' + contains + '"');
  return found;
}

/** The block element of the given type (a decorator, such as a code block) whose attribute holds the given words. */
function findElement(client, type, attribute, contains) {
  const { Y } = client.kit;
  const search = (xml) => {
    for (const { node } of embeds(xml)) {
      if (node instanceof Y.XmlElement && node.getAttribute('__type') === type && String(node.getAttribute(attribute)).includes(contains)) return node;
      if (node instanceof Y.XmlText) {
        const inner = search(node);
        if (inner) return inner;
      }
    }
    return null;
  };
  const found = search(client.doc.get('root', Y.XmlText));
  if (!found) throw new Error(client.name + ' finds no ' + type + ' whose ' + attribute + ' holds "' + contains + '"');
  return found;
}

/** The first block under this one (itself included) that holds text directly: where a caret in it types. */
function textBlock(Y, block) {
  if (block.toDelta().some((op) => typeof op.insert === 'string')) return block;
  for (const { node } of embeds(block)) {
    if (!(node instanceof Y.XmlText)) continue;
    const inner = textBlock(Y, node);
    if (inner) return inner;
  }
  return null;
}

function removeBlock(client, block) {
  const parent = block._item.parent;
  const at = embeds(parent).find((entry) => entry.node === block);
  client.doc.transact(() => parent.delete(at.index, 1));
}

function typeAtEnd(client, block, text) {
  const target = textBlock(client.kit.Y, block);
  if (!target) throw new Error('no text to type into');
  client.doc.transact(() => target.insert(target.length, text));
}

function deleteText(client, block, text) {
  let index = 0;
  for (const op of block.toDelta()) {
    if (typeof op.insert === 'string' && op.insert.includes(text)) {
      client.doc.transact(() => block.delete(index + op.insert.indexOf(text), text.length));
      return;
    }
    index += typeof op.insert === 'string' ? op.insert.length : 1;
  }
  throw new Error('no run holds "' + text + '"');
}

// ---------------------------------------------------------------------------------------------------------------
// What a note holds, and what is missing from it.

function words(markdown) {
  const counts = new Map();
  for (const word of markdown.match(/[\p{L}\p{N}]+/gu) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

/** Each expected word (and each required one) the markdown lacks, or holds fewer times. */
function missingWords(markdown, expected, required) {
  const have = words(markdown);
  const want = new Map(expected);
  for (const word of required) want.set(word, Math.max(want.get(word) ?? 0, 1));
  const missing = [];
  for (const [word, count] of want) {
    const got = have.get(word) ?? 0;
    if (got < count) missing.push(count > 1 ? word + ' (' + got + ' of ' + count + ')' : word);
  }
  return missing;
}

/** Each expected comment the listing lacks, or lists with other text or anchored on other text. */
function missingComments(listed, expected) {
  if (!Array.isArray(listed)) return ['the comments could not be listed: ' + JSON.stringify(listed)];
  const missing = [];
  for (const want of expected) {
    const got = listed.find((comment) => comment.id === want.id);
    if (!got) {
      missing.push(want.id + ' (' + JSON.stringify(want.text) + ') is not listed');
      continue;
    }
    if (got.text !== want.text) missing.push(want.id + ' reads ' + JSON.stringify(got.text) + ', not ' + JSON.stringify(want.text));
    if ((got.parentId ?? null) !== want.parentId) missing.push(want.id + ' is under ' + got.parentId + ', not ' + want.parentId);
    if (want.parentId === null && got.anchored !== want.anchored) {
      missing.push(want.id + ' is anchored on ' + JSON.stringify(got.anchored) + ' (status ' + got.status + '), not ' + JSON.stringify(want.anchored));
    }
  }
  return missing;
}

const plainComments = (listed) => (Array.isArray(listed)
  ? listed.map(({ id, parentId, author, text, quote, status, resolved, createdAt, anchored }) => ({ id, parentId, author, text, quote, status, resolved, createdAt, anchored }))
  : listed);

function differences(a, b) {
  const left = a.split('\n');
  const right = b.split('\n');
  const out = [];
  for (let i = 0; i < Math.max(left.length, right.length) && out.length < 20; i += 1) {
    if (left[i] !== right[i]) out.push('line ' + (i + 1) + ': ' + JSON.stringify(left[i] ?? null) + ' became ' + JSON.stringify(right[i] ?? null));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The notes.

const M9_NOTE = 'm9-only';
const M9_MARKDOWN = [
  '# Only m9', '',
  'Intro paragraph with sparrows and finches.', '',
  '- Outer one',
  '  - Inner one A',
  '  - Inner one B goes',
  '    - Deep item',
  '- Outer two', '',
  '| Col A | Col B |',
  '| --- | --- |',
  '| a1 | b1 |',
  '| a2 goes | b2 |',
  '| a3 | b3 |', '',
  'A paragraph that goes entirely.', '',
  'Final words with ravens.', '',
].join('\n');

const KEPT_MARKDOWN = [
  '# Way back', '',
  'Keep this opening sentence about lanterns.', '',
  'Alpha line that Ada removes.', '',
  'Steady paragraph with anchorword for a comment elsewhere.', '',
  '- Gamma item stays',
  '- Delta item Ada removes',
  '- Epsilon item stays', '',
  '| Name | Value |',
  '| --- | --- |',
  '| keeprow | one |',
  '| zeta row Ada removes | two |', '',
  '## Heading Ada removes', '',
  '> Quote line Ada removes', '',
  '```', 'code line Ada removes', '```', '',
  '- [ ] Check item Ada removes',
  '- [ ] Check item stays', '',
  '- Outer item stays',
  '  - Nested item Ada removes', '',
  '```moss-callout', 'info', 'Callout words Ada removes', '```', '',
  ':::tabs', '=== First', 'Tab panel Ada removes', '=== Second', 'Second panel stays', ':::', '',
  'Late line that Ada removes before the stop.', '',
  'Closing paragraph about harbors.', '',
].join('\n');

/** Ben's words, each typed into a block Ada removes without having seen them. */
const KEPT = [
  { what: 'a line', type: 'paragraph', block: 'Alpha line', word: 'benkeptline' },
  { what: 'a list item', type: 'listitem', block: 'Delta item', word: 'benkeptitem' },
  { what: 'a table row', type: 'tablerow', block: 'zeta row', word: 'benkeptcell' },
  { what: 'a heading', type: 'heading', block: 'Heading Ada', word: 'benkeptheading' },
  { what: 'a quote', type: 'quote', block: 'Quote line', word: 'benkeptquote' },
  // A code block's text lives in its payload doc, not in the note: a removal leaves it withheld there, not kept in the
  // note (docs/ARCHITECTURE.md §10.12, blocks whose text is not typed content). The note still holds code blocks for m9.
  { what: 'a checklist item', type: 'listitem', block: 'Check item Ada', word: 'benkeptcheck' },
  { what: 'a nested list item', type: 'listitem', block: 'Nested item', word: 'benkeptnested' },
  { what: 'a callout', type: /callout/, block: 'Callout words', word: 'benkeptcallout' },
  { what: 'a tab panel', type: /^tab(?!le)/, block: 'Tab panel', word: 'benkepttab' },
];
const LATE = { what: 'a line, left in update rows', type: 'paragraph', block: 'Late line', word: 'benkeptlate' };

const keptComments = () => [
  { id: 'c-kept', parentId: null, text: "On Ben's kept words", anchored: KEPT[0].word },
  { id: 'c-else', parentId: null, text: 'On a sentence nobody removed', anchored: 'anchorword for a comment elsewhere' },
  { id: 'r-else', parentId: 'c-else', text: 'A reply', anchored: null },
];

/** Ada removes the block while Ben's typing into it is held; his frames reach the server after hers. */
async function keepWords(where, ada, ben, kept) {
  ben.hold();
  if (kept.attribute) {
    const element = findElement(ben, kept.type, kept.attribute, kept.block);
    ben.doc.transact(() => element.setAttribute(kept.attribute, String(element.getAttribute(kept.attribute)) + ' ' + kept.word));
    removeBlock(ada, findElement(ada, kept.type, kept.attribute, kept.block));
  } else {
    typeAtEnd(ben, findBlock(ben, kept.type, kept.block), ' ' + kept.word);
    removeBlock(ada, findBlock(ada, kept.type, kept.block));
  }
  if (!(await landed(ada))) fail(where, "Ada's removal of " + kept.what + ' did not land; refusals: ' + JSON.stringify(ada.refusals));
  ben.release();
  if (!(await landed(ben))) fail(where, "Ben's held words in " + kept.what + ' did not land; refusals: ' + JSON.stringify(ben.refusals) + ', socket ' + (ben.closed ?? 'open'));
  await caughtUp(ada);
  await caughtUp(ben);
}

/** Steps 1-2 on this branch's build: a kept-words note, recorded as it should be read later. */
async function makeKeptNote(server, doc, late) {
  const where = 'this branch, ' + doc;
  await rpc(server, doc, 'wbCreate', KEPT_MARKDOWN);
  const ada = await Client.open(server, doc, 'ada');
  const ben = await Client.open(server, doc, 'ben');
  const kept = late ? [...KEPT, LATE] : KEPT;
  for (const one of KEPT) await keepWords(where, ada, ben, one);
  const comments = keptComments();
  for (const comment of comments) {
    const result = await rpc(server, doc, 'wbComment', comment.id, comment.text, comment.anchored, comment.parentId);
    if (!result.ok) fail(where, 'comment ' + comment.id + ' on ' + JSON.stringify(comment.anchored ?? comment.parentId) + ' was refused: ' + JSON.stringify(result));
  }
  const suggested = await rpc(server, doc, 'wbPush', [['lanterns', 'lamps']], true);
  if (!suggested.ok) fail(where, 'the suggestion was refused: ' + JSON.stringify(suggested));
  if (!late) {
    const saved = await rpc(server, doc, 'wbSave', 'way back');
    if (!saved.ok) fail(where, 'the named version was refused: ' + JSON.stringify(saved));
    ada.close();
    ben.close();
    await sleep(SAVE_WAIT_MS);
  } else {
    await sleep(SAVE_WAIT_MS);
    await keepWords(where, ada, ben, LATE);
    const saved = await rpc(server, doc, 'wbSave', 'way back');
    if (!saved.ok) fail(where, 'the named version was refused: ' + JSON.stringify(saved));
  }
  const read = await rpc(server, doc, 'wbRead');
  note('[this-branch] ' + doc + ' tables before the stop: ' + JSON.stringify(await rpc(server, doc, 'wbTables')));
  note('[this-branch] ' + doc + ' export:\n' + read.markdown);
  note('[this-branch] ' + doc + ' comments: ' + JSON.stringify(plainComments(read.comments)));
  for (const one of kept) {
    if (!words(read.markdown).has(one.word)) fail(where, "Ben's words in " + one.what + ' Ada removed are not kept: "' + one.word + '" is missing from the export');
  }
  for (const line of missingComments(read.comments, comments)) fail(where, 'comment ' + line);
  if (read.suggestions?.suggestions?.length !== 1) fail(where, 'expected one open suggestion, listed ' + JSON.stringify(read.suggestions));
  return { doc, words: [...words(read.markdown)], required: kept.map((one) => one.word), comments, suggestions: 1 };
}

/** Step 0 on m9: a note made and edited only by m9. */
async function makeM9Note(server) {
  const where = 'm9, ' + M9_NOTE;
  await rpc(server, M9_NOTE, 'wbCreate', M9_MARKDOWN);
  const cy = await Client.open(server, M9_NOTE, 'cy');
  deleteText(cy, findBlock(cy, 'paragraph', 'Intro paragraph'), ' and finches');
  removeBlock(cy, findBlock(cy, 'listitem', 'Inner one B goes'));
  removeBlock(cy, findBlock(cy, 'tablerow', 'a2 goes'));
  removeBlock(cy, findBlock(cy, 'paragraph', 'A paragraph that goes'));
  typeAtEnd(cy, findBlock(cy, 'listitem', 'Outer two'), ' and more');
  if (!(await landed(cy))) fail(where, "the m9 client's edits did not land: " + JSON.stringify(cy.refusals));
  const comments = [['m-ravens', 'On the ravens', 'Final words with ravens', null], ['m-inner', 'On an inner item', 'Inner one A', null], ['m-reply', 'A reply', null, 'm-ravens']];
  for (const [id, text, quote, parentId] of comments) {
    const result = await rpc(server, M9_NOTE, 'wbComment', id, text, quote, parentId);
    if (!result.ok) fail(where, 'comment ' + id + ' was refused: ' + JSON.stringify(result));
  }
  const pushed = await rpc(server, M9_NOTE, 'wbPush', [['sparrows', 'swallows']], false);
  if (!pushed.ok) fail(where, 'the push was refused: ' + JSON.stringify(pushed));
  cy.close();
  await sleep(SAVE_WAIT_MS);
  const read = await rpc(server, M9_NOTE, 'wbRead');
  note('[m9] ' + M9_NOTE + ' export:\n' + read.markdown);
  note('[m9] ' + M9_NOTE + ' comments: ' + JSON.stringify(plainComments(read.comments)));
  for (const gone of ['finches', 'goes', 'entirely']) if (words(read.markdown).has(gone)) fail(where, 'the deleted word "' + gone + '" is still in the export');
  return { markdown: read.markdown, comments: plainComments(read.comments) };
}

/** Part 4: the m9 note reads exactly as m9 recorded it. */
function sameAsM9(where, recorded, read) {
  if (read.markdown !== recorded.markdown) fail(where, 'the m9 note exports differently:\n  ' + differences(recorded.markdown, read.markdown).join('\n  '));
  const comments = JSON.stringify(plainComments(read.comments));
  if (comments !== JSON.stringify(recorded.comments)) fail(where, 'the m9 note lists other comments:\n  m9 recorded ' + JSON.stringify(recorded.comments) + '\n  read now    ' + comments);
  if (read.markdown === recorded.markdown && comments === JSON.stringify(recorded.comments)) note('[' + where + '] reads exactly as m9 recorded it');
}

/** Step 3: one kept-words note read by m9, before and after restoring its newest version. */
async function checkOnM9(server, recorded) {
  const where = 'm9 going back, ' + recorded.doc;
  const check = (when, read) => {
    const missing = missingWords(read.markdown, recorded.words, recorded.required);
    if (missing.length) fail(where + ', ' + when, 'words missing from the export: ' + missing.join(', '));
    for (const line of missingComments(read.comments, recorded.comments)) fail(where + ', ' + when, 'comment ' + line);
    if (!missing.length) note('[m9] ' + recorded.doc + ' ' + when + ': every recorded word is in the export');
  };
  let before;
  try {
    before = await rpc(server, recorded.doc, 'wbRead');
  } catch (error) {
    fail(where, 'the read failed: ' + String(error?.message ?? error));
    return;
  }
  note('[m9] ' + recorded.doc + ' export:\n' + before.markdown);
  note('[m9] ' + recorded.doc + ' comments: ' + JSON.stringify(plainComments(before.comments)));
  check('before the restore', before);
  const open = before.suggestions?.suggestions?.length ?? 0;
  if (open !== recorded.suggestions) fail(where, 'expected ' + recorded.suggestions + ' open suggestion, listed ' + JSON.stringify(before.suggestions));
  const versions = before.versions?.versions;
  if (!Array.isArray(versions) || versions.length === 0) fail(where, 'no versions are listed: ' + JSON.stringify(before.versions));
  else note('[m9] ' + recorded.doc + ' versions: ' + versions.map((v) => v.kind + (v.name ? ' "' + v.name + '"' : '') + ' ' + new Date(v.createdAt).toISOString()).join('; '));
  const restored = await rpc(server, recorded.doc, 'wbRestoreNewest');
  note('[m9] ' + recorded.doc + ' restore of the newest version: ' + JSON.stringify(restored));
  if (!restored.result?.ok) fail(where, 'restoring the newest version was refused: ' + JSON.stringify(restored.result));
  const after = await rpc(server, recorded.doc, 'wbRead');
  if (after.markdown !== before.markdown) note('[m9] ' + recorded.doc + ' export after the restore:\n' + after.markdown);
  check('after the restore', after);
}

// ---------------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------------
// Every note shape the converter fixtures hold: made on this branch, edited once (its first edit, which switches it to
// the new form) with Ben's words kept in a paragraph Ada removed where the note has one, then read on m9, which must
// export it exactly as this branch did.

const FIXTURES = join(NEW_TREE, 'packages/sync/src/converter/fixtures');
const SHAPE_WORD = 'benkeptshape';
const ADA_WORD = 'adashapeword';

/** The last top-level paragraph with text, as an index among the root's embeds, or -1. */
function lastParagraph(client) {
  const { Y } = client.kit;
  const list = embeds(client.doc.get('root', Y.XmlText));
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const node = list[i].node;
    if (node instanceof Y.XmlText && node.getAttribute('__type') === 'paragraph' && textOf(Y, node).trim() !== '') return i;
  }
  return -1;
}

async function makeShapeNotes(server) {
  const shapes = [];
  const { Y } = server.kit;
  for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith('.md')).sort()) {
    const doc = 'shape-' + file.replace(/\.md$/, '');
    const where = 'this branch, ' + doc;
    await rpc(server, doc, 'wbCreate', readFileSync(join(FIXTURES, file), 'utf8'));
    const ada = await Client.open(server, doc, 'ada');
    const ben = await Client.open(server, doc, 'ben');
    const at = lastParagraph(ben);
    const required = [];
    if (at >= 0) {
      ben.hold();
      typeAtEnd(ben, embeds(ben.doc.get('root', Y.XmlText))[at].node, ' ' + SHAPE_WORD);
      removeBlock(ada, embeds(ada.doc.get('root', Y.XmlText))[at].node);
      if (!(await landed(ada))) fail(where, "Ada's removal did not land: " + JSON.stringify(ada.refusals));
      ben.release();
      if (!(await landed(ben))) fail(where, "Ben's held words did not land: " + JSON.stringify(ben.refusals));
      required.push(SHAPE_WORD);
    } else {
      const first = embeds(ada.doc.get('root', Y.XmlText)).find(({ node }) => node instanceof Y.XmlText && textBlock(Y, node));
      if (first) {
        typeAtEnd(ada, first.node, ' ' + ADA_WORD);
        if (!(await landed(ada))) fail(where, "Ada's words did not land: " + JSON.stringify(ada.refusals));
        required.push(ADA_WORD);
      } else note('[this-branch] ' + doc + ': no text to edit; read without an edit');
    }
    await caughtUp(ada);
    await caughtUp(ben);
    ada.close();
    ben.close();
    shapes.push({ doc, required });
  }
  await sleep(SAVE_WAIT_MS);
  for (const shape of shapes) {
    const read = await rpc(server, shape.doc, 'wbRead');
    shape.markdown = read.markdown;
    const missing = missingWords(read.markdown, [], shape.required);
    if (missing.length) fail('this branch, ' + shape.doc, 'words missing from the export: ' + missing.join(', '));
  }
  note('[this-branch] note shapes made: ' + shapes.map((shape) => shape.doc + (shape.required.length ? '' : ' (no edit)')).join(', '));
  return shapes;
}

async function checkShapesOnM9(server, shapes) {
  let same = 0;
  for (const shape of shapes) {
    const where = 'm9 going back, ' + shape.doc;
    let read;
    try {
      read = await rpc(server, shape.doc, 'wbRead');
    } catch (error) {
      fail(where, 'the read failed: ' + String(error?.message ?? error));
      continue;
    }
    if (read.markdown !== shape.markdown) fail(where, 'exports differently on m9:\n  ' + differences(shape.markdown, read.markdown).join('\n  '));
    else same += 1;
  }
  note('[m9] note shapes that export exactly as on this branch: ' + same + ' of ' + shapes.length);
}

async function phase(build, run, signal = 'SIGTERM') {
  const server = await start(build);
  try {
    return await run(server);
  } catch (error) {
    fail(build.name, String(error?.stack ?? error) + '\n--- workerd log ---\n' + server.logs.value.slice(-6_000));
    return null;
  } finally {
    await stop(server, signal);
  }
}

async function main() {
  if (!process.env.WAY_BACK_OLD) throw new Error('set WAY_BACK_OLD to an installed m9 tree');
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(STORAGE, { recursive: true });
  const current = buildOf('this-branch', NEW_TREE);
  const m9 = buildOf('m9', resolve(process.env.WAY_BACK_OLD));
  await bundle(current);
  await bundle(m9);

  const m9Note = await phase(m9, (server) => makeM9Note(server));
  const kept = await phase(current, async (server) => {
    if (m9Note) sameAsM9('this-branch, ' + M9_NOTE + ' opened without an edit', m9Note, await rpc(server, M9_NOTE, 'wbRead'));
    const notes = [];
    notes.push(await makeKeptNote(server, 'kept-compacted', false));
    notes.push(await makeKeptNote(server, 'kept-in-rows', true));
    return notes;
  }, 'SIGKILL');
  const shapes = await phase(current, (server) => makeShapeNotes(server));
  await phase(m9, async (server) => {
    if (m9Note) sameAsM9('m9 again, ' + M9_NOTE, m9Note, await rpc(server, M9_NOTE, 'wbRead'));
    for (const recorded of kept ?? []) await checkOnM9(server, recorded);
    if (shapes) await checkShapesOnM9(server, shapes);
  });

  const summary = problems.length
    ? '## Way back to m9: FAILED\n\n' + problems.map((line) => '- ' + line.replaceAll('\n', '\n  ')).join('\n') + '\n'
    : '## Way back to m9: every word and comment is found on m9, and the m9 note reads the same on both builds\n';
  console.log('\n' + summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  return problems.length ? 1 : 0;
}

main().then((code) => {
  process.exitCode = code;
}, (error) => {
  console.error(error);
  process.exitCode = 1;
});
