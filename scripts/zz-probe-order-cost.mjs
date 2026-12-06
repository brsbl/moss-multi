#!/usr/bin/env node
// PROBE (T9.64 order-first; never merged): workerd CPU and heap of a restore's reconcile and of a whole push of a note at
// the size limit, under each pairing of PROBE_COST_CONFIGS. Runs workerd itself (not wrangler) so V8 flags reach it:
// `--expose-gc --trace-gc` for the heap a request reaches (the highest heap in use before a GC during it, over the heap
// left after a full GC just before it), and, with PROBE_HEAP_NEED, the smallest `--max-heap-size` (1 MB steps) under
// which the request completes, as scripts/measure-memory.mjs bisects a phase. One PROBE-COST / PROBE-NEED line each.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { bundle } from './measure-converter.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(REPO, '.cache/measure');
const NAME = 'zz-order-cost';
const requireFromSync = createRequire(join(REPO, 'packages/sync/package.json'));
const WORKERD = createRequire(requireFromSync.resolve('wrangler'))('workerd').default;
const CONFIGS = (process.env.PROBE_COST_CONFIGS || 'stock,order:strict').split(',');
const SHAPES = (process.env.PROBE_COST_SHAPES || 'gaps-3435x60').split(',');
const FORMS = (process.env.PROBE_COST_FORMS || 'restore,push').split(',');
const BYTES = Number(process.env.PROBE_COST_BYTES || 2 * 1024 * 1024);
const RUNS = Number(process.env.PROBE_COST_RUNS || 3);
const NEED = process.env.PROBE_HEAP_NEED === '1';
const PORT = Number(process.env.PROBE_COST_PORT || 9590);
const GC_LINE = /(Scavenge|Minor Mark-Compact|Mark-Compact(?: \(reduce\))?|Mark-Sweep)\S*\s+([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB/;

function capnp(port, flags) {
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

async function startWorkerd(port, flags) {
  const dir = join(OUT, NAME);
  const file = join(dir, `workerd-${port}.capnp`);
  writeFileSync(file, capnp(port, flags));
  const stdbuf = spawnSync('stdbuf', ['-oL', '-eL', 'true']).status === 0;
  const [command, args] = stdbuf ? ['stdbuf', ['-oL', '-eL', WORKERD, 'serve', '--experimental', file]] : [WORKERD, ['serve', '--experimental', file]];
  const child = spawn(command, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const logs = { value: '' };
  child.stdout.on('data', (chunk) => { logs.value += chunk; });
  child.stderr.on('data', (chunk) => { logs.value += chunk; });
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`workerd exited before it served\n${logs.value.slice(-1_500)}`);
    try {
      const response = await fetch(`${origin}/ping`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) break;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error(`workerd did not serve in 60 s\n${logs.value.slice(-1_500)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { child, logs, origin };
}

async function stopWorkerd(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  await Promise.race([new Promise((resolve) => child.once('close', resolve)), new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

function processes() {
  const rows = [];
  if (!existsSync('/proc/self/stat')) return rows;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).split(' ');
      rows.push({ pid: Number(entry), ppid: Number(fields[1]), cpuMs: (Number(fields[11]) + Number(fields[12])) * 10, command: stat.slice(stat.indexOf('(') + 1, close) });
    } catch {
      // gone
    }
  }
  return rows;
}

function workerdCpu(rootPid) {
  const rows = processes();
  const family = new Set([rootPid]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const row of rows) if (family.has(row.ppid) && !family.has(row.pid)) { family.add(row.pid); changed = true; }
  }
  return rows.filter((row) => family.has(row.pid) && /workerd/.test(row.command)).reduce((sum, row) => sum + row.cpuMs, 0);
}

async function post(server, path) {
  const before = workerdCpu(server.child.pid);
  const logFrom = server.logs.value.length;
  const started = performance.now();
  const response = await fetch(`${server.origin}${path}`, { method: 'POST', signal: AbortSignal.timeout(900_000) });
  const body = await response.text();
  const wallMs = Math.round(performance.now() - started);
  const cpuMs = workerdCpu(server.child.pid) - before;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const gc = server.logs.value.slice(logFrom).split('\n').map((line) => GC_LINE.exec(line)).filter(Boolean).map((m) => ({ kind: m[1], before: Number(m[2]), after: Number(m[4]) }));
  return { ok: response.ok, status: response.status, body, wallMs, cpuMs, gc };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function traced() {
  const server = await startWorkerd(PORT, ['--expose-gc', '--trace-gc']);
  try {
    for (const shape of SHAPES) {
      for (const form of FORMS) {
        for (const config of CONFIGS) {
          const cpu = [];
          const peak = [];
          const base = [];
          let landed = null;
          let prepared = null;
          let failed = null;
          for (let run = 0; run < RUNS && !failed; run += 1) {
            const prepare = await post(server, `/prepare?shape=${shape}&bytes=${BYTES}`);
            if (!prepare.ok) { failed = `prepare ${prepare.status} ${prepare.body.slice(0, 200)}`; break; }
            prepared = JSON.parse(prepare.body);
            const gc = await post(server, '/gc');
            const rest = gc.gc.length ? gc.gc[gc.gc.length - 1].after : null;
            const result = await post(server, `/${form}?config=${encodeURIComponent(config)}`);
            if (!result.ok) { failed = `${result.status} ${result.body.slice(0, 200)}`; break; }
            landed = JSON.parse(result.body);
            cpu.push(result.cpuMs);
            base.push(rest);
            peak.push(result.gc.length ? Math.max(...result.gc.map((g) => g.before)) : null);
          }
          console.log(`PROBE-COST ${JSON.stringify({ shape, form, config, bytes: BYTES, prepared, landed, cpuMs: cpu, medianCpuMs: cpu.length ? median(cpu) : null, heapAtRestMb: base, heapPeakDuringMb: peak, ...(failed ? { failed } : {}) })}`);
        }
      }
    }
  } finally {
    await stopWorkerd(server.child);
  }
}

const OUT_OF_HEAP = /heap limit|out of memory/i;

/** Whether `steps` (paths POSTed in order) complete in a fresh workerd under `cap` MB. */
async function fits(cap, steps) {
  let server;
  try {
    server = await startWorkerd(PORT + 1, [`--max-heap-size=${cap}`]);
  } catch (error) {
    if (OUT_OF_HEAP.test(error.message) || /exited before it served/.test(error.message)) return false;
    throw error;
  }
  try {
    for (const step of steps) {
      const result = await post(server, step);
      if (!result.ok) throw new Error(`${step}: ${result.status} ${result.body.slice(0, 200)}`);
    }
    return server.child.exitCode === null && server.child.signalCode === null;
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    if (OUT_OF_HEAP.test(server.logs.value) || server.child.signalCode !== null || (server.child.exitCode ?? 0) >= 128) return false;
    throw error;
  } finally {
    await stopWorkerd(server.child);
  }
}

async function need(steps) {
  let low = 16;
  let high = 128;
  while (await fits(low, steps)) { high = low; low = Math.floor(low / 2); if (low < 2) return high; }
  while (!(await fits(high, steps))) { low = high; high *= 2; if (high > 1024) return null; }
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (await fits(mid, steps)) high = mid;
    else low = mid;
  }
  return high;
}

async function main() {
  await bundle(NAME, join(REPO, 'packages/sync/measure/zz-probe-reconcile-worker.ts'));
  if (!NEED) return traced();
  for (const shape of SHAPES) {
    const prepare = `/prepare?shape=${shape}&bytes=${BYTES}`;
    const started = Date.now();
    const prepared = await need([prepare]);
    console.log(`PROBE-NEED ${JSON.stringify({ shape, step: 'prepare only', needMb: prepared, seconds: Math.round((Date.now() - started) / 1000) })}`);
    for (const form of FORMS) {
      for (const config of CONFIGS) {
        const t = Date.now();
        const mb = await need([prepare, `/${form}?config=${encodeURIComponent(config)}`]);
        console.log(`PROBE-NEED ${JSON.stringify({ shape, form, config, needMb: mb, prepareOnlyMb: prepared, seconds: Math.round((Date.now() - t) / 1000) })}`);
      }
    }
  }
}

main().catch((error) => {
  console.log(`PROBE-COST-ERROR ${JSON.stringify(String(error.stack ?? error).slice(0, 1500))}`);
  process.exitCode = 1;
});
