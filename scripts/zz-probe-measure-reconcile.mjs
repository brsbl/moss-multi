#!/usr/bin/env node
// PROBE (T9.58f reconcile-pairing; never merged): workerd CPU of a restore's reconcile and of a whole push of a note
// at the size limit, under each pairing named in PROBE_COST_CONFIGS. Prints one PROBE-COST line per measurement.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { bundle, startWorker, stop } from './measure-converter.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CONFIGS = (process.env.PROBE_COST_CONFIGS || 'stock,kept:whole,ruled:words').split(',');
const SHAPES = (process.env.PROBE_COST_SHAPES || 'gaps-838x250,gaps-3435x60,ordinary,big-blocks,same-start').split(',');
const BYTES = Number(process.env.PROBE_COST_BYTES || 2 * 1024 * 1024);
const RUNS = Number(process.env.PROBE_COST_RUNS || 3);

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
      // the process exited while being read
    }
  }
  return rows;
}

function workerdCpu(rootPid) {
  const rows = processes();
  const family = new Set([rootPid]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const row of rows) {
      if (family.has(row.ppid) && !family.has(row.pid)) {
        family.add(row.pid);
        changed = true;
      }
    }
  }
  return rows.filter((row) => family.has(row.pid) && /workerd/.test(row.command)).reduce((sum, row) => sum + row.cpuMs, 0);
}

async function timed(server, path) {
  const before = workerdCpu(server.child.pid);
  const started = performance.now();
  const response = await fetch(`${server.origin}${path}`, { method: 'POST', headers: { connection: 'close' }, signal: AbortSignal.timeout(600_000) });
  const body = await response.text();
  const wallMs = Math.round(performance.now() - started);
  const cpuMs = workerdCpu(server.child.pid) - before;
  return { ok: response.ok, status: response.status, body, wallMs, cpuMs };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function main() {
  await bundle('zz-reconcile', join(REPO, 'packages/sync/measure/zz-probe-reconcile-worker.ts'));
  const server = await startWorker('zz-reconcile', 9490);
  try {
    for (const shape of SHAPES) {
      for (const form of ['restore', 'push']) {
        for (const config of CONFIGS) {
          const cpu = [];
          const wall = [];
          let landed = null;
          let prepared = null;
          let failed = null;
          for (let run = 0; run < RUNS && !failed; run += 1) {
            const prepare = await timed(server, `/prepare?shape=${shape}&bytes=${BYTES}`);
            if (!prepare.ok) { failed = `prepare ${prepare.status} ${prepare.body.slice(0, 200)}`; break; }
            prepared = JSON.parse(prepare.body);
            const result = await timed(server, `/${form}?config=${encodeURIComponent(config)}`);
            if (!result.ok) { failed = `${result.status} ${result.body.slice(0, 200)}`; break; }
            landed = JSON.parse(result.body);
            cpu.push(result.cpuMs);
            wall.push(result.wallMs);
          }
          console.log(`PROBE-COST ${JSON.stringify({ shape, form, config, bytes: BYTES, prepared, landed, cpuMs: cpu, medianCpuMs: cpu.length ? median(cpu) : null, wallMs: wall, ...(failed ? { failed } : {}) })}`);
        }
      }
    }
  } finally {
    await stop(server.child);
  }
}

main().catch((error) => {
  console.log(`PROBE-COST-ERROR ${JSON.stringify(String(error.stack ?? error).slice(0, 1500))}`);
  process.exitCode = 1;
});
