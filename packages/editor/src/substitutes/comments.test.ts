// @vitest-environment jsdom
// The editor binds no shared note: its comments are moss's comments.json, so the shared-note comment code is replaced by
// stand-ins that answer as the web app's adapter does for an unbound editor.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as adapter from './comments-adapter.ts';
import * as onlyTools from './comment-only-tools.tsx';
import * as mentions from './comment-mentions.tsx';
import * as reactions from './comment-reactions.tsx';

const standIns = {
  adapter: { module: adapter as Record<string, unknown>, original: 'adapter.ts', file: 'comments-adapter.ts' },
  CommentOnlyTools: { module: onlyTools as Record<string, unknown>, original: 'CommentOnlyTools.tsx', file: 'comment-only-tools.tsx' },
  mentions: { module: mentions as Record<string, unknown>, original: 'mentions.tsx', file: 'comment-mentions.tsx' },
  Reactions: { module: reactions as Record<string, unknown>, original: 'Reactions.tsx', file: 'comment-reactions.tsx' },
} as const;

/** packages/protocol's contract, read from its source: this package does not depend on it. */
function contractAttr(name: string): string {
  const value = new RegExp(`export const ${name} = '([^']+)'`).exec(readFileSync('packages/protocol/src/dom-contract.ts', 'utf8'))?.[1];
  if (!value) throw new Error(`dom-contract has no ${name}`);
  return value;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Every value moss's vendored code imports from each host comment module. */
function imported(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const file of sources('vendor/moss/packages')) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/import\s*(type\s*)?\{([^}]*)\}\s*from\s*'@moss-multi\/host\/comments\/([\w-]+)'/g)) {
      if (match[1]) continue;
      const names = out.get(match[3]!) ?? new Set<string>();
      for (const part of match[2]!.split(',')) {
        const name = part.trim();
        if (name && !name.startsWith('type ')) names.add(name.split(' as ')[0]!.trim());
      }
      out.set(match[3]!, names);
    }
  }
  return out;
}

describe("the editor's stand-ins for shared-note comments", () => {
  it('are what the editor bundle maps each host comment module to', () => {
    const config = readFileSync('packages/editor/vite.config.ts', 'utf8');
    for (const [name, { original, file }] of Object.entries(standIns)) {
      // The whole entry, both paths to their endings: a stand-in mapped from or to the wrong file fails.
      expect(config, name).toContain(`[\`${'$'}{repoRoot}apps/web/src/host/comments/${original}\`]: \`${'$'}{here}src/substitutes/${file}\`,`);
    }
  });

  it('keep a thread open for a press inside either attribute the shared-note contract names', () => {
    for (const name of ['COMMENT_HELD_ATTR', 'KEEPS_THREAD_ATTR']) {
      const holder = document.createElement('div');
      holder.setAttribute(contractAttr(name), '');
      const press = holder.appendChild(document.createElement('button'));
      expect(adapter.heldControl(press), name).toBe(true);
    }
    expect(adapter.heldControl(document.createElement('button')), 'a press outside both').toBe(false);
  });

  it('export every name moss imports from the module they stand in for', () => {
    const used = imported();
    for (const [name, { module }] of Object.entries(standIns)) {
      for (const value of used.get(name) ?? []) expect(module[value], `${name}: ${value}`).toBeDefined();
    }
    expect(used.get('adapter')?.size, 'the import scan found the adapter seams').toBeGreaterThan(20);
  });

  it("answer as the adapter does for an editor with no binding, so moss's own comments run", () => {
    const editor = {} as Parameters<typeof adapter.bound>[0];
    expect(adapter.bound(editor)).toBe(false);
    expect(adapter.useNoteBound('note')).toBe(false);
    expect(adapter.createFromCommand(editor, { text: 'hi' })).toBeNull();
    expect(adapter.liveAnchorIds(editor)).toBeNull();
    expect(adapter.targets(editor)).toBeNull();
    expect(adapter.pickPictureArea(editor, { nodeKey: '1' }, () => undefined)).toBe(false);
    expect(adapter.useCanComment('note'), 'the person at the Mac replies and resolves').toBe(true);
    expect(adapter.useBlockCanComment(editor, true)).toBe(true);
    expect(adapter.useBlockCanComment(editor, false)).toBe(false);
    expect(adapter.carrying('note', 'root', [], () => 7)).toBe(7);
    expect(adapter.draftKeyOf('note', 'root')).toBe('note:root');
    expect(mentions.peopleMatching('note', 'a')).toEqual([]);
    expect(mentions.withPeople([], ['moss'])).toEqual(['moss']);
    expect(renderToStaticMarkup(createElement(mentions.MentionScope, { docId: null, children: 'composer' }))).toBe('composer');
    // The composers under a scope learn its note, as with the real one, and still find nobody to name.
    const Composer = () => `note ${mentions.useMentionDoc()}, people ${mentions.peopleMatching(mentions.useMentionDoc(), 'a').length}`;
    expect(renderToStaticMarkup(createElement(mentions.MentionScope, { docId: 'note-1', children: createElement(Composer) }))).toBe('note note-1, people 0');
    expect(renderToStaticMarkup(createElement(Composer)), 'outside a comment').toBe('note null, people 0');
    expect(renderToStaticMarkup(createElement(onlyTools.CommentOnlyTools, { noteId: 'note' }))).toBe('');
    expect(renderToStaticMarkup(createElement(reactions.AddReaction, { noteId: 'note', comment: { id: 'c' } }))).toBe('');
  });
});
