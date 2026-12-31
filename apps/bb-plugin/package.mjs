#!/usr/bin/env node
// Builds Moss Next for bb from one commit, in one command:
//   pnpm build:bb-plugin --out <empty or new folder> [--allow-dirty]
// It builds the client for the bb plugin's host (MOSS_HOST=bb-plugin), pins every file of it by hash in client.json
// with the commit and the client protocol, and lays the plugin out beside it: package.json, server/, app/. The result
// installs in bb with `bb plugin install path:<folder>`; the Moss site's address is set in bb afterwards, never here.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CLIENT_PROTOCOL } from '../../packages/protocol/src/client-protocol.ts';
import { HTML_FRAME_DOCUMENT, HTML_FRAME_POLICY } from '../../packages/protocol/src/html-frame.ts';
import { PLUGIN_ROUTES } from '../../packages/protocol/src/bb-plugin.ts';
import { asideWhile, changedDuring } from './src/build/checks.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const web = join(repo, 'apps/web');
const { values } = parseArgs({ options: { out: { type: 'string' }, 'allow-dirty': { type: 'boolean', default: false } } });
if (!values.out) throw new Error('usage: pnpm build:bb-plugin --out <folder>');
const out = resolve(values.out);
if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
if (out === repo || out.startsWith(repo + sep)) throw new Error('--out must be outside the repository');

const git = (...args) => {
  const run = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};
const checkout = () => ({ commit: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain') !== '' });
const start = checkout();
const { commit, dirty } = start;
if (dirty && !values['allow-dirty']) throw new Error('the working tree has changes: commit them, so the plugin is one commit');
// A dirty build is marked so, and the plugin refuses to serve it (src/server/pin.ts): it is for looking, not using.
if (dirty) console.warn('building from a working tree with changes: the plugin will refuse to serve this build');

// Vite's Cloudflare plugin reads the Worker's local vars; the client build needs none, so a throwaway secret stands in.
const devVars = join(web, '.dev.vars');
const ownVars = !existsSync(devVars);
if (ownVars) writeFileSync(devVars, `BETTER_AUTH_SECRET=${randomBytes(32).toString('hex')}\nBETTER_AUTH_URL=http://127.0.0.1:1\n`);
const dist = join(web, 'dist');
try {
  // The web app's own build in dist is set aside while this one uses it, and put back after.
  asideWhile(dist, () => {
    const build = spawnSync(process.execPath, [join(web, 'node_modules/vite/bin/vite.js'), 'build'], {
      cwd: web,
      stdio: 'inherit',
      env: { ...process.env, MOSS_HOST: 'bb-plugin', MOSS_BASE_PATH: `${PLUGIN_ROUTES.static}/`, NO_COLOR: '1' },
    });
    if (build.status !== 0) throw new Error('the client build failed');
    const client = join(out, 'client');
    mkdirSync(out, { recursive: true });
    cpSync(join(dist, 'client'), client, { recursive: true });
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
    const files = {};
    for (const file of walk(client).sort()) {
      const name = relative(client, file).split(sep).join('/');
      if (name.startsWith('.') || name.includes('/.')) { rmSync(file); continue; }
      files[name] = createHash('sha256').update(readFileSync(file)).digest('base64url');
    }
    if (!files['_shell.html']) throw new Error('the build made no page shell');
    writeFileSync(join(out, 'client.json'), JSON.stringify({ commit, dirty, protocol: CLIENT_PROTOCOL, files, frame: { document: HTML_FRAME_DOCUMENT, policy: HTML_FRAME_POLICY } }, null, 2) + '\n');
  });
} finally {
  if (ownVars) rmSync(devVars, { force: true });
}

// The plugin itself: its server and its page in bb, without tests.
for (const part of ['server', 'app']) {
  cpSync(join(here, 'src', part), join(out, part), { recursive: true, filter: (source) => !/\.test\.tsx?$/.test(source) });
}
const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'));
writeFileSync(join(out, 'package.json'), JSON.stringify({ ...manifest, mossNext: { commit } }, null, 2) + '\n');
// Still the commit it started from: a package built while the checkout changed is no one commit's.
const changed = changedDuring(start, checkout());
if (changed) {
  rmSync(out, { recursive: true, force: true });
  throw new Error(`${changed}: package again from one commit`);
}
console.log(`Moss Next ${commit.slice(0, 12)}: ${out}`);
