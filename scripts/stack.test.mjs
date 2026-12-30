import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FRAMING_ORIGIN } from './framing.mjs';
import { judgeGroup, parseArgs, parseEtime, parsePs, persistDirFor, removeSecretEnv, secretEnvPath, wranglerArgs } from './stack.mjs';

const RUN = '/repo/.local-stack/runs/r1';
const WRANGLER = `/usr/bin/node /repo/apps/web/node_modules/wrangler/bin/wrangler.js dev --persist-to ${RUN}/state --port 8850`;
const NOW = Date.parse('2026-10-02T12:00:00Z');
const running = { status: 'running', pgid: 100, startedAt: '2026-10-02T11:00:00Z' };

describe('ps parsing', () => {
  it('reads etime in every ps form', () => {
    expect(parseEtime('05')).toBe(5);
    expect(parseEtime('01:05')).toBe(65);
    expect(parseEtime('02:01:05')).toBe(7265);
    expect(parseEtime('3-02:01:05')).toBe(3 * 86400 + 7265);
  });

  it('keeps the whole command line', () => {
    expect(parsePs(`  100   100 01:00 ${WRANGLER}\n  101   100    05 /x/workerd serve --binary -\n`)).toEqual([
      { pid: 100, pgid: 100, age: 60, command: WRANGLER },
      { pid: 101, pgid: 100, age: 5, command: '/x/workerd serve --binary -' },
    ]);
  });
});

describe('judgeGroup', () => {
  const leader = { pid: 100, pgid: 100, age: 3600, command: WRANGLER };
  const workerd = { pid: 101, pgid: 100, age: 3600, command: '/x/workerd serve --binary -' };
  const judge = (state, list = [leader, workerd], maxAge = 4 * 3600) =>
    judgeGroup({ pgid: 100, runDir: RUN, state, list, maxAge, now: NOW });

  it('keeps a live run inside its TTL', () => {
    expect(judge(running)).toEqual({ ours: true, why: null });
  });

  it.each([
    ['state.json missing', null],
    ['run stopped', { ...running, status: 'stopped' }],
    ['run failed', { ...running, status: 'failed' }],
    ["not the run's recorded group", { ...running, pgid: 999 }],
  ])('reaps: %s', (why, state) => {
    expect(judge(state)).toEqual({ ours: true, why });
  });

  it('reaps a leaderless group whose workerd outlived wrangler', () => {
    expect(judge(running, [workerd]).why).toBe('leader dead');
  });

  it('reaps a run older than the TTL', () => {
    expect(judge(running, [leader, workerd], 1800).why).toMatch(/older than/);
  });

  it('never claims a group whose live leader names another run', () => {
    const stranger = { ...leader, command: '/usr/bin/node something-else --persist-to /other/state' };
    expect(judge(null, [stranger, workerd])).toEqual({ ours: false, why: null });
  });
});

// Reaping keeps live stacks whichever storage they use and removes dead ones of both kinds.
describe('judgeGroup storage', () => {
  const SHM = '/dev/shm/moss-stack/r1';
  const stacks = {
    'default storage': { persistDir: `${RUN}/state`, command: WRANGLER },
    '--state-dir': { persistDir: SHM, command: `/usr/bin/node /repo/apps/web/node_modules/wrangler/bin/wrangler.js dev --persist-to ${SHM} --port 8850` },
  };
  const workerd = { pid: 101, pgid: 100, age: 3600, command: '/x/workerd serve --binary -' };

  it.each(Object.entries(stacks))('keeps a live %s stack', (_, { persistDir, command }) => {
    const list = [{ pid: 100, pgid: 100, age: 3600, command }, workerd];
    expect(judgeGroup({ pgid: 100, runDir: RUN, state: { ...running, persistDir }, list, maxAge: 4 * 3600, now: NOW })).toEqual({ ours: true, why: null });
  });

  it.each(Object.entries(stacks))('removes a dead %s stack', (_, { persistDir, command }) => {
    const leader = { pid: 100, pgid: 100, age: 3600, command };
    const state = { ...running, persistDir };
    const judge = (s, list) => judgeGroup({ pgid: 100, runDir: RUN, state: s, list, maxAge: 4 * 3600, now: NOW });
    expect(judge(state, [workerd])).toEqual({ ours: true, why: 'leader dead' });
    expect(judge({ ...state, status: 'stopped' }, [leader, workerd])).toEqual({ ours: true, why: 'run stopped' });
  });

  it('never claims a --state-dir group recorded for another run', () => {
    const list = [{ pid: 100, pgid: 100, age: 3600, command: stacks['--state-dir'].command }, workerd];
    const state = { ...running, persistDir: '/dev/shm/moss-stack/r2' };
    expect(judgeGroup({ pgid: 100, runDir: RUN, state, list, maxAge: 4 * 3600, now: NOW })).toEqual({ ours: false, why: null });
  });
});

describe('parseArgs', () => {
  it('reads flags with values, inline values and booleans', () => {
    expect(parseArgs(['start', '--run-id', 'r1', '--port=8851', '--hooks', '--framing', '--json'])).toEqual({
      command: 'start',
      opts: { 'run-id': 'r1', port: '8851', hooks: true, framing: true, json: true },
    });
  });
});

// T0.9d: workerd syncs each storage commit on its one thread, so on the runner's shared disk a sync queued behind
// other dirty pages stalled every request for 10 s and more. The CI stacks journeys and parity use keep it in memory.
describe('stack storage', () => {
  it('lives under the run by default and under --state-dir when given', () => {
    expect(persistDirFor(RUN, 'r1')).toBe(`${RUN}/state`);
    expect(persistDirFor(RUN, 'r1', '/dev/shm/moss-stack')).toBe('/dev/shm/moss-stack/r1');
  });

  it('is memory-backed for the e2e and parity jobs', () => {
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const jobs = Object.fromEntries(workflow.split(/^(?= {2}[a-z0-9-]+:\s*$)/m).map((block) => [block.match(/^ {2}([a-z0-9-]+):/)?.[1], block]));
    for (const job of ['e2e', 'parity']) {
      const start = /stack\.mjs start[^\n]*\n[^\n]*/.exec(jobs[job] ?? '')?.[0] ?? '';
      expect(start, job).toContain('--state-dir /dev/shm/');
    }
  });
});

// B065: the auth and test-hook secrets never reach wrangler's argv, where any process listing shows them.
describe('wrangler secrets', () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const stateIn = () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-run-'));
    dirs.push(dir);
    return {
      buildDir: '/b', port: 8850, persistDir: join(dir, 'state'), baseUrl: 'http://127.0.0.1:8850', hooks: true,
      secretsPath: join(dir, 'secrets.json'), statePath: join(dir, 'state.json'),
    };
  };
  const AUTH = 'sentinel-auth-0f9a';
  const HOOKS = 'sentinel-hooks-77c1';

  it('passes them in a private env file, never as --var', () => {
    const state = stateIn();
    const argv = wranglerArgs(state, { betterAuthSecret: AUTH, testHooksSecret: HOOKS });
    expect(argv.join(' ')).not.toContain(AUTH);
    expect(argv.join(' ')).not.toContain(HOOKS);
    const file = argv[argv.indexOf('--env-file') + 1];
    expect(file).toBe(secretEnvPath(state));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(`BETTER_AUTH_SECRET=${AUTH}\nMOSS_TEST_HOOKS_SECRET=${HOOKS}\n`);
    expect(argv).toContain('BETTER_AUTH_URL:http://127.0.0.1:8850');
    expect(argv).toContain('MOSS_TEST_HOOKS:1');
    // Only a --framing stack lets j07-frame's other site frame it; every other stack keeps the default, no list.
    expect(argv.some((arg) => arg.startsWith('MOSS_FRAME_ANCESTORS:')), 'a hooks stack is framed by no other site').toBe(false);
    expect(wranglerArgs({ ...state, framing: true }, { betterAuthSecret: AUTH, testHooksSecret: HOOKS })).toContain(`MOSS_FRAME_ANCESTORS:${FRAMING_ORIGIN}`);
  });

  it('rewrites the file on each launch, leaves out the hook secret without hooks, and deletes it with the run', () => {
    const state = stateIn();
    wranglerArgs(state, { betterAuthSecret: AUTH, testHooksSecret: HOOKS });
    const argv = wranglerArgs({ ...state, hooks: false }, { betterAuthSecret: 'second', testHooksSecret: HOOKS });
    expect(readFileSync(secretEnvPath(state), 'utf8')).toBe('BETTER_AUTH_SECRET=second\n');
    expect(argv).not.toContain('MOSS_TEST_HOOKS:1');
    expect(argv.some((arg) => arg.startsWith('MOSS_FRAME_ANCESTORS:')), 'a stack without hooks is framed by no other site').toBe(false);
    removeSecretEnv(state);
    expect(existsSync(secretEnvPath(state))).toBe(false);
  });
});
