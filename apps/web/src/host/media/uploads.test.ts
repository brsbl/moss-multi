// A drop larger than the per-minute upload rate lands whole: an upload the rate refuses waits for the server's
// Retry-After and goes again, up to RATE_RETRIES times; past that it is refused and announced as before.
import { describe, expect, it } from 'vitest';
import { RATE_RETRIES, createImagesApi } from './uploads.ts';

const ok = (name: string) => new Response(JSON.stringify({ relativePath: 'assets/' + name, filename: name }), { status: 201 });
const limited = () => new Response(JSON.stringify({ error: 'rate-limited', message: 'Too many uploads. Wait a minute and try again.' }), { status: 429, headers: { 'retry-after': '60' } });
const file = { data: btoa('x'), filename: 'a.png', mimeType: 'image/png', noteId: 'n' };

describe('uploads past the rate', () => {
  it('waits for Retry-After and sends the same file again', async () => {
    const answers = [limited(), ok('a.png')];
    const waits: number[] = [];
    const sent: string[] = [];
    const api = createImagesApi({
      request: async (path) => { sent.push(path); return answers.shift()!; },
      chooseFiles: async () => [], share: () => null,
      wait: async (ms) => { waits.push(ms); },
    });
    await expect(api.save(file)).resolves.toMatchObject({ filename: 'a.png' });
    expect(waits).toEqual([60_000]);
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size, 'the same upload').toBe(1);
  });

  it('is refused once the rate still refuses it after RATE_RETRIES waits', async () => {
    let calls = 0;
    const api = createImagesApi({ request: async () => { calls += 1; return limited(); }, chooseFiles: async () => [], share: () => null, wait: async () => undefined });
    await expect(api.save(file)).rejects.toThrow('Too many uploads');
    expect(calls).toBe(RATE_RETRIES + 1);
  });
});
