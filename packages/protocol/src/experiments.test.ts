// The experiments registry: every entry can be stored, has an off view in words and a way-back test that exists.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXPERIMENTS, isExperimentId, parseExperiments } from './experiments.ts';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

describe('EXPERIMENTS', () => {
  it('names each entry once, with a storable id, a label, a milestone, an off view and a way-back test on disk', () => {
    expect(new Set(EXPERIMENTS.map((entry) => entry.id)).size).toBe(EXPERIMENTS.length);
    for (const entry of EXPERIMENTS) {
      expect(isExperimentId(entry.id), entry.id).toBe(true);
      expect(entry.name.trim(), entry.id).not.toBe('');
      expect(Number.isInteger(entry.milestone) && entry.milestone > 0, entry.id).toBe(true);
      expect(entry.off, entry.id).toMatch(/^[A-Z].*\.$/);
      expect(existsSync(REPO + entry.wayBack), `${entry.id}: ${entry.wayBack}`).toBe(true);
    }
  });
});

describe('parseExperiments', () => {
  it('keeps well-formed ids with a boolean and drops everything else', () => {
    expect(parseExperiments({ 'sheet-page': true, other: false, Bad: true, 'no-': true, count: 1, '': true })).toEqual({ 'sheet-page': true, other: false });
    for (const value of [null, undefined, 'on', 1, [true]]) expect(parseExperiments(value)).toEqual({});
  });
});
