// Runner for @lexical/yjs (the Yjs 13 binding, V1, as moss-multi binds it in e2e/lib/doc-client.ts and the vendored
// CollaborationPlugin): a headless editor per copy, the binding's update listener and deep observer, and the
// binding's own createUndoManager. Usage: node old.mjs <env name>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHeadlessEditor } from '@lexical/headless';
import * as List from '@lexical/list';
import * as Rich from '@lexical/rich-text';
import * as Sel from '@lexical/selection';
import * as Table from '@lexical/table';
import * as LY from '@lexical/yjs';
import * as L from 'lexical';
import * as Y from 'yjs';
import { runAll } from './scenarios.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
function pkgFile(name, file) {
  for (let dir = here; ; dir = path.dirname(dir)) {
    const f = path.join(dir, 'node_modules', name, file);
    if (fs.existsSync(f)) return f;
    if (path.dirname(dir) === dir) return null;
  }
}
function version(name) {
  const f = pkgFile(name, 'package.json');
  return f ? JSON.parse(fs.readFileSync(f, 'utf8')).version : 'missing';
}
function patched(name, file) {
  const f = pkgFile(name, file);
  if (!f) return 'file missing';
  const text = fs.readFileSync(fs.realpathSync(f), 'utf8');
  const marks = text.match(/moss-multi patch/g)?.length ?? 0;
  const keep = /reviveHome|canReviveHome/.test(text) ? ', keep-at-merge code present' : '';
  return marks ? `patched (${marks} "moss-multi patch" marks${keep})` : `stock${keep}`;
}

const noop = () => {};
const provider = {
  awareness: { getLocalState: () => null, getStates: () => new Map(), on: noop, off: noop, setLocalState: noop, setLocalStateField: noop },
  connect: noop,
  disconnect: noop,
  on: noop,
  off: noop,
};
const NODES = [Rich.HeadingNode, Rich.QuoteNode, List.ListNode, List.ListItemNode, Table.TableNode, Table.TableRowNode, Table.TableCellNode];
const SKIP = L.SKIP_COLLAB_TAG ?? 'skip-collab';

function makePeer(name, clientID) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const errors = [];
  const editor = createHeadlessEditor({
    namespace: 'x-lexy',
    nodes: NODES,
    onError: (error) => errors.push(String(error?.message ?? error)),
  });
  const binding = LY.createBinding(editor, provider, 'root', doc, new Map([['root', doc]]));
  const removeListener = editor.registerUpdateListener(
    ({ prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags }) => {
      if (!tags.has(SKIP)) {
        LY.syncLexicalUpdateToYjs(binding, provider, prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags);
      }
    },
  );
  const shared = binding.root.getSharedType();
  const observer = (events, transaction) => {
    if (transaction.origin !== binding) {
      LY.syncYjsChangesToLexical(binding, provider, events, transaction.origin instanceof Y.UndoManager, noop);
    }
  };
  shared.observeDeep(observer);
  const undoManager = LY.createUndoManager(binding, shared);
  return {
    name,
    doc,
    editor,
    errors,
    warnings: [],
    initialize: noop,
    status: () => 'active',
    undo: () => {
      undoManager.stopCapturing();
      undoManager.undo();
    },
    clearUndo: () => undoManager.clear(),
    stopCapturing: () => undoManager.stopCapturing(),
    dispose: () => {
      shared.unobserveDeep(observer);
      removeListener();
      undoManager.destroy();
    },
  };
}

const name = process.argv[2] ?? 'old';
await runAll({
  name,
  L,
  List,
  Rich,
  Sel,
  Table,
  Y,
  makePeer,
  versions: [
    `lexical ${version('lexical')}: ${patched('lexical', 'dist/Lexical.dev.mjs')}`,
    `@lexical/yjs ${version('@lexical/yjs')}: ${patched('@lexical/yjs', 'dist/LexicalYjs.dev.mjs')}`,
    `yjs ${version('yjs')}: ${patched('yjs', 'dist/yjs.mjs')}`,
    `@lexical/headless ${version('@lexical/headless')}, @lexical/list ${version('@lexical/list')}, @lexical/table ${version('@lexical/table')}, @lexical/rich-text ${version('@lexical/rich-text')}, @lexical/selection ${version('@lexical/selection')}`,
    `node ${process.version}, NODE_ENV ${process.env.NODE_ENV}`,
  ],
});
process.exit(0);
