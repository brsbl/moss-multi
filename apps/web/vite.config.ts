import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { provenance } from './vite-provenance.ts';
import { recoverableImports } from './vite-recoverable-imports.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const vendor = `${repoRoot}vendor/moss/packages`;
const editorUtils = `${vendor}/desktop/src/renderer/editor/utils`;

// Leaf modules replaced whole (A§2.1): moss's media URLs become the asset routes (A§16). The vendored files stay
// byte-identical, and a substitute reaches moss's own module as `@moss-pristine/<name>`.
const SUBSTITUTES: Record<string, string> = {
  [`${editorUtils}/asset-url.ts`]: `${repoRoot}apps/web/src/host/media/asset-url.ts`,
  [`${editorUtils}/media-server-url.ts`]: `${repoRoot}apps/web/src/host/media/media-server-url.ts`,
  // The in-app browser and web-embed lightbox frame the page in a sandboxed iframe (R4).
  [`${vendor}/desktop/src/renderer/editor/preview/RemoteWebSurface.tsx`]: `${repoRoot}apps/web/src/host/browser/RemoteWebSurface.tsx`,
};

function substitutes(): Plugin {
  return {
    name: 'moss-multi-substitutes',
    enforce: 'pre',
    load: {
      // Filtered in the bundler, so the hook never runs for the rest of the graph.
      filter: { id: /\/editor\/(?:utils\/(?:asset-url|media-server-url)\.ts|preview\/RemoteWebSurface\.tsx)$/ },
      handler(id) {
        const file = SUBSTITUTES[id];
        return file ? readFileSync(file, 'utf8') : null;
      },
    },
  };
}

// Which app the client is built for (src/host/platform): the web site by default. The bb plugin's build is served by
// the plugin from the exact routes under MOSS_BASE_PATH, as a static page shell (apps/bb-plugin/package.mjs).
const HOST = process.env.MOSS_HOST ?? 'web';
const BASE_PATH = HOST === 'web' ? undefined : process.env.MOSS_BASE_PATH;
if (HOST !== 'web' && !BASE_PATH) throw new Error(`MOSS_HOST=${HOST} needs MOSS_BASE_PATH`);

export default defineConfig({
  ...(BASE_PATH ? { base: BASE_PATH } : {}),
  // The page shell is prerendered by fetching it from a preview server Vite starts on "localhost". Where localhost
  // names both ::1 and 127.0.0.1 (CI's containers), the server can listen on one while the fetch goes to the other,
  // and the build fails with ECONNREFUSED. One address for both.
  ...(BASE_PATH ? { preview: { host: '127.0.0.1' } } : {}),
  define: { 'import.meta.env.MOSS_HOST': JSON.stringify(HOST) },
  plugins: [substitutes(), cloudflare({ viteEnvironment: { name: 'ssr' } }), tanstackStart(BASE_PATH ? { spa: { enabled: true } } : {}), viteReact(), provenance(repoRoot), recoverableImports()],
  resolve: {
    // moss's aliases in moss's order (A§2), for vendored code and for host code that imports it.
    alias: [
      { find: /^@moss\/shared$/, replacement: `${vendor}/shared/src/index.ts` },
      { find: /^@moss\/shared\/(.*)$/, replacement: `${vendor}/shared/src/$1` },
      { find: /^@\/(.*)$/, replacement: `${vendor}/shared/src/$1` },
      { find: /^@moss-desktop\/(.*)$/, replacement: `${vendor}/desktop/src/$1` },
      // moss-multi seams in vendored files call host hooks and slots (A§2.2).
      { find: /^@moss-multi\/host\/(.*)$/, replacement: `${repoRoot}apps/web/src/host/$1` },
      // @lexical/react's collaboration plugin, vendored with its seams (A§10.2).
      { find: /^@moss-multi\/lexical-react\/(.*)$/, replacement: `${repoRoot}vendor/lexical-react/$1` },
      { find: /^@moss-pristine\/(.*)$/, replacement: `${editorUtils}/$1.ts?pristine` },
    ],
    dedupe: ['react', 'react-dom', 'jotai', 'jotai-family', 'lexical', 'yjs', 'prismjs'],
  },
  build: {
    // Fonts stay files: the CSP's font-src is 'self' only (A§4.3).
    assetsInlineLimit: (file) => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
  },
});
