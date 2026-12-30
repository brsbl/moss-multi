#!/usr/bin/env node
// Going back with a Sheet (docs/design/sheet-page.md): a Sheet this build stores, with comments, is edited and pushed
// to by the server the live site ran before Sheets, then read here again. Losing its shared widths there is allowed;
// losing a word, a picture or a comment is not. Runs packages/sync/src/sheet-way-back.test.ts here (make, then back)
// and sheet-way-back.old.test.ts in a checkout of that build, with its own files and lockfile.
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/** The live site's server before Sheets. */
const OLD = '01044ca86f2dbef1514ec2b3e85677c2130f743d';
const repo = process.cwd();
const dir = join(process.env.RUNNER_TEMP ?? join(repo, '.cache'), 'sheet-way-back');
const old = join(dir, 'old');

const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });
const vitest = (cwd, file, phase) => run('pnpm', ['exec', 'vitest', 'run', '--project', 'unit', file], {
  cwd, env: { ...process.env, SHEET_WAY_BACK_DIR: dir, SHEET_WAY_BACK_PHASE: phase },
});

rmSync(dir, { recursive: true, force: true });
mkdirSync(old, { recursive: true });
run('git', ['fetch', '--no-tags', '--depth=1', 'origin', OLD]);
run('bash', ['-c', 'git archive FETCH_HEAD | tar -x -C "$0"', old]);
run('pnpm', ['install', '--frozen-lockfile'], { cwd: old });

vitest(repo, 'packages/sync/src/sheet-way-back.test.ts', 'make');
copyFileSync(join(repo, 'packages/sync/src/sheet-way-back.old.test.ts'), join(old, 'packages/sync/src/sheet-way-back.old.test.ts'));
vitest(old, 'packages/sync/src/sheet-way-back.old.test.ts', 'old');
vitest(repo, 'packages/sync/src/sheet-way-back.test.ts', 'back');
console.log('sheet way back: every word, picture and comment kept');
