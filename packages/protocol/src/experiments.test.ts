// The experiments registry: every entry can be stored, has an off view in words, and a way-back test: a test file on
// disk that CI's unit run picks up (vitest.config.mjs's unit project).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXPERIMENTS, isExperimentId, parseExperiments } from './experiments.ts';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

/** Whether CI's unit run picks up `path`: its include patterns, less what it and Vitest leave out (harness tests,
 * fixtures and node_modules). */
const runsInCi = (path: string): boolean =>
  !/\.harness\.test\.ts$/.test(path) && !/(?:^|\/)(?:fixtures|node_modules)\//.test(path) && /^(?:scripts\/(?:.+\/)?[^/]+\.test\.mjs|(?:apps|packages)\/[^/]+\/src\/(?:.+\/)?[^/]+\.test\.ts)$/.test(path);

describe('EXPERIMENTS', () => {
  it('names each entry once, with a storable id, a label, a milestone, an off view and a way-back test on disk', () => {
    expect(new Set(EXPERIMENTS.map((entry) => entry.id)).size).toBe(EXPERIMENTS.length);
    for (const entry of EXPERIMENTS) {
      expect(isExperimentId(entry.id), entry.id).toBe(true);
      expect(entry.name.trim(), entry.id).not.toBe('');
      expect(Number.isInteger(entry.milestone) && entry.milestone > 0, entry.id).toBe(true);
      expect(entry.off, entry.id).toMatch(/^[A-Z].*\.$/);
      expect(runsInCi(entry.wayBack), `${entry.id}: ${entry.wayBack} is a test CI runs`).toBe(true);
      expect(existsSync(REPO + entry.wayBack), `${entry.id}: ${entry.wayBack} exists`).toBe(true);
    }
  });
});

describe('runsInCi', () => {
  it('takes only test files the unit run includes', () => {
    for (const path of ['packages/sync/src/sheet-way-back.test.ts', 'apps/web/src/host/sheet/fill.test.ts', 'scripts/ci/deps.test.mjs']) expect(runsInCi(path), path).toBe(true);
    for (const path of ['packages/sync/src/sheet-widths.ts', 'README.md', 'apps/web/src/api/sharing.harness.test.ts', 'e2e/journeys/j23-sheet.spec.ts', 'packages/sync/test/x.test.ts', 'packages/sync/src/fixtures/x.test.ts', 'scripts/ci/fixtures/x.test.mjs', 'packages/cli/src/node_modules/a/x.test.ts']) expect(runsInCi(path), path).toBe(false);
  });
});

describe('parseExperiments', () => {
  it('keeps well-formed ids with a boolean and drops everything else', () => {
    expect(parseExperiments({ 'sheet-page': true, other: false, Bad: true, 'no-': true, count: 1, '': true })).toEqual({ 'sheet-page': true, other: false });
    for (const value of [null, undefined, 'on', 1, [true]]) expect(parseExperiments(value)).toEqual({});
  });
});
