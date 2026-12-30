#!/usr/bin/env node
// Going back with comments on part of a picture (packages/protocol/src/experiments.ts, 'picture-areas'): a board this
// build stores, edited as an app with the switch off edits it, is edited and pushed to by the build before the
// switch, then read here again. No word, picture, comment or part may be lost. Runs
// packages/sync/src/picture-areas-way-back.test.ts here (make, then back) and picture-areas-way-back.old.test.ts in a
// checkout of that build, with its own files and lockfile.
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/** The build before the switch: main once the prototype was brought onto it. */
const OLD = '30ffae2ff26c0d52cb82e61172ceb9aed2c5bf7b';
const repo = process.cwd();
const dir = join(process.env.RUNNER_TEMP ?? join(repo, '.cache'), 'picture-areas-way-back');
const old = join(dir, 'old');
const FILE = 'packages/sync/src/picture-areas-way-back';

const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });
const vitest = (cwd, file, phase) => run('pnpm', ['exec', 'vitest', 'run', '--project', 'unit', file], {
  cwd, env: { ...process.env, PICTURE_AREAS_WAY_BACK_DIR: dir, PICTURE_AREAS_WAY_BACK_PHASE: phase },
});

rmSync(dir, { recursive: true, force: true });
mkdirSync(old, { recursive: true });
run('git', ['fetch', '--no-tags', '--depth=1', 'origin', OLD]);
run('bash', ['-c', 'git archive FETCH_HEAD | tar -x -C "$0"', old]);
run('pnpm', ['install', '--frozen-lockfile'], { cwd: old });

vitest(repo, `${FILE}.test.ts`, 'make');
copyFileSync(join(repo, `${FILE}.old.test.ts`), join(old, `${FILE}.old.test.ts`));
vitest(old, `${FILE}.old.test.ts`, 'old');
vitest(repo, `${FILE}.test.ts`, 'back');
console.log('picture areas way back: every word, picture, comment and part kept');
