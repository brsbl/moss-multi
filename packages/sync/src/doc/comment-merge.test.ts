import { describe, expect, it } from 'vitest';
import { changedComments, planFileComments, type LiveComment } from './comment-merge.ts';
import type { SidecarEntry } from './comments.ts';

const NOW = 1_800_000_000;
const entry = (text: string, extra: Partial<SidecarEntry> = {}): SidecarEntry => ({ text, createdAt: 100, updatedAt: 100, source: 'user', ...extra });
const live = (text: string, extra: Partial<LiveComment> = {}): LiveComment => ({ text, resolved: false, author: 'ada', ...extra });
const kept = (id: string, text: string) => `k-${id}-${text.length}`;
const plan = (file: Record<string, SidecarEntry>, base: Record<string, SidecarEntry>, doc: Record<string, LiveComment>, keepsSource = false, deferNew = false) =>
  planFileComments(new Map(Object.entries(file)), new Map(Object.entries(base)), new Map(Object.entries(doc)), { id: 'agent', keepsSource }, kept, NOW, { deferNew });

describe('a push merges its comments.json record by record', () => {
  it('adds a new thread and its reply as the pusher, an agent unless the file keeps source', () => {
    const file = { a: entry('note'), r: entry('reply', { parentId: 'a', createdAt: 200 }) };
    expect(plan(file, {}, {})).toEqual([
      { kind: 'root', id: 'a', passage: 'a', entry: { text: 'note', createdAt: 100, updatedAt: 100, source: 'agent' } },
      { kind: 'reply', id: 'r', parentId: 'a', entry: { text: 'reply', createdAt: 200, updatedAt: 100, source: 'agent' } },
    ]);
    expect(plan(file, {}, {}, true)[0]).toMatchObject({ entry: { source: 'user' } });
  });

  it('caps a time in the future at now', () => {
    expect(plan({ a: entry('x', { createdAt: NOW * 2, updatedAt: NOW * 2 }) }, {}, {})[0]).toMatchObject({ entry: { createdAt: NOW, updatedAt: NOW } });
  });

  it("edits the pusher's own comment the doc has not changed", () => {
    expect(plan({ a: entry('new') }, { a: entry('old') }, { a: live('old', { author: 'agent' }) })).toEqual([{ kind: 'edit', id: 'a', text: 'new' }]);
  });

  it("keeps the file's words as a reply when both sides changed them, or it is someone else's", () => {
    expect(plan({ a: entry('file') }, { a: entry('old') }, { a: live('doc', { author: 'agent' }) })).toEqual([
      { kind: 'reply', id: 'k-a-4', parentId: 'a', entry: expect.objectContaining({ text: 'file' }) },
    ]);
    expect(plan({ a: entry('file') }, { a: entry('old') }, { a: live('old') })).toMatchObject([{ kind: 'reply', parentId: 'a' }]);
  });

  it('keeps a deletion in the doc, and puts words the file changed back as a new thread on the same passage', () => {
    expect(plan({ a: entry('same') }, { a: entry('same') }, {})).toEqual([]);
    expect(plan({ a: entry('changed') }, { a: entry('same') }, {})).toEqual([
      { kind: 'root', id: 'k-a-7', passage: 'a', entry: expect.objectContaining({ text: 'changed' }) },
    ]);
  });

  it('keeps a reply under a deleted thread as a thread of its own on that passage', () => {
    expect(plan({ a: entry('root'), r: entry('reply', { parentId: 'a' }) }, { a: entry('root') }, {})).toEqual([
      { kind: 'root', id: 'k-r-5', passage: 'a', entry: expect.objectContaining({ text: 'reply' }) },
    ]);
  });

  it('resolves and reopens a thread only where the doc still has it as agreed', () => {
    const resolved = entry('a', { resolvedAt: 150, resolvedBy: 'user' });
    expect(plan({ a: resolved }, { a: entry('a') }, { a: live('a') })).toEqual([{ kind: 'resolve', id: 'a', resolved: true, by: 'agent' }]);
    expect(plan({ a: resolved }, { a: entry('a') }, { a: live('a', { resolved: true }) })).toEqual([]);
    expect(plan({ a: entry('a') }, { a: resolved }, { a: live('a', { resolved: true }) }, true)).toEqual([{ kind: 'resolve', id: 'a', resolved: false, by: 'user' }]);
  });

  it('resolves a thread the file dropped, unless the doc changed it since; an empty file drops nothing', () => {
    const base = { a: entry('a'), b: entry('b') };
    expect(plan({ b: entry('b') }, base, { a: live('a'), b: live('b') })).toEqual([{ kind: 'resolve', id: 'a', resolved: true, by: 'agent' }]);
    expect(plan({ b: entry('b') }, base, { a: live('a'), b: live('b') }, true)).toEqual([{ kind: 'resolve', id: 'a', resolved: true, by: 'user' }]);
    expect(plan({ b: entry('b') }, base, { a: live('edited'), b: live('b') }), 'edited in the doc').toEqual([]);
    expect(plan({ b: entry('b') }, base, { a: live('a'), b: live('b'), n: live('new reply', { parentId: 'a' }) }), 'replied in the doc').toEqual([]);
    expect(plan({ b: entry('b') }, base, { b: live('b') }), 'already gone').toEqual([]);
    expect(plan({}, base, { a: live('a'), b: live('b') }), 'an empty file').toEqual([]);
  });

  it("deletes a reply the file dropped only when it is the pusher's own and unchanged", () => {
    const base = { a: entry('a'), r: entry('r', { parentId: 'a' }) };
    expect(plan({ a: entry('a') }, base, { a: live('a'), r: live('r', { parentId: 'a', author: 'agent' }) })).toEqual([{ kind: 'remove', id: 'r' }]);
    expect(plan({ a: entry('a') }, base, { a: live('a'), r: live('r', { parentId: 'a' }) }), "someone else's").toEqual([]);
    expect(plan({ a: entry('a') }, base, { a: live('a'), r: live('changed', { parentId: 'a', author: 'agent' }) }), 'changed in the doc').toEqual([]);
    expect(plan({ x: entry('x') }, { ...base, x: entry('x') }, { a: live('a'), r: live('r', { parentId: 'a', author: 'agent' }), x: live('x') }), 'its thread dropped too')
      .toEqual([{ kind: 'resolve', id: 'a', resolved: true, by: 'agent' }]);
  });

  it('with deferNew makes no new thread', () => {
    expect(plan({ a: entry('new'), r: entry('r', { parentId: 'a' }) }, {}, {}, false, true)).toEqual([]);
    expect(plan({ x: entry('x'), r: entry('r', { parentId: 'x' }) }, { x: entry('x') }, { x: live('x') }, false, true)).toMatchObject([{ kind: 'reply', id: 'r' }]);
  });

  it('counts what the file adds or changes', () => {
    expect(changedComments({ a: entry('a'), b: entry('b2'), c: entry('c') }, { a: entry('a'), b: entry('b') })).toBe(2);
    expect(changedComments({ a: entry('a') }, { a: entry('a'), b: entry('b') }), 'a dropped comment').toBe(1);
    expect(changedComments({}, { a: entry('a') }), 'an empty file').toBe(0);
  });
});
