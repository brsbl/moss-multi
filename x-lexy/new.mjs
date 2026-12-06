// Runner for @lexical/y (Lexical's new, experimental Yjs 14 binding). Each copy: an editor with no root element bound
// by `new YBinding(editor, doc, ...)`, started, then initialized after its first sync, as the package's own test
// harness and its @lexical/y/headless helper do; undo through the binding (binding.undo()).
// Usage: node new.mjs <env name> <headless|plain>
//   headless: the editor from @lexical/headless createHeadlessEditor (its getRootElement() throws).
//   plain:    lexical createEditor with no root element (what @lexical/y/headless itself builds).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHeadlessEditor } from '@lexical/headless';
import * as List from '@lexical/list';
import * as Rich from '@lexical/rich-text';
import * as Sel from '@lexical/selection';
import * as Table from '@lexical/table';
import { createYDoc, YBinding } from '@lexical/y';
import * as Y from '@y/y';
import * as L from 'lexical';
import { runAll } from './scenarios.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
function version(name) {
  for (let dir = here; ; dir = path.dirname(dir)) {
    const f = path.join(dir, 'node_modules', name, 'package.json');
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')).version;
    if (path.dirname(dir) === dir) return 'missing';
  }
}

const NODES = [Rich.HeadingNode, Rich.QuoteNode, List.ListNode, List.ListItemNode, Table.TableNode, Table.TableRowNode, Table.TableCellNode];
const factory = process.argv[3] ?? 'plain';

function warningText(warning) {
  const code = warning?.code ?? 'warning';
  const reason = warning?.data?.reason ? `:${warning.data.reason}` : '';
  const message = String(warning?.message ?? warning).split('\n')[0].slice(0, 200);
  return `${code}${reason} ${message}`;
}

function makePeer(name, clientID) {
  const doc = createYDoc(null);
  doc.clientID = clientID;
  const errors = [];
  const warnings = [];
  const config = {
    namespace: 'x-lexy',
    nodes: NODES,
    onError: (error) => errors.push(String(error?.message ?? error).split('\n')[0]),
    onWarn: (warning) => warnings.push(warningText(warning)),
  };
  const editor = factory === 'headless' ? createHeadlessEditor(config) : L.createEditor(config);
  const binding = new YBinding(editor, doc, { onStatus: null, schemaVersion: 1, selfCheck: true });
  const stop = binding.start();
  return {
    name,
    doc,
    editor,
    errors,
    warnings,
    initialize: () => binding.initialize(),
    status: () => binding.status,
    undo: () => {
      binding.undoManager?.stopCapturing();
      binding.undo();
    },
    clearUndo: () => binding.undoManager?.clear(),
    stopCapturing: () => binding.undoManager?.stopCapturing(),
    dispose: () => {
      if (typeof stop === 'function') stop();
    },
  };
}

const name = `${process.argv[2] ?? 'new'} (${factory === 'headless' ? '@lexical/headless editor' : 'createEditor, no root element'})`;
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
    `@lexical/y ${version('@lexical/y')}, lexical ${version('lexical')}, @y/y ${version('@y/y')}`,
    `@lexical/headless ${version('@lexical/headless')}, @lexical/list ${version('@lexical/list')}, @lexical/table ${version('@lexical/table')}, @lexical/rich-text ${version('@lexical/rich-text')}, @lexical/selection ${version('@lexical/selection')}, @lexical/extension ${version('@lexical/extension')}`,
    `node ${process.version}, NODE_ENV ${process.env.NODE_ENV}`,
  ],
});
process.exit(0);
