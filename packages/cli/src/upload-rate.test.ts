// An agent's board of many pictures lands in one run: an upload the rate refuses waits for Retry-After and goes again.
import { describe, expect, it } from 'vitest';
import { UPLOAD_RATE_RETRIES, createApi } from './api.ts';

const limited = () => new Response(JSON.stringify({ error: 'rate-limited', message: 'Too many uploads. Wait a minute and try again.' }), { status: 429, headers: { 'retry-after': '7' } });
const stored = (name: string) => new Response(JSON.stringify({ filename: name }), { status: 201 });

describe('uploadAsset past the rate', () => {
  it('waits for Retry-After and uploads the same bytes again', async () => {
    const answers = [limited(), limited(), stored('a.png')];
    const bodies: unknown[] = [];
    const waits: number[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { bodies.push(init.body); return answers.shift()!; }) as unknown as typeof fetch;
    const api = createApi({ serverUrl: 'http://server.invalid', token: 't', fetchImpl, wait: async (ms) => { waits.push(ms); } });
    const bytes = new Uint8Array([1, 2, 3]);
    await expect(api.uploadAsset('d', 'a.png', bytes, 'image/png')).resolves.toBe('a.png');
    expect(waits).toEqual([7_000, 7_000]);
    expect(bodies).toEqual([bytes, bytes, bytes]);
  });

  it('gives the server\'s words once the rate still refuses after the retries', async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return limited(); }) as unknown as typeof fetch;
    const api = createApi({ serverUrl: 'http://server.invalid', token: 't', fetchImpl, wait: async () => undefined });
    await expect(api.uploadAsset('d', 'a.png', new Uint8Array([1]), 'image/png')).rejects.toThrow('Too many uploads');
    expect(calls).toBe(UPLOAD_RATE_RETRIES + 1);
  });

  it('stops at once when stopped during the wait, and sends nothing more', async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return limited(); }) as unknown as typeof fetch;
    const stop = new AbortController();
    const api = createApi({ serverUrl: 'http://server.invalid', token: 't', fetchImpl, signal: stop.signal });
    const started = Date.now();
    const upload = api.uploadAsset('d', 'a.png', new Uint8Array([1]), 'image/png');
    setTimeout(() => stop.abort(), 20);
    await expect(upload).rejects.toThrow('stopped');
    // Retry-After asked for 7 s.
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(calls).toBe(1);
  });
});
