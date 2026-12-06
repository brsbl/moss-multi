#!/usr/bin/env node
// PROBE (T9.64 identity-first; never merged): the workerd CPU and V8 heap of a restore's reconcile and of a whole push
// at the size limit, as the code is, with the word edit alone, and restoring by block ids; and of a version capture
// with and without block ids. One workerd run with `--trace-gc --expose-gc`; each measurement prepares its note, forces
// a full GC, then runs the write once. Heap: the highest heap in use before any GC during the write (garbage included)
// and the highest left after a full GC, each less the heap left after the forced GC before it (the prepared note).
// CPU: the workerd process's ticks from /proc (10 ms). Prints one PROBE-HEAP line per measurement.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { bundle } from './measure-converter.mjs';
import { gcEvents } from './measure-memory.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(REPO, '.cache/measure');
const requireFromSync = createRequire(join(REPO, 'packages/sync/package.json'));
const WORKERD = createRequire(requireFromSync.resolve('wrangler'))('workerd').default;
const NAME = 'zz-t964';
const PORT = Number(process.env.PROBE_HEAP_PORT || 9530);
const SHAPES = (process.env.PROBE_HEAP_SHAPES || 'gaps-3435x60,ordinary').split(',');
const CONFIGS = (process.env.PROBE_HEAP_CONFIGS || 'stock,stock:gated,identity:gated').split(',');
const RUNS = Number(process.env.PROBE_HEAP_RUNS || 2);
const BYTES = Number(process.env.PROBE_HEAP_BYTES || 2 * 1024 * 1024);

function config(port) {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [(name = "main", worker = .measured)],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
  v8Flags = ["--trace-gc", "--expose-gc"],
);

const measured :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "2025-09-02",
  compatibilityFlags = ["nodejs_compat"],
);
`;
}

function cpuOf(pid) {
  if (!existsSync(`/proc/${pid}/stat`)) return 0;
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(fields[11]) + Number(fields[12])) * 10;
}

async function start() {
  const dir = join(OUT, NAME);
  const file = join(dir, 'workerd.capnp');
  writeFileSync(file, config(PORT));
  const stdbuf = spawnSync('stdbuf', ['-oL', '-eL', 'true']).status === 0;
  const [command, args] = stdbuf ? ['stdbuf', ['-oL', '-eL', WORKERD, 'serve', '--experimental', file]] : [WORKERD, ['serve', '--experimental', file]];
  const child = spawn(command, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const logs = { value: '' };
  child.stdout.on('data', (chunk) => { logs.value += chunk; });
  child.stderr.on('data', (chunk) => { logs.value += chunk; });
  const origin = `http://127.0.0.1:${PORT}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`workerd exited\n${logs.value.slice(-2000)}`);
    try {
      const response = await fetch(`${origin}/ping`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(2000) });
      if (response.ok) break;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error(`workerd did not serve\n${logs.value.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // The workerd process itself: stdbuf execs it, so the child's pid is workerd's.
  return { child, logs, origin };
}

async function call(server, path) {
  const response = await fetch(`${server.origin}${path}`, { method: 'POST', headers: { connection: 'close' }, signal: AbortSignal.timeout(900_000) });
  return { ok: response.ok, status: response.status, body: await response.text() };
}

async function measure(server, path) {
  await call(server, '/gc');
  // Let the GC line reach the log.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const baseEvents = gcEvents(server.logs.value);
  const baseMb = baseEvents.length ? baseEvents[baseEvents.length - 1].after : null;
  const mark = server.logs.value.length;
  const cpu0 = cpuOf(server.child.pid);
  const t0 = performance.now();
  const result = await call(server, path);
  const wallMs = Math.round(performance.now() - t0);
  const cpuMs = cpuOf(server.child.pid) - cpu0;
  await call(server, '/gc');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const events = gcEvents(server.logs.value.slice(mark));
  const during = events.slice(0, -1);
  const full = during.filter((event) => event.kind !== 'Scavenge' && event.kind !== 'Minor Mark-Compact');
  const highMb = during.reduce((high, event) => Math.max(high, event.before), events.at(-1)?.before ?? 0);
  const liveMb = full.reduce((high, event) => Math.max(high, event.after), 0);
  const round = (n) => (n === null ? null : Math.round(n * 10) / 10);
  return {
    ok: result.ok, status: result.status, body: result.body.slice(0, 300), cpuMs, wallMs, baseMb: round(baseMb),
    highMb: round(highMb), highOverBaseMb: baseMb === null ? null : round(highMb - baseMb), liveOverBaseMb: baseMb === null || !full.length ? null : round(liveMb - baseMb), gcs: during.length,
  };
}

async function main() {
  mkdirSync(join(OUT, NAME), { recursive: true });
  rmSync(join(OUT, NAME, 'worker.js'), { force: true });
  await bundle(NAME, join(REPO, 'packages/sync/measure/zz-probe-reconcile-worker.ts'));
  const server = await start();
  try {
    for (const shape of SHAPES) {
      for (const ids of ['0', '1']) {
        const prepared = await call(server, `/prepare?shape=${shape}&bytes=${BYTES}`);
        const out = await measure(server, `/capture?ids=${ids}`);
        console.log(`PROBE-HEAP ${JSON.stringify({ shape, form: 'capture', config: ids === '1' ? 'with block ids' : 'without', prepared: prepared.body.slice(0, 200), ...out })}`);
      }
      for (const form of ['restore', 'push']) {
        for (const configName of CONFIGS) {
          if (form === 'push' && configName.startsWith('identity')) continue;
          for (let run = 0; run < RUNS; run++) {
            const prepared = await call(server, `/prepare?shape=${shape}&bytes=${BYTES}`);
            if (!prepared.ok) {
              console.log(`PROBE-HEAP ${JSON.stringify({ shape, form, config: configName, failed: prepared.body.slice(0, 300) })}`);
              break;
            }
            const out = await measure(server, `/${form}?config=${encodeURIComponent(configName)}`);
            console.log(`PROBE-HEAP ${JSON.stringify({ shape, form, config: configName, run, prepared: JSON.parse(prepared.body), ...out })}`);
          }
        }
      }
    }
  } finally {
    try {
      process.kill(-server.child.pid, 'SIGKILL');
    } catch {
      server.child.kill('SIGKILL');
    }
  }
}

main().catch((error) => {
  console.log(`PROBE-HEAP-ERROR ${JSON.stringify(String(error.stack ?? error).slice(0, 1500))}`);
  process.exitCode = 1;
});
