// The pinned client: the files one commit built, as `pnpm build:bb-plugin` packaged them, checked against the hashes
// it recorded before anything is served. bb never serves code from the Moss site; a file that differs from its pin,
// or a file the pin does not name, stops the plugin from serving Moss at all.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

export interface Pin {
  /** The commit the client was built from. */
  commit: string;
  /** The client protocol the build speaks (packages/protocol client-protocol). */
  protocol: number;
  /** Every file of the build, by path under client/, with its SHA-256 (base64url). */
  files: Record<string, string>;
  /** The HTML-block frame document and its policy, from the same commit. */
  frame: { document: string; policy: string };
  /** Built from a working tree with changes (--allow-dirty): never served. */
  dirty?: boolean;
}

export interface PinnedClient {
  pin: Pin;
  shell: string;
  files: Map<string, { bytes: Buffer; type: string }>;
}

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.json': 'application/json', '.wasm': 'application/wasm',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8',
};

export const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('base64url');

function walk(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(root, join(dir, entry.name)) : [relative(root, join(dir, entry.name)).split(sep).join('/')]);
}

/** Reads and checks the build in `dir` (the package root); throws on any difference from its pin. */
export function loadPinnedClient(dir: string): PinnedClient {
  const pin = JSON.parse(readFileSync(join(dir, 'client.json'), 'utf8')) as Pin;
  if (pin.dirty !== false) throw new Error('the build is not from one commit (dirty or unmarked)');
  const root = join(dir, 'client');
  const present = walk(root);
  const extra = present.filter((file) => !(file in pin.files));
  if (extra.length) throw new Error(`files outside the pin: ${extra.slice(0, 3).join(', ')}`);
  const files = new Map<string, { bytes: Buffer; type: string }>();
  let shell: string | null = null;
  for (const [file, hash] of Object.entries(pin.files)) {
    const bytes = readFileSync(join(root, file));
    if (sha256(bytes) !== hash) throw new Error(`${file} differs from its pin`);
    if (file === '_shell.html') shell = bytes.toString('utf8');
    else files.set(file, { bytes, type: TYPES[extname(file)] ?? 'application/octet-stream' });
  }
  if (shell === null) throw new Error('the pin has no page shell');
  return { pin, shell, files };
}
