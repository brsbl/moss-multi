#!/usr/bin/env node
// PROBE (T9.64 certain-only; never merged): the CPU and the V8 heap of a restore's reconcile and of a whole push of a
// note at the size limit, in a fresh workerd per measurement run with --trace-gc and --expose-gc, under each config of
// PROBE_HEAP_CONFIGS. The worker collects garbage at the end of /prepare (gc 1) and at the end of the write (gc 2), so
// the write's phase is the GC trace between those two lines: its highest heap in use before a GC (garbage included)
// and the heap left after its closing full GC. Baseline: the heap left after gc 1. CPU: workerd's own /proc ticks
// (10 ms) over the write request, which includes the closing full GC. With PROBE_HEAP_NEED=1 the smallest
// --max-heap-size (1 MB steps) under which prepare and the write complete is bisected too, in fresh workerds.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from './measure-converter.mjs';
import { gcEvents, phaseFigures } from './measure-memory.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(REPO, '.cache/measure');
const NAME = 'zz-heap';
const CONFIGS = (process.env.PROBE_HEAP_CONFIGS || 'stock,stock:gated,certain:gated').split(',');
const SHAPES = (process.env.PROBE_HEAP_SHAPES || 'gaps-3435x60,edit-half-3435x60,ordinary,big-blocks,same-start').split(',');
const FORMS = (process.env.PROBE_HEAP_FORMS || 'restore,push').split(',');
const BYTES = Number(process.env.PROBE_HEAP_BYTES || 2 * 1024 * 1024);
const RUNS = Number(process.env.PROBE_HEAP_RUNS || 3);
const NEED = process.env.PROBE_HEAP_NEED === '1';
/** Configs too slow to run more than once on a shape (the code as it is on the full gaps takes about two minutes). */
const ONCE = (process.env.PROBE_HEAP_ONCE || '').split(',').filter(Boolean);
const requireFromSync = createRequire(join(REPO, 'packages/sync/package.json'));
const WORKERD = createRequire(requireFromSync.resolve('wrangler'))('workerd').default;

function config(port, flags) {
  const list = flags.map((flag) => JSON.stringify(flag)).join(', ');
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = .measured)],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
  v8Flags = [${list}],
);
const measured :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "2025-09-02",
  compatibilityFlags = ["nodejs_compat"],
);
`;
}

let nextPort = 9610;
async function start(flags) {
  const port = nextPort++;
  const dir = join(OUT, NAME);
  const file = join(dir, `workerd-${port}.capnp`);
  writeFileSync(file, config(port, flags));
  const stdbuf = spawnSync('stdbuf', ['-oL', '-eL', 'true']).status === 0;
  const [command, args] = stdbuf ? ['stdbuf', ['-oL', '-eL', WORKERD, 'serve', '--experimental', file]] : [WORKERD, ['serve', '--experimental', file]];
  const child = spawn(command, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const logs = { value: '' };
  child.stdout.on('data', (chunk) => { logs.value += chunk; });
  child.stderr.on('data', (chunk) => { logs.value += chunk; });
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`workerd exited before it served\n${logs.value.slice(-1500)}`);
    try {
      const response = await fetch(`${origin}/ping`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(2_000) });
      if (response.ok) break;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error('workerd did not serve in 60 s');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { child, logs, origin };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

/** CPU ms of the workerd process (the spawned stdbuf execs into it), from /proc. */
function cpuOf(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(fields[11]) + Number(fields[12])) * 10;
  } catch {
    return NaN;
  }
}

async function post(server, path) {
  const response = await fetch(`${server.origin}${path}`, { method: 'POST', headers: { connection: 'close' }, signal: AbortSignal.timeout(900_000) });
  return { ok: response.ok, status: response.status, body: await response.text() };
}

async function testingCount(server, count) {
  const deadline = Date.now() + 15_000;
  while (gcEvents(server.logs.value).filter((event) => event.testing).length < count) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** One measurement in a fresh workerd: prepare, then the write, with the GC trace split at the two gc() lines. */
async function once(shape, form, cfg, cap = null) {
  const flags = ['--expose-gc', '--trace-gc', ...(cap ? [`--max-heap-size=${cap}`] : [])];
  const server = await start(flags);
  try {
    const prepare = await post(server, `/prepare?shape=${shape}&bytes=${BYTES}`);
    if (!prepare.ok) return { failed: `prepare ${prepare.status} ${prepare.body.slice(0, 160)}` };
    await testingCount(server, 1);
    const cut1 = server.logs.value.length;
    const base = phaseFigures(gcEvents(server.logs.value.slice(0, cut1)));
    const cpu0 = cpuOf(server.child.pid);
    const write = await post(server, `/${form}?config=${encodeURIComponent(cfg)}`);
    const cpuMs = cpuOf(server.child.pid) - cpu0;
    if (!write.ok) return { failed: `${form} ${write.status} ${write.body.slice(0, 160)}` };
    await testingCount(server, 2);
    const cut2 = server.logs.value.length;
    const phase = phaseFigures(gcEvents(server.logs.value.slice(cut1, cut2)));
    const check = await post(server, '/check');
    return { prepared: JSON.parse(prepare.body), result: JSON.parse(write.body), landed: check.ok ? JSON.parse(check.body).landed : `check ${check.status}`, cpuMs, baseMb: base.restMb, peakMb: phase.highMb, afterMb: phase.restMb };
  } catch (error) {
    return { failed: String(error.message ?? error).slice(0, 300), exit: server.child.exitCode, signal: server.child.signalCode, log: server.logs.value.slice(-300) };
  } finally {
    await stop(server.child);
  }
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function main() {
  mkdirSync(join(OUT, NAME), { recursive: true });
  await bundle(NAME, join(REPO, 'packages/sync/measure/zz-probe-reconcile-worker.ts'));
  for (const shape of SHAPES) {
    for (const form of FORMS) {
      for (const cfg of CONFIGS) {
        const runs = [];
        const n = ONCE.includes(`${shape}:${cfg}`) ? 1 : RUNS;
        for (let k = 0; k < n; k++) {
          const run = await once(shape, form, cfg);
          runs.push(run);
          if (run.failed) break;
        }
        const ok = runs.filter((run) => !run.failed);
        console.log(`PROBE-HEAP ${JSON.stringify({
          shape, form, config: cfg, runs: runs.length, prepared: ok[0]?.prepared, result: ok[0]?.result, landed: ok.map((run) => run.landed),
          cpuMs: ok.map((run) => run.cpuMs), medianCpuMs: ok.length ? median(ok.map((run) => run.cpuMs)) : null,
          baseMb: ok.map((run) => run.baseMb), peakMb: ok.map((run) => run.peakMb), afterMb: ok.map((run) => run.afterMb),
          peakOverBaseMb: ok.map((run) => Number((run.peakMb - run.baseMb).toFixed(1))),
          ...(runs.some((run) => run.failed) ? { failed: runs.find((run) => run.failed) } : {}),
        })}`);
        if (NEED && ok.length) {
          // The smallest --max-heap-size under which prepare and the write both complete, searched down from 128 MB.
          let low = 8;
          let high = 128;
          const fits = async (cap) => !(await once(shape, form, cfg, cap)).failed;
          if (!(await fits(high))) {
            console.log(`PROBE-NEED ${JSON.stringify({ shape, form, config: cfg, needMb: '>128' })}`);
            continue;
          }
          while (high - low > 1) {
            const mid = Math.floor((low + high) / 2);
            if (await fits(mid)) high = mid;
            else low = mid;
          }
          console.log(`PROBE-NEED ${JSON.stringify({ shape, form, config: cfg, needMb: high })}`);
        }
      }
    }
  }
}

main().catch((error) => {
  console.log(`PROBE-HEAP-ERROR ${JSON.stringify(String(error.stack ?? error).slice(0, 1500))}`);
  process.exitCode = 1;
});
