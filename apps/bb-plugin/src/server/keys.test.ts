import { describe, expect, it } from 'vitest';
import { PAGE_KEY_IDLE_MS, PageKeys, TICKET_MS, Tickets } from './keys.ts';
import type { PluginKvStorage } from './sdk.ts';

function memoryKv(): PluginKvStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: async (key, value) => void data.set(key, structuredClone(value)),
    delete: async (key) => void data.delete(key),
  };
}

describe('PageKeys', () => {
  it('admits the keys it minted, keeps only their hashes, and survives a restart', async () => {
    const kv = memoryKv();
    const key = await new PageKeys(kv).mint();
    expect(JSON.stringify([...kv.data.values()])).not.toContain(key);
    const restarted = new PageKeys(kv);
    expect(await restarted.valid(key)).toBe(true);
    expect(await restarted.valid(key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A'))).toBe(false);
    expect(await restarted.valid('')).toBe(false);
    expect(await restarted.valid(null)).toBe(false);
  });
  it('ends a key left unused too long, and every key on clear', async () => {
    let now = 1_000;
    const keys = new PageKeys(memoryKv(), () => now);
    const idle = await keys.mint();
    const kept = await keys.mint();
    now += PAGE_KEY_IDLE_MS / 2;
    expect(await keys.valid(kept)).toBe(true);
    now += PAGE_KEY_IDLE_MS / 2 + 1;
    expect(await keys.valid(idle)).toBe(false);
    expect(await keys.valid(kept)).toBe(true);
    await keys.clear();
    expect(await keys.valid(kept)).toBe(false);
  });
});

describe('Tickets', () => {
  it('admit one socket, to the path they were issued for, within their time', () => {
    let now = 0;
    const tickets = new Tickets(() => now);
    const once = tickets.issue('/api/workspace/ws');
    expect(tickets.spend(once, '/api/workspace/ws')).toBe(true);
    expect(tickets.spend(once, '/api/workspace/ws')).toBe(false);
    const other = tickets.issue('/parties/doc-d-o/d1');
    expect(tickets.spend(other, '/parties/doc-d-o/d2')).toBe(false);
    // A wrong path spends it too.
    expect(tickets.spend(other, '/parties/doc-d-o/d1')).toBe(false);
    const late = tickets.issue('/api/workspace/ws');
    now += TICKET_MS + 1;
    expect(tickets.spend(late, '/api/workspace/ws')).toBe(false);
    expect(tickets.spend('forged', '/api/workspace/ws')).toBe(false);
    expect(tickets.spend(null, '/api/workspace/ws')).toBe(false);
  });
});
