// T9.57 measurement (throwaway branch, never merged): what a deleted line leaves in the stored note. Printed, not
// asserted, so the same file runs on the unchanged build and on the prototype.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { structCount } from './note-size.ts';
import { importBody } from './server-doc.ts';

const size = (doc: Y.Doc) => ({ structs: structCount(doc), bytes: Y.encodeStateAsUpdate(doc).byteLength });

describe('what deleted lines cost in the stored note', () => {
  it('prints structs and bytes before and after deleting lines, one at a time and all at once', () => {
    const lines = 1000;
    const markdown = Array.from({ length: lines }, (_, index) => `Line ${index} with a few words in it.`).join('\n\n');
    const results: Record<string, unknown> = {};
    for (const how of ['one at a time', 'all at once'] as const) {
      const server = new Y.Doc();
      importBody(server, markdown);
      const client = new Y.Doc();
      Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
      client.on('update', (update: Uint8Array) => Y.applyUpdate(server, update, 'client'));
      const full = size(server);
      const root = client.get('root', Y.XmlText);
      // Every line but the first.
      if (how === 'all at once') root.delete(1, lines - 1);
      else for (let index = lines - 1; index >= 1; index -= 1) root.delete(index, 1);
      const left = size(server);
      const reopened = new Y.Doc();
      Y.applyUpdate(reopened, Y.encodeStateAsUpdate(server));
      results[how] = {
        full, left, reopened: size(reopened),
        perDeletedLine: { structs: (left.structs - 6) / (lines - 1), bytes: Math.round((left.bytes / (lines - 1)) * 10) / 10 },
        text: root.toString().length,
      };
      expect(server.get('root', Y.XmlText).length).toBe(1);
    }
    console.log(`COST ${JSON.stringify(results)}`);
  });
});
