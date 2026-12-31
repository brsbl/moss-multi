// The editor bundle's yjs (packages/editor/vite.config.ts): the installed one with only the keep rule's hunks taken out
// (T9.57), so it keeps every earlier fix in patches/yjs@13.6.31.patch and holds none of the rule.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { writeWithoutKeep } from './yjs-published.mjs';

describe('yjs without the keep rule', () => {
  it('keeps the earlier fixes and none of the keep rule', () => {
    const text = readFileSync(writeWithoutKeep(), 'utf8');
    expect(text, 'the one-pass merge of a large undo (T3.S6)').toContain('moss-multi patch (T3.S6)');
    expect(text).not.toContain('T9.57');
    expect(text).not.toContain('collectHomes');
  });
});
