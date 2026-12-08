// The idle check (docs/design/suggestions.md §4.7) runs at most IDLE_BATCH previews per alarm, then yields and
// re-arms; a record checked at its updatedAt is not previewed again, across a wake, until it changes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { IDLE_BATCH, reviewPreview } from '../../src/suggest/review.ts';
import { patchMeta, readMeta, writeSuggestions } from '../../src/suggest/records.ts';
import { forgeRecord, opOn, SEED } from '../../src/suggest/test-support.ts';
import { openDoc, resetInstance, start, wake, type Opened } from './do-harness.ts';

// reviewPreview as itself, counted.
vi.mock('../../src/suggest/review.ts', async (original) => {
  const actual = await original<typeof import('../../src/suggest/review.ts')>();
  return { ...actual, reviewPreview: vi.fn(actual.reviewPreview) };
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const RECORDS = IDLE_BATCH * 2 + 3;

/** Open records with something to show, last changed long ago, so every one is due at once. */
function forgeAll(opened: Opened, count: number, from: number): void {
  const live = opened.dobj.document;
  for (let n = from; n < from + count; n += 1) {
    forgeRecord(live, `idle${n}`, [opOn(live, 'body', (copy) => {
      const block = copy.get('root', Y.XmlText).toDelta()[0].insert as Y.XmlText;
      block.insert(block.length, ` Word${n}`);
    })]);
  }
}

async function withRecords(count: number): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'owner-1', markdown: SEED });
  forgeAll(opened, count, 0);
  return opened;
}

const previewed = () => vi.mocked(reviewPreview).mock.calls.map(([, id]) => id);

describe('T5.S6 bounded idle check', () => {
  it('previews at most IDLE_BATCH records per alarm, re-arming at once until every due record is checked', async () => {
    const opened = await withRecords(RECORDS);
    vi.setSystemTime(Date.now() + 30_001);
    const seen: string[] = [];
    for (let alarm = 0; alarm < 10 && seen.length < RECORDS; alarm += 1) {
      vi.mocked(reviewPreview).mockClear();
      await opened.dobj.alarm();
      const batch = previewed();
      expect(batch.length, 'previews per alarm are bounded').toBeLessThanOrEqual(IDLE_BATCH);
      expect(batch.length, 'each alarm makes progress').toBeGreaterThan(0);
      seen.push(...batch);
      if (seen.length < RECORDS) expect(opened.backing.alarm, 'the rest re-arm at once').toBeLessThanOrEqual(Date.now());
    }
    expect(seen, 'every due record previewed once').toHaveLength(RECORDS);
    expect(new Set(seen).size).toBe(RECORDS);
    for (let n = 0; n < RECORDS; n += 1) expect(readMeta(opened.dobj.document, `idle${n}`)?.status).toBe('open');
  });

  it('a wake without edits replays nothing; a record changed after the wake is checked alone', async () => {
    let opened = await withRecords(RECORDS);
    vi.setSystemTime(Date.now() + 30_001);
    for (let alarm = 0; alarm < 10; alarm += 1) await opened.dobj.alarm();
    expect(new Set(previewed()).size).toBe(RECORDS);
    opened = await start(wake(opened));
    vi.setSystemTime(Date.now() + 60_000);
    vi.mocked(reviewPreview).mockClear();
    await opened.dobj.alarm();
    await opened.dobj.alarm();
    expect(previewed(), 'nothing replays after a wake').toEqual([]);
    forgeAll(opened, 1, RECORDS);
    vi.setSystemTime(Date.now() + 30_001);
    await opened.dobj.alarm();
    expect(previewed()).toEqual([`idle${RECORDS}`]);
  });
});

describe('T9.96 a reset in the idle check', () => {
  /** Records due at once, written in turns that ended (committed), as the note's server stores them. */
  async function committed(count: number): Promise<Opened> {
    const opened = await withRecords(count);
    opened.backing.commit();
    vi.setSystemTime(Date.now() + 30_001);
    vi.mocked(reviewPreview).mockClear();
    return opened;
  }

  const realPreview = vi.mocked(reviewPreview).getMockImplementation()!;

  /** The `n`th preview reads the committed marks, then the instance resets in it. */
  function resetAtPreview(opened: Opened, n: number): Array<Record<string, number> | null> {
    const marks: Array<Record<string, number> | null> = [];
    let calls = 0;
    vi.mocked(reviewPreview).mockImplementation((...args) => {
      calls += 1;
      if (calls !== n) return realPreview(...args);
      const raw = opened.backing.committedMeta('idle-checked');
      marks.push(raw ? (JSON.parse(raw) as Record<string, number>) : null);
      throw new Error('reset');
    });
    return marks;
  }

  afterEach(() => {
    vi.mocked(reviewPreview).mockImplementation(realPreview);
  });

  it('T9.96 the idle check stores its mark before the preview, so a reset in the preview does not run it again on that record', async () => {
    let opened = await committed(1);
    const marks = resetAtPreview(opened, 1);
    await opened.dobj.alarm();
    expect(marks, 'stored mark when the preview began').toEqual([{ idle0: 1 }]);
    vi.mocked(reviewPreview).mockImplementation(realPreview);
    opened = await start(resetInstance(opened));
    await opened.dobj.alarm();
    expect(previewed(), 'previews before the wake 1, after it 0').toEqual(['idle0']);
  });

  it('T9.96 a reset at the third preview of a batch leaves the rest to the next alarm, and each record is previewed once', async () => {
    let opened = await committed(IDLE_BATCH + 3);
    const marks = resetAtPreview(opened, 3);
    await opened.dobj.alarm();
    expect(previewed(), 'the first alarm stopped at its third preview').toEqual(['idle0', 'idle1', 'idle2']);
    expect(marks, 'the three were stored as checked before the third preview').toEqual([{ idle0: 1, idle1: 1, idle2: 1 }]);
    vi.mocked(reviewPreview).mockImplementation(realPreview);
    opened = await start(resetInstance(opened));
    for (let alarm = 0; alarm < 5; alarm += 1) await opened.dobj.alarm();
    const seen = previewed();
    expect(seen, 'every record previewed once').toHaveLength(IDLE_BATCH + 3);
    expect(new Set(seen).size).toBe(IDLE_BATCH + 3);
    for (let n = 0; n < IDLE_BATCH + 3; n += 1) expect(readMeta(opened.dobj.document, `idle${n}`)?.status).toBe('open');
  });

  it('T9.96 a record that changes after the reset is checked again', async () => {
    let opened = await committed(1);
    resetAtPreview(opened, 1);
    await opened.dobj.alarm();
    vi.mocked(reviewPreview).mockImplementation(realPreview);
    opened = await start(resetInstance(opened));
    await opened.dobj.alarm();
    expect(previewed(), 'not again on the same state').toEqual(['idle0']);
    const live = opened.dobj.document;
    writeSuggestions(live, () => patchMeta(live, 'idle0', { updatedAt: Date.now() }));
    vi.setSystemTime(Date.now() + 30_001);
    await opened.dobj.alarm();
    expect(previewed(), 'checked again once it changed').toEqual(['idle0', 'idle0']);
  });
});
