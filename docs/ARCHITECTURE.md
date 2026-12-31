# moss-multi architecture

Design of record for the restart (2026-10-02). PRODUCT.md holds the owner's decisions; this file says how they are built. Changing a PRODUCT line needs the owner. Changing this file needs a stated reason in the same commit.

**Citation key.** `P:<section>` is a PRODUCT.md section (Collab, Notes, People, Meaning, Agents, Tech, Viewports). `Rn` is restart ruling n. `L§x.y` is docs/history/LEARNINGS.md. `S-ren`, `S-conv`, `S-gd`, `S-prior`, `S-test` are the surveys in docs/design/surveys (moss-renderer, moss-nodes-converter, glyphdown-backend, prior-solutions, test-infra). `SPn` is a spike (§22). `Tm.n` is a BUILDPLAN task.

## 0. Invariants every section serves

1. **One source of truth per value.** For an open doc, the Y.Doc is the only content, title and frontmatter source. Everything else (D1 title and filename, sidebar rows, search, exports) is a projection with one writer. [P:Tech; L§7.1 #5; L§3 pattern 3]
2. **Nothing editable before it is bound and synced.** Every input either lands or is visibly refused. [R2; P:Notes title rule; L§4.4]
3. **Port moss, don't reimplement it.** Changes are small marked seams at module boundaries, so a re-pin is mechanical. [P intro; R1; R13; L§7.1 #4]
4. **One of each.** One converter, one roles module, one kick path, one navigation owner, one terminal store, one DOM contract. [P:Tech; L§4.6; L§4.10]
5. **Glyphdown as-is wherever PRODUCT is silent.** Each divergence below cites the line that forces it. [P:Tech last bullet; L§1.1]
6. **The real stack and a real browser, with tests run in remote CI only.** [R6; L§7.1 #3]

## 1. System at a glance

```
Browser tab
  moss App (vendored, client-only) ──window.electronAPI──► host/bridge  (REST · Y.Doc · browser APIs · localStorage)
  per editor pane: <LexicalCollaboration> + MossCollaborationPlugin ──1 WS /parties/doc-d-o/<docId>──► DocDO(docId)
  workspace channel (one per tab) ──────────────────────1 WS /api/workspace/ws──────────────► PrincipalDO(principalId)
Worker (one script): /api/version → /__test → /api/auth → /api/workspace/ws → /api/* → /parties/doc-d-o → /frame/html → Start SSR
  D1: accounts, vaults/folders/docs, grants, links, invites, notifications, assets, prefs
  R2: content-addressed asset blobs; version spill
  DocDO ─RPC─► SearchDO('global'), PrincipalDO(*)      DocDO ─D1─► docs.title / filename / updated_at projections
CLI + folder-watch daemon ──REST (Bearer)──► /api/docs/:id/{content,push} …
```

## 2. Repository layout

```
PRODUCT.md  BUILDPLAN.md  PROGRESS.md  README.md
docs/        ARCHITECTURE.md  METHOD.md (gotchas every agent reads)  DEVIATIONS.md (registry)
             design/<topic>.md (milestone design reviews)  design/surveys/  history/  briefs/ (pruned at milestone close)
package.json (packageManager, pnpm.overrides, patchedDependencies)  pnpm-workspace.yaml  .node-version
patches/y-partyserver@2.2.0.patch                      # the only dependency patch
vendor/
  moss/                       # mirror of moss@762abb777, same relative layout, so relative imports resolve unchanged
    PORTED.json               # per file: path, pin, upstreamSha256, mode verbatim|patched|substituted|extracted, patch
    logos/moss-sprout-icon.png  tsconfig.base.json (extended by shared's tsconfig)
    packages/shared/{src/**, tailwind.config.ts, tsconfig.json}
    packages/desktop/src/{renderer/**, common/**, types/electron-api.d.ts, renderer-env.d.ts}
    .ladle/**  packages/desktop/stories/**   # unused by the app; `pristine` builds the Ladle oracle from them (§22 OA1)
  lexical-react/              # LexicalCollaborationPlugin.tsx + shared/useYjsCollaboration.tsx @ @lexical/react 0.48.0
  patches/{moss,lexical-react}/<path>.patch
apps/web/                     # TanStack Start app + Worker
  wrangler.jsonc  vite.config.ts  tailwind.config.ts  postcss.config.cjs  drizzle.config.ts  drizzle/*.sql
  src/server.ts  src/env.ts  src/routes/**  src/client/**  src/auth/**  src/db/**
  src/api/       router, docs, folders, vaults, workspace, trash, members, share-links, invites, notifications,
                 assets, unfurl+ssrf, search, agents, prefs, access (the one resolver), fanout (the one kick path), test-hooks
  src/host/      everything moss lacks, outside vendor/: bridge/ (electronAPI adapter), affordances.ts, navigation.ts,
                 substitutes/ (asset-url, media-server-url, RemoteWebSurface), collab/ (doc-session, provider, hardening,
                 heartbeat, connection-truth, terminal, title-binding, frontmatter-binding, presence, colors, cursors,
                 undo, origins, excluded-properties, layout-local, registers), workspace/ (channel), surfaces/
                 (LoginCard, DenialPage, ShareDialog, VaultSwitcher, Bell, HistoryView, SuggestionsPanel,
                 ConnectionIndicator, ConnectionBanner, AgentsSettings)
packages/
  protocol/   close codes, messages, routes, roles.ts, limits, retention constant, dom-contract.ts
  core/       pure: doc-fields, text-diff, merge (3-way), reconcile (identity-preserving), anchors, quote, filenames,
              folder-tree, search-core, ratelimit
  sync/       DocDO (modules: persistence, admission+gates, projections, awareness, payloads), PrincipalDO, SearchDO,
              server-doc (headless binding + serverWrite), converter host
  ui/         moss DS extensions (AvatarChip, FacePile, Banner, MemberRow, InboxItem, VaultSwitcher parts) + stories
  cli/        moss-multi CLI and folder-watch daemon
  viewer/     the read-only viewer bundle (T0.13): moss's MarkdownEditor unbound, with host-injected services
e2e/          playwright.config.ts, lib/, selftest/, journeys/, parity/, calibration/, qa/
scripts/      stack.mjs, qa.mjs, moss-vendor.mjs, provenance.mjs, ci/plan.mjs, ci/minutes.mjs, ci/trace.mjs
.github/workflows/  ci.yml, red-proof.yml, deploy-staging.yml (canary from M1)
```

- **Web-only code never lives in a mirrored vendor directory**, so the vendor tree stays diffable against upstream. [S-prior §15]
- **Aliases are global and match moss's order.** `@/*` maps to `vendor/moss/packages/shared/src/*`. `@moss/shared` maps to that package's `index.ts`, and `@moss/shared/*` to its subpaths. `@moss-desktop/*` maps to `vendor/moss/packages/desktop/src/*` for host and server imports. SP1 proves that the client build resolves them. [S-ren §5.2; L§4.18]
- **`packages/ui` extends the moss DS before any new surface uses it.** It imports moss primitives and tokens only, and a lint rule forbids raw color literals. Each primitive has a Ladle story that CI builds and screenshots. [P intro; L§1.1; L§4.1]

### 2.1 Vendoring and re-pinning

- **Source.** `scripts/moss-vendor.mjs` copies from a read-only snapshot of moss@762abb777 (`.refs/moss`, or a `git archive` of a temp clone of brsbl/moss). It never reads or writes `~/Code/moss`. [R1; L§0 inventory]
- **Header.** Line 1 of every vendored source file reads `// ported-from: <path> @ 762abb777`, using `/* */` in CSS. JSON, `?raw` markdown and binaries get no header and are listed in `PORTED.json`. [R1; S-ren §6.5]
- **Patches.** A change to a vendored file is applied in the tree and also stored as `vendor/patches/moss/<path>.patch` against the pristine bytes. Each hunk is marked `// moss-multi seam: <id> (<cite>)`.
- **Substitution.** When a whole small leaf module is platform-specific, a Vite `enforce:'pre'` transform swaps its source by absolute path and the vendored file stays byte-identical. This applies to `editor/utils/asset-url.ts`, `editor/utils/media-server-url.ts` and `editor/preview/RemoteWebSurface.tsx`. [S-ren §6.4; L§4.18]
- **Extraction.** The converter split (§12) is generated, never hand-moved. `moss-vendor.mjs extract` reads a committed AST symbol manifest and emits, from pristine upstream, the pure modules (`mode: extracted`, listing their source symbols) and the residual files that now import them (`mode: patched`, generated). A 3.7k-line deletion patch would conflict on every upstream edit and hide upstream transformer changes from the drift check. [S-conv §2.3; L§4.1]
- **Re-pinning.** `moss-vendor.mjs repin <sha>` rewrites header plus upstream bytes, re-runs extraction, runs `git apply --3way` for each remaining patch, reports conflicts and new or deleted upstream files, and re-hashes.
- **The CI drift check.** A verbatim file, with its header stripped, must hash to `upstreamSha256`. A patched file must equal upstream plus its patch. Extracted files must equal a fresh extraction from pristine.
- **One pin for every file.** Pin changes are owner-gated, single-commit baseline reviews. At each milestone close, `drift` reports upstream changes since the pin that touch vendored files; it changes nothing. [L§4.1 mixed pins, re-audit; L§1.1]
- **The same mechanism covers `vendor/lexical-react`** at @lexical/react 0.48.0. [R12]
- **Excluded from the vendor tree:** `R/dev/base-ui-sandbox`, Electron `main/` and `preload/`, `packages/web` and `packages/db`. `R/main.tsx` and `index.html` are vendored but unused; they are the reference for the host entry. [S-ren §6.3]

### 2.2 Seam once, fill in host

Each patched vendor file gets all of its seams in one task, as calls into host hooks or slots. Later milestones then change host files only, which keeps vendor diffs small and lets lanes run in parallel. [S-prior §15 "plan the note-view seam"]

| Vendored file | Seams | Installed |
|---|---|---|
| `R/editor/MarkdownEditor.tsx` | `collaboration` prop (bound mode: `editorState:null`, `editable:false`, no serialized-state cache, plugin replaces `<HistoryPlugin/>`, composer key without `readOnly`, throw if `updateContentFromMarkdown` runs bound); re-exports from `markdown/*`; `--link-selection` mark becomes a CSS highlight (§10.10) | T0.6, T0.8, T0.P |
| `R/panels/CanvasAreaContent.tsx` | one `useMossMultiPane(note)` hook: bound init returns early before `getById`; save, disk, agent, flush and `syncH1ToTitle` paths removed when bound; mount gate on first sync; title binding slot; frontmatter binding; top-bar collab slot; terminal subscription; hide-registry reads; the `data-top-bar`, `data-editor-canvas` and `data-editor-pane` attributes (§19) | T0.8 |
| `R/App.tsx` | AI action and ⌘K hidden; Rename hidden until the title binds; duplicate through the server; "+ Note" blurs its trigger and arms the opening guard (T0.P), then focuses the title (R2, §9); phone notes-panel overlay | T0.5b, T0.P, T1.4, T1.8, T2.7 |
| NotesListPanelContent, TrashedNotesPanelContent, `S/…/NotesListPanel`, SettingsModal, slash registry, VideoPastePlugin, MediaDropPlugin | hide-registry and `staged` reads (a refused upload is announced; T3.1 unstaged `media-upload`); `data-sidebar-row`; a folder "Share…" item slot; no move or folder actions on surfaced shared rows, and the Shared section (§11); Agents section in Settings | T0.5b, T0.P, T3.6 |
| Shared DS primitives (dialog, alert-dialog, dropdown-menu, context-menu, popover, tooltip) | `data-overlay-surface` on every opened surface (§19); moss at the pin has none of the §19 attributes | T0.5b |
| `S/state/atoms.ts` | split navigation (back, forward, left pane) never shows one doc in both panes (§10.1) | T1.6 |
| 8 decorator nodes and `CommentPlugin`, `comment-import` | class/view split and `commands.ts`, generated by extraction (§2.1); register getter and setter seams in the extracted classes (§10.10) | T0.6, T1.9 |
| ColorCodePlugin, CodeNodeNormalization, ChecklistSortPlugin, FileLinkPlugin, MathCalculationPlugin | remote-origin and read-only guards; no initial sweep on a bound doc; overlays instead of tree writes | T1.6, T3.3 |
| `R/editor/plugins/TabBarPlugin.tsx` | a read-only editor's tabs switch but never add, rename, delete or reorder (moss gates only tab-width resize) | T0.13 |
| `HtmlBlockquoteNode.tsx` view, `useHtmlPreviewImage`, `IframeFrame` | no request for a moss-asset:// preview screenshot, which a browser never loads (T0.P); the live sandboxed iframe is the static preview, and srcDoc frames load `/frame/html` by postMessage (T3.2) | T0.P, T3.2 |
| Comment UI (8 call sites, `CommentPlugin`) | CRDT comment adapter | M4 |

## 3. Toolchain and pinned versions

Every runtime dependency is pinned exactly. `pnpm.overrides` force `lexical` and every `@lexical/*` to 0.48.0, and force `yjs` to 13.6.31 (including `@lexical/yjs>yjs`). `resolve.dedupe` covers react, react-dom, jotai, jotai-family, lexical, `@lexical/*`, yjs and prismjs. [L§4.2; L§4.18; S-ren §5.7] The base is the set proven together at moss-collab@9104ceb, except where moss@762abb777 dictates otherwise. [S-prior §19]

| Area | Pins |
|---|---|
| Runtime and tooling | Node 24 LTS (arm64 locally, verified per run; translated Node refused), pnpm 10.30.1, TypeScript 5.9.3 [L§4.18; L§5.1] |
| React | react and react-dom **19.3.0**, moss's version; unproven with Start (SP1) |
| Web framework | @tanstack/react-start 1.168.32, react-router 1.170.18, router-plugin 1.168.23, react-query 5.101.0 |
| Build | vite 8.1.5, @vitejs/plugin-react 6.0.2 (glyphdown's; 4.x peers stop at vite 7), @cloudflare/vite-plugin 1.46.0, wrangler 4.113.0 (workerd 1.20260721.1), @cloudflare/workers-types 4.20260702.1; `compatibility_date` 2025-09-02 with `nodejs_compat` |
| Data and auth | better-auth 1.6.23, drizzle-orm 0.45.2, drizzle-kit 0.31.10 |
| CRDT | yjs 13.6.31, y-protocols 1.0.7, lib0 0.2.117, y-partyserver 2.2.0 (patched `unload`→`pagehide`), partyserver 0.5.8 |
| Lexical | lexical and every `@lexical/*` at **0.48.0**, including yjs, headless, code-core, code-prism and extension (R1). No `@lexical/yjs` patch: its two fixes are upstream or obsolete at 0.48. [S-prior §2.2] |
| Moss UI | tailwindcss 3.4.19 (not v4), @base-ui/react 1.6.0, jotai 2.20.2, jotai-family 1.1.0, lucide-react 0.577.0, @floating-ui/react 0.27.20, recharts 3.10.1, prismjs 1.30.0, react-colorful, cva, clsx, tailwind-merge, js-yaml and moss's font packages, all at moss's lockfile versions |
| Merge and CLI | @sanity/diff-match-patch 3.2.0, commander 14.0.3 |
| Tests (CI only) | vitest 4.1.10, fast-check 4.9.0, @playwright/test 1.61.1, @cloudflare/vitest-pool-workers matching wrangler, pixelmatch, pngjs |

## 4. Worker and web app

### 4.1 Routing order (`apps/web/src/server.ts`)

The Worker exports `createServerEntry({fetch})` and re-exports the DO classes. [S-gd §1; S-prior §12; L§4.7]

1. **`/api/version`** answers GET only (405 otherwise) with `cache-control: no-store` and `{commit, headSha, dirty, diffHash, bundleHash, clientHash, buildTime, env}`. [L§4.18; S-test §2.4]
2. **`/__test/*`** works only behind the four-condition gate (§19). Otherwise it returns the same 404 as an unknown route.
3. **`/api/auth/*`** goes to `handleAuthRoute`, which wraps better-auth built per request. Sign-out fans out first (§7).
4. **`/api/workspace/ws`** authenticates through the origin gate (§18), then upgrades to `PrincipalDO(principalId)` (§5.2).
5. **`/api/*`** goes to `handleApi`, which runs the origin gate (§18) before any unsafe method. Unknown paths get a JSON 404.
6. **`/parties/doc-d-o/<docId>`** is the only party namespace; any other gets 404.
   - First, the client protocol (`packages/protocol/client-protocol.ts`, registers.md rule 10): every doc socket names it as `?protocol=`, and one older than `MIN_CLIENT_PROTOCOL` (a missing one is 0, a bundle from before payload docs) is accepted and closed 4426 before authentication, without waking the DocDO. Raising the minimum with any client/server change older bundles cannot follow refuses them the same way. The minimum is 2, the lean stored layout (§5.1): a protocol-1 bundle is refused on every doc socket and REST request that names it; the CLI and agents name none and are not.
   - Authenticate by cookie, bearer or `?share=`, pass the origin gate (§18), then resolve the role (§8).
   - Never refuse before the upgrade: a refused handshake reaches the client as a transient 1006, and it would retry forever [L§4.6]. On a denial the Worker accepts the upgrade itself (`WebSocketPair`) and closes it, without waking the DocDO: 4401 with no credential or a cookie from another origin; 4404 for a missing, inaccessible, forged-token or revoked-token doc (one code for all four, so nothing is disclosed); 4410 for a trashed doc the caller could otherwise open.
   - Strip every client `x-moss-*` and `x-partykit-*` header by prefix, then set the trusted `x-moss-principal|role|session|share` headers.
   - Clone the request without an init before setting headers, so `Upgrade` and `Sec-WebSocket-*` survive. Then call `routePartykitRequest`. [L§4.7 upgrade trap; S-gd §1.3]
7. **`/frame/html`** serves the HTML-block frame: a fixed document whose only policy is `sandbox allow-scripts`, which writes the block HTML its embedding page posts to it (SP13).
8. **Everything else** goes to TanStack Start SSR.

**Client protocol on REST.** Before steps 3 to 5, an `/api/*` request (other than `/api/version`) whose `x-moss-client-protocol` header names a protocol older than the minimum gets `426 {error: "client-outdated"}`, and the bundle's fetch wrapper ends every open doc `outdated`. A request without the header (the CLI, an agent) is not a bundle and is not refused; the file-backed viewer and editor packages hold no socket and are unaffected.

Errors are logged through `waitUntil` and rethrown. `/api` never answers with HTML.

### 4.2 Routes

| Route | Renders |
|---|---|
| `/` | Redirects to the last-viewed doc in the active vault, or shows the empty shell |
| `/d/$docId[?share=]` | moss App with `initialNoteId=docId` [L§4.1 real routes] |
| `/f/$folderId[?share=]` | Folder or vault share landing: the App with that vault active and the folder revealed |
| `/login[?next=]` | LoginCard (sign in or sign up) |
| `/device` | Device-flow approval |
| `/invite/$token` | Redeems the invite for the signed-in account, then redirects to its target |
| `/pdf-export?pdfExportSessionId=` | moss `PdfExportApp`, client-only; calls `window.print()` once `body[data-pdf-export-status=ready]` [R4] |
| `/d` or `/f` the caller cannot open | DenialPage: one moss-DS "doesn't exist or you don't have access" surface for every cause, with Sign in and `next=` when signed out. The API 404s behind it stay byte-identical (§8). [L§4.10 D-G1; L§1.3 honest states] |

**The root route** uses `shellComponent` with an inline theme script that reads `moss_theme`, plus `<HeadContent/>` and `<Scripts/>`. It imports all global CSS: moss `styles.css` and the font CSS. [L§4.1; L§4.18]

**`beforeLoad`** reads the session through one `createServerFn`. No session redirects to `/login?next=`. A failed lookup renders `data-app-state=degraded` and retries in place, never redirecting to `/login` [R10; L§4.6]. A `?share=` URL skips the redirect. [S-gd §5.2]

### 4.3 Client boot

**Entry order** (`src/client/entry.tsx`): Prism global install, moss `prism-setup`, fonts in moss `main.tsx` order (Inter Variable, JetBrains Mono, Charter), `styles.css`, then Start hydration. `html[data-client-build]` is stamped before React mounts. [L§4.1 Prism; S-ren §5.1]

**Mounting moss.** `MossAppHost` combines `ClientOnly`, a `ChunkReloadBoundary` (one hard reload when a dynamic import fails), and `lazy(boot)`. The bridge is installed before App's module evaluates. App keeps Jotai's default store (no Provider) and `React.StrictMode`, as moss does, and honors `?mossMode=pdf-export` as `R/main.tsx` does. [S-ren §1.1]

**Content security policy:** `default-src 'self'`; `script-src 'self' 'nonce-<per request>'`; `style-src 'self' 'unsafe-inline'`; `connect-src 'self'` plus the same-origin `ws(s):` URL; `frame-src 'self' data: https:`; `img-src 'self' data: https: blob:`; `media-src 'self' blob:`; `frame-ancestors 'self'`, because a same-site page gets the session cookie in a frame (§18, T8.3a), plus exactly the origins in `MOSS_FRAME_ANCESTORS` when a deployment sets it (§18, framing by other sites). Start's SSR injects per-request inline scripts and `ScriptOnce` rewrites the theme script, so a static hash would block hydration; the Worker mints the nonce, passes it as the router's `ssr.nonce`, and sets the header. A `data:` iframe inherits this policy (SP13, settled at T0.5a in Chromium), so its inline scripts are refused; HTML blocks load `/frame/html` instead (§4.1), and T3.2 points moss's `IframeFrame` there. [S-ren §5.1, §0.13; router-core `ssr-server.js`]

**Tailwind.** The content globs cover vendored renderer and shared code, `apps/web/src/**` and `packages/ui/**`. A CI test fails when any file that writes a `className` falls outside them. [L§4.1]

### 4.4 Bundle boundary

The Worker script contains server code, the DO classes and the converter closure only. The moss shell and editor are reachable only through the client-only dynamic import, which sits behind `import.meta.env.SSR` so the Worker build never bundles it. A CI dependency rule over static imports fails if anything reachable from `server.ts` imports `*.view.tsx`, `*.css`, the `@moss/shared` barrel, `react-dom`, `jotai`, `@lexical/code` (only `@lexical/code-core` is allowed) or `api/electron`. [S-conv §2.3, §2.5]

## 5. Durable Objects

There are three classes, DocDO, PrincipalDO and SearchDO, all SQLite-backed under migration `v1 new_sqlite_classes`. HtmlDocDO is not built, because HTML is content, not an asset. [P:Notes; S-gd §6.6] Internal calls are RPC methods on fresh `getServerByName` stubs (never cached), never HTTP with trusted headers. `getServerByName` awaits `onStart`, but user RPC methods don't initialize themselves, so a stub that outlives an eviction would export an empty doc: every RPC method starts with a `ready()` guard that runs `onStart` if it has not run. [S-prior §7.6; S-gd App. A; partyserver 0.5.8 `getServerByName`]

### 5.1 DocDO, one per doc (`packages/sync/src/doc-do.ts`)

It starts from glyphdown's `do.ts` shape, not moss-collab's 3,511-line class, and is split into modules (persistence, admission and gates, projections, awareness, registers) so lanes own disjoint files. [S-prior §7]

**Basics.** `extends YServer` with `static options = {hibernate: true}`, addressed by `idFromName(docId)`. Shared types are `root` (`Y.XmlText`, @lexical/yjs V1), `title` (`Y.Text`), `frontmatter` (`Y.Map`) with `frontmatterOrder` (`Y.Array`, §10.4), and later `comments` (`Y.Map`, M4) and `suggestions` (`Y.Map`, M5). Decorator payloads are not in the note's doc: each is its own payload doc beside it (§10.10). [P:Tech; R3; L§1.2] Tables are `yupdates(seq, data)`; `ystate(idx, data)` chunked at 1.5 MB; `meta(key, value)` for the deleted flag, seeded flag, `stateBytes`, folder and owner; `revocations(kind token|session|principal, id, at)`; `payload_updates(seq, reg_id, data, part)` and `payload_meta(reg_id, bytes, unnamed_since)` (§10.10); `bases(hash, text, created_at)` with a 14-day TTL (M7); and `versions` (M6). [S-gd §2.1]

**Load and persistence.** `onLoad` applies the `ystate` chunks, then every `yupdates` row in seq order, under origin `persistence`. `doc.on('update')` INSERTs each update immediately (skipping `persistence`) and adds its bytes to `stateBytes`. Compaction runs above 500 rows or 1 MB as `encodeStateAsUpdate` inside `transactionSync`, which preserves item identity; `onSave` (debounced 2 s / 10 s) compacts and feeds search. Compaction never runs inside the `update` handler for a client frame: `encodeStateAsUpdate` includes Yjs's pending structs, so it runs after the frame's pending purge (`onMessage` step 6). [T4.0] [L§4.7; S-prior §7.1] partyserver runs `onStart` inside `blockConcurrencyWhile`, so a woken DO replays before it sees any frame. That is the restore-after-hibernation guarantee. [P:Tech; S-gd §2.2]

**Seed.** When the root is empty and `seeded` is unset, `create` and `onLoad` seed one empty paragraph under origin `server-seed`. Title and frontmatter start empty; placeholder text such as "Untitled" is never authored into the CRDT. [L§4.3; L§4.4; S-prior §7.2]

**Server writes.** One helper, `serverWrite(origin, mutate)`, serves seed, import, push, restore and accept/reject: hydrate a mirror Y.Doc bound to a headless editor (same nodes and exclusions as the client), mutate headlessly, diff from the hydration state vector, and apply the diff to the live doc under `origin`. Converter calls stay synchronous. [S-prior §7.2; S-conv B10] Markdown export is memoized per state behind a dirty flag. [S-gd §2.10.2] The mirror is released before its diff applies, and an export reads the live doc in place, never through a second copy: its binding keeps its own map from Yjs types to collab nodes, so nothing is written to the live doc, and an update emitted during an export reaches no listener or observer of the doc (so neither storage nor any socket) and fails the export, dropping the instance.

**`onConnect` order.** Parse the trusted headers. Then close 4401 for no principal, 4402 for an ended session, 4403 for a revoked token or principal, 4410 for a deleted doc, and 4429 for a 51st connection. Then set the hibernation-safe attachment `{principalId, kind, name, role, sessionId, shareToken, epoch}` with a functional `setState` (an object-form call would wipe y-partyserver's `__ypsAwarenessIds` and leave ghost presence; names are length-capped), register the socket with the PrincipalDO through `waitUntil` (never awaiting D1 in the upgrade; a reply of `ended` closes 4402, §5.2), validate the socket against D1 (§8 pull validation; it closes there if a revocation committed during admission), and call `super.onConnect`. [S-prior §7.3; y-partyserver 2.2.0]

**The write classifier.** A sync frame (step 2 or update) is a *write* only if applying it would change the doc: it carries a struct the server's state vector lacks, or deletes an item the server has not deleted. Every connect and every wake sends a step 1, and the provider always answers with a step 2, so most viewer frames are inert; inert frames are applied silently whatever the role. The same classifier feeds the rate count. It never authorizes a suggester: a suggester's changes travel as suggestion records (§13), and its doc-changing frames are refused by role whatever they contain. [y-partyserver `onConnect`, `onStart`]

**`onMessage` order.**
0. The frame waits for a validation of every socket that starts after it arrived (§8 pull validation).
1. Revoked session closes 4402; revoked token or principal closes 4403. String frames go to custom handlers. Awareness frames are validated (§10.7). Sync step 1 goes to super.
2. A write from a role below editor gets a unicast `__YPS:{t:'write-refused', reason:'role'}` and close 4403, before Yjs applies it. A suggester never writes the body; its changes are suggestion records (§13). The gate reads the connection's role, never the frame. A refusal is never silent. [P:Tech; docs/design/suggestions.md I1]
   - **2b.** On every sync step 2 or update frame, inert or not, whatever the role: a frame with an R struct, an origin, right origin or parent id on R, a string parent outside `root, title, frontmatter, frontmatterOrder, registers`, or a delete covering a live R item gets `write-refused('protected-type')` and 4409 (comments.md §3; T4.1).
3. Above 300 writes per 5 s on one connection, the frame is not applied and the DO closes 4420, a transient code; the client keeps its Y.Doc and reconnects with backoff, so its step 2 re-delivers everything and nothing is discarded.
4. A write that would take the note past one of its limits (text, structure or bytes; Limits, below) is refused with `doc-cap` naming the limit. An editor's frame naming a leased suggestion client id is refused `protected-type` (M5). These refusals close 4409, and the client discards its optimistic state. [S-prior §7.5]
5. Super applies the frame with `origin = connection`.
6. If the frame left anything in Yjs's pending queues (`pendingStructs`, `pendingDs`), both are nulled, the frame is refused with `write-refused('unresolved')` and 4409, so nothing integrates after the frame that carried it. Then the anchor changes collected pre-GC are written through `writeComments` (T4.1), then any due compaction runs. [T4.0]

**Acks.** After persisting, the DocDO unicasts `{t:'ack', sv, ds}` to the originating connection, coalesced over 250 ms. The additive optional `ds` field encodes the deletes carried by the acknowledged frames as a Yjs snapshot with an empty state vector; legacy vector-only acks can settle inserts but never pending deletes. Coalescing and rate counts are keyed by socket identity, not the client-provided connection id. Delete-only edits do not advance a state vector, so deletion coverage is required to avoid reporting an unsent deletion as durable. This drives `data-sync-unacked`. An editor's sync frame the doc already holds is acked too: a socket that drops inside the window loses its ack, and the reconnect's step 2 then changes nothing, so without that ack the edits would read as unsynced forever (T0.P). [L§4.6 durability honesty]

**Projections.** The DO writes D1 directly; glyphdown's DO does not, but R3 forces it. [S-gd §2.10.9; S-prior §6.2] A `title` observer, throttled to 750 ms with a trailing flush and serialized on one chain, writes `docs.title = trim(text)` and `docs.filename = availableFilename(slug(title))`, unique among live docs in the folder (collisions get `-N`, never a 409). An empty title never projects: the column keeps its last value, so clearing and retyping a title cannot churn the filename. [L§4.4] Principal edits touch `docs.updated_at` at most every second, with a trailing touch that stamps the last edit; a trailing touch still due lands at once when a client that edited says it left the note (closed or switched it, or hid the app) or its socket closes. A touch's meta event carries `touch: true`, so readers refresh the listing but not the bell or backlinks. Each change feeds SearchDO and publishes a meta event (§11). Origins `persistence` and `server-seed` never project.

**RPC surface.** `create({folderId, ownerId, title?, markdown?})`; `exportMarkdown()`; `importMarkdown()`; `renameTitle(principal, text)` (a REST rename becomes a CRDT write; failure is a 503); `trash(hold)` (persist a hold before the row is stamped, broadcast `{t:'doc-deleted'}`, close everyone 4410, admit nobody while any hold stands); `settle(hold?)` (read D1, the one source of truth, release the hold, then stay closed or reopen as the row says; an alarm settles a hold left after 60 s, and an admission to a closed doc without a hold settles first, closing 1013 when D1 cannot answer). Restore stamps the row live before it settles the doc; `recheck({principalIds?, tokens?, sessions?})` (re-resolve roles, persist revocations, close 4403 or 4402); `push` (M7); comments, suggestions and versions (M4–M6); and `probeInstance()`, which returns the constructor-set `instanceId` and `constructedAt`. The probe is called through a raw `ns.get(idFromName(id))` stub and skips `ready()`, so it never runs `onStart`. [S-test §3.7]

**In-memory state** (rate counters, timers, the export cache, ack coalescing, the comment anchor indexes rebuilt from the `a:` records) is either rebuilt from storage or safe to reset (`stateBytes` lives in `meta`), because on Cloudflare a doc whose clients are idle hibernates after about 10 s and every wake starts empty. [SP14]

**Limits.**
- **Size: three limits, one place** (`packages/protocol/src/limits.ts`), checked alike at every entry point: the note's and its payloads' socket frames, create and import, push, restore, duplicate, a REST rename, and the client's paste preflight. [P:Tech; T3.B31c]
  - *Text* (`TEXT_CHAR_CAP`, 1,020,000; Google Docs' document limit, owner ruling 2026-10-28): the characters of text the note holds, as JavaScript string length, over every text run of the body and the text of every payload it names. Not markdown bytes, not markup, not the title. The DocDO keeps the count exact (`TextCount`, `note-size.ts`): counted at load and at each compaction, adjusted by each transaction's new structs and deletions. This is the limit a person normally meets.
  - *Structure* (`STRUCT_CAP`, 165,000): the Yjs structs the note's doc and its named payload docs hold, deleted and collected ones too, so edit history counts. Calibrated with the `memory` CI job so that a note at the cap in any shape (one-line paragraphs, list items, a table grown by edits, mixed markdown) creates, wakes, saves and exports under a 96 MB heap and rests under 64 MB, with 10% to spare: about 33,000 one-line paragraphs, 27,500 list items or 10,300 two-column table rows (DEVIATIONS 33).
  - *Bytes* (`STATE_CAP_BYTES`): the encoded state of the note plus every stored payload, the storage bound, derived from the other two (3 bytes per character and 64 per struct, a quarter to spare) so a note within them never meets it first. `stateBytes` is exact at load and at each compaction and adds each update's bytes between them; the check is simulated only near the cap.
  - A write is admitted only if all three hold after it. A frame's growth is read from the update before it applies (`growthOf`: its new structs and the splits they cause, its text less the text it deletes once however its delete set lists it, the payloads it comes to name, by a new `__regId` or a `__type` changed to a payload's, less those it leaves no element naming), and a server write's from its mirror diff, so nothing is copied. A write that grows none of them is always admitted. A write that adds no text or block may pass the structure guard by `STRUCT_HEADROOM` (5%, 8,250 structs): one of only deletions (to the body or to a payload's text; each deletion inside a run splits it, and deleted pieces never merge with live ones) and one of only formats and properties, such as a format removal. Past that headroom a write of only deletions still lands when it adds no struct (`growthOf` counts its splits less the merges it certainly causes, a deleted block's collected insides and deleted text beside deleted text, so deleting whole blocks or a run from its end lands, and so does an editor's deletion of whole lines, which also writes the last line's text again), and is otherwise refused whole with the structure notice (coordinator ruling 2). The `memory` job holds a note at `STRUCT_CAP` + `STRUCT_HEADROOM` in each shape to 96 MB a phase and 64 MB at rest, the margin the headroom spends. So a note at a limit, or one stored over it (from before the limits), opens, exports and shrinks; a write that grows it is refused. An import whose nodes alone would pass the structure guard is refused before the binding writes them.
  - Refusals name the limit: a frame's `write-refused` carries `limit: 'text' | 'structure'` (absent for bytes, so an earlier client reads the bytes notice), REST answers 413 `{error: 'doc-cap', limit, message}`, and the refusal band says "This note has reached its size limit (1.02 million characters)." or "This note is too big to add to: it has too many separate lines, cells or past edits. Continue in a new note."
  - Comment writes (create, reply, edit, reaction, resolve, delete, sidecar import) go through the same check: they add no body text, and their records count toward the structure guard (a root two structs, a reply, an edit or a reaction one; a resolve or a removed reaction has the headroom; a delete is always admitted) and their bytes toward the comments' share of `STATE_CAP_BYTES` (`COMMENT_STATE_SHARE`). A sidecar import keeps the records that fit, leaving room for the title. A refused comment write is a 413 `{error: 'doc-cap', limit, message}`.
- 50 connections; awareness payloads of 8 KB at most. [P:Tech]

### 5.2 PrincipalDO, one per principal, user or agent (`packages/sync/src/principal-do.ts`)

This is a new DO and a deliberate divergence from glyphdown, forced by three requirements: the sidebar must update live without polling [L§4.4 "prefer a workspace push channel"; L§4.1 remount family]; sign-out must reach live sockets [P:People; L§4.9]; and the push limit is per identity, where glyphdown counts per doc. [P:Tech; S-gd §2.6]

**Workspace channel.** It holds the hibernatable sockets of that user's tabs (`/api/workspace/ws`). JSON events are `meta {docIds, folderIds}`, `notifications`, `vaults` and `session-ended {sessionId}`. The client sends a ping every 25 s while visible. The `publish(event)` RPC is called by the Worker and by DocDOs.

**Sign-out registry.** The table `doc_sockets(session_id, doc_id)` is maintained by DocDOs. `endSession(sessionId)` records the session as ended for the session's maximum lifetime, so a socket whose registration arrives after the sign-out gets `ended` and is closed 4402 (the B0 race); it then closes that session's workspace sockets and runs an awaited `DocDO.recheck({sessions})` on every listed doc. Rows are pruned a session's maximum lifetime after registration, and a DocDO closes every doc socket 1013 a day before that age (an alarm), so a pruned row never names an open socket; the reconnect registers again. The registry and `endSession` are hints for instant feedback: correctness rests on §8's pull validation, which reads the session row itself. This replaces a D1 `live_collab_sockets` table. [S-prior §13; L§4.9]

**Push limit.** A sliding window of 60 pushes per minute per identity. Denied attempts count. The DO is single-threaded, so the count is exact.

**Creation budget.** Every route that mints a note (`POST /api/docs`, with or without imported markdown, and `POST /api/docs/:id/duplicate`) takes a token from the acting user's PrincipalDO before any D1 row, DocDO or media work: a sliding window of 60 per minute (`DOC_CREATE_RATE`), persisted like the push window, and 429 with `retry-after` past it. An agent key counts against its owner, so a person's keys share one budget. A second window allows 2,000 a day (`DOC_CREATE_DAILY`) and counts only grants, so a refused retry never extends it. `POST /api/docs` is charged before its body is read, and a body declaring more than `CREATE_BODY_MAX_BYTES` is refused 413 before either. The row's insert also requires the acting user (with their agents) to have created fewer than 10,000 live notes (`LIVE_NOTE_CAP`), in the same statement, else 409 `note-cap`. A restore from Trash is admitted the same way, in its own write, against the cap of the note's creator (an agent's owner), whoever restores it. Every such bound is charged to the person acting, never to a vault or target someone else can fill. [T3.S3; T3.S3b]

**Why per principal and not per vault.** Shared docs live in other owners' vaults, and a vault channel would leak sibling doc ids to people with partial access. [L§1.6 non-disclosure]

### 5.3 SearchDO('global')

Glyphdown's SearchDO, with FTS5 (rows keyed by the entry's rowid) finding the allowed docs a query matches, a LIKE fallback, and a `links` table. [S-gd §6.4] Both engines rank by `scoreEntry` over the doc alone, never bm25, whose corpus statistics span every tenant (T3.B9). Bodies are always the converter's markdown export, never `toString()`. [L§4.14] Titles come from `Y.Text`. Wiki targets are indexed under both the normalized title and the filename stem. [R3] The DO re-feeds once on wake and on byte-identical pushes. SearchDO is unreachable from `/parties`.

## 6. D1 schema

The schema is drizzle (`apps/web/src/db/schema.ts`). Migrations are generated by drizzle-kit as one squashed `0000_init` and applied with `wrangler d1 migrations apply`. Tests apply the real SQL and assert that every `references(onDelete)` appears in the DDL. [S-gd §4; L§4.8] Timestamps are epoch ms; the bridge converts to seconds. [L§4.8] Multi-statement writes use `db.batch`, because D1 has no interactive transactions. Cleanup uses `PRAGMA defer_foreign_keys=ON`. [S-gd §4.2; L§4.8]

| Table | Columns and constraints |
|---|---|
| better-auth | `user`, `session`, `account`, `verification`, `device_code`, `rateLimit` |
| `agents` | `id, owner_user_id, name, key_hash UNIQUE` (sha256 of `mm_sk_…`), `created_at, revoked_at` |
| `folders` | `id, owner_user_id, created_by, name, kind folder\|vault, parent_id` (NULL ⟺ vault), `deleted_at, trash_batch_id, created_at`. Unique per owner on `(lower(name))` for live vaults. Unique per parent on `(parent_id, lower(name))` for live folders, because moss identifies folders by path. |
| `docs` | `id, owner_user_id` (the vault owner), `created_by, folder_id NOT NULL, title` (DO projection), `filename` (DO projection, unique per folder among live docs), `created_at, updated_at` (DO-touched), `deleted_at, trash_batch_id`. Index `(owner_user_id, deleted_at)`. |
| `doc_members`, `folder_members` | PK `(target, principal_id)`, `principal_type user\|agent`, `role` viewer..owner, `added_by, created_at`. The vault owner is never stored; an `owner` grant makes a co-owner (P:People's share roles, T2.4). Vault grants are `folder_members` rows on the vault. |
| `share_links` | `token` PK (24 random bytes, hex), `target_type doc\|folder, target_id, role, created_by, created_at, revoked_at` |
| `invites` | `token` PK, `email, target_type, target_id, role, invited_by, created_at, accepted_at, accepted_by, revoked_at`. Every share by email writes one, bound to the email and a random token, never to an account: a personal link the owner sends (PRODUCT ruling 19). It grants nothing until an account with that email redeems the link while signed in, which binds it to that account (`accepted_by`) and writes the grant. Whether an email has an account is never observable to anyone but that account's holder: the inviter's path never looks an account up by the email, so its answer, the member list and their timing are the same whether or not one exists (T2.8, §8). `revoked_at` also records a death (§8), so a dead invite stays dead. Unique per `(target_type, target_id, email)` while open |
| `notifications` | `id, user_id, type` (mention, comment-reply, share-invite, suggestion, invite-accepted), `payload_json, created_at, read_at`. Index `(user_id, read_at)`. |
| `assets`, `content_objects`, `asset_versions` | `assets`: `folder_id, filename, kind image\|video, current_version_id`, unique `(folder_id, filename)`. `content_objects`: sha256 hash, size, refcount. Versions cascade on asset delete. |
| `doc_media` | PK `(doc_id, filename)`, `version_id` (set null on delete), `content_hash` → `content_objects`, `content_type, size, created_by, created_at`. A doc's media record (§16); cascades with the doc. |
| `user_prefs` | `user_id` PK, `default_vault_id, note_intelligence` |
| `user_doc_prefs` | PK `(user_id, doc_id)`, `pinned_at`. Pins are per user, so one collaborator's pin never pins for everyone. |
| `feedback` | `id, user_id, body, page, created_at`. This keeps moss's Feedback dialog from being a dead affordance. |
| `signup_limits` | `key` PK (`address:<ipv4>` or `address:<ipv6 /64>`), `window_start` (indexed), `count`: one fixed sign-up window per client address (§7); each sign-up prunes at most 100 windows closed for a day. |

Folder delete stamps `deleted_at` and one `trash_batch_id` across the whole subtree, and restore works by batch. [P:Notes]

## 7. Auth

[S-gd §3; S-prior §11; L§4.9; P:People]

**Setup.** `createAuth(env)` is built per request with the drizzle adapter and `cookieCache` off. `emailAndPassword` is enabled (minimum 12 characters, 8 on loopback; `requireEmailVerification: false`). A social provider is registered only when both its id and secret exist, and the login card renders buttons from the same helper; none are configured. [P:People] Plugins are `deviceAuthorization` (client `moss-multi-cli`, 15 min expiry, 5 s interval), `bearer()`, and `tanstackStartCookies()` last. `user.create.after` runs `ensureDefaultVault("Home")`.

**Rate limits are explicit.** By default better-auth 1.6.23 limits only when `NODE_ENV=production`, which workerd may not set, and counts in per-isolate memory. So: `rateLimit: {enabled: true, storage: 'database', customRules}` for sign-in, sign-up (10 a minute per address each) and device codes, and `advanced.ipAddress.ipAddressHeaders: ['cf-connecting-ip']`. Before better-auth runs, the Worker also counts each sign-up in D1 (`signup_limits`): 30 a day per client address (an IPv6 /64 counts as one), 429 past it and 503 when the count cannot be written. There is no shared bucket: no per-domain count, and a sign-up without `cf-connecting-ip` is refused 403. Only the loopback test-hook stack raises the limits; a staging smoke expects a 429. [better-auth `create-context.mjs`, `rate-limiter`]

**Fail closed.** The Worker refuses to serve if `BETTER_AUTH_SECRET` is missing, is the placeholder, or is under 32 characters. It also refuses if `MOSS_TEST_HOOKS=1` while `BETTER_AUTH_URL` is not loopback. [L§4.9 SEC-4]

**Framed sessions.** With `MOSS_FRAME_ANCESTORS` set, a request whose session lives in a frame on another site builds better-auth with `cookiePrefix: 'moss-frame'` and `SameSite=None; Secure; Partitioned` (`auth/frame.ts`), so better-auth signs in, refreshes and signs out that cookie itself. A request is framed when its email sign-in or sign-up carries the `moss-frame: 1` header the framed page adds, or when it carries a frame session cookie and no app session cookie; the header decides nothing else. The app's own cookie is unchanged, and wins when both arrive, sign-out included. The frame cookie counts only on the app's own requests (`Sec-Fetch-Site: same-origin`, or the app's Origin) and on page loads outside `/api`; any other request that carries it has no session. A sign-out by the app's cookie also deletes any frame cookie in that context and ends that cookie's session, sockets first; otherwise the two are separate sessions, and signing out of one leaves the other. Rules and threats: §18. [A§18]

**Principal resolution order:**
1. `Bearer mm_sk_…`: a sha256 lookup that ignores revoked keys. The result is an agent acting with its owner's access.
2. Any other bearer value, or a cookie: a session user. A request with a bearer is judged by it alone and never falls back to its cookie.
3. A share token alone (`?share=` or `x-moss-share`): an anonymous principal, capped at viewer. [S-gd §3.1]

**Sign-out.** The client posts JSON `{}`. The wrapper resolves the session first, lets better-auth delete it, then awaits `PrincipalDO.endSession` before responding. The client stops subscriptions synchronously on the gesture, through the single auth-state writer. [L§4.9; L§4.6 background work]

**No playground and no DEV_AUTH.** [R7] Test principals are minted by API sign-up with a same-origin `Origin` header, and only at `@example.invalid` addresses. The owner's account is unreachable by construction. [R8; L§4.20]

**Device page.** It uses moss button tokens. Tests cover claim-on-GET, approval by a different principal, deny-then-approve replay, and several sessions from one code. [L§4.9]

## 8. Access control and revocation

- **One roles module.** `packages/protocol/src/roles.ts` is copied from moss-collab: ROLES are viewer < commenter < suggester < editor < owner; `CAPABILITY_FLOORS` cover `{view, comment, suggest, edit, manage}`; `can()` checks them. Client affordances and server enforcement both import it, and an unknown role gets no actions. [L§4.10; L§1.3; S-prior §10]
- **One resolver** (`api/access.ts`).
  - `resolveDocAccess(principal, docId, token?)` takes the maximum of owner, the doc grant, folder-chain grants including the vault (depth ≤ 11), and the link role. The link role is a ceiling: anonymous visitors are capped at viewer, and signing in lifts them to the link role.
  - `accessibleDocs(principal)` feeds lists, search and backlinks.
  - `principalsWithAccess(docId)` is the inverse used for fan-out. [S-gd §5.1; L§4.10]
  - **Agents** act with their owner's access, and a direct grant to the agent adds to it by MAX, as in glyphdown's `computeDocRole`. Another person's agent can therefore hold a role on a doc its owner cannot open. An agent acts at most as an editor, and a link never lifts anyone to owner: owner access (manage) needs a signed-in person, the vault owner or a co-owner by grant (T2.4s). [P:People; S-gd §5.3]
- **Capabilities.**
  - Commenter and above: comment, reply, react, resolve.
  - Suggester and above: suggest.
  - Editor and above: edit content and title, rename, duplicate, create in shared vaults (the row owner stays the vault owner and `created_by` records the creator), upload, take named versions, restore, accept and reject.
  - Owner only: trash and restore, moving notes and folders (a move changes who can open them), share, members, links, invites, vault actions.
  - **The manage rule** (T2.2s, T2.3s). Moving a note or folder, trashing it, restoring it, reading a trashed note and listing it in Trash all need `manage` resolved with no share link: the vault owner, or a signed-in co-owner by an `owner` grant on the item or a folder above it; never an editor grant, a link or an agent key. A note's trash and restore re-check `manage` in their own write, so a revocation that commits first wins. A restored note returns to its own folder, under that folder's sharing now; when the folder is in Trash it goes to the vault's root, which only narrows who can read it and is a move, so it also needs edit there. The restore write also re-checks that its destination is still live and, for a relocation, still editable, choosing the home again if a folder went to Trash meanwhile; a note never comes back live under a trashed folder.
  - The share UI offers viewer, commenter, editor and owner; suggester appears in M5. Its add field takes an email or an agent id (copied from the agent's row in its owner's Settings → Agents); agent rows are tagged "agent", as in glyphdown's ShareDialog. [P:People; S-gd §5.8; L§1.3]
- **Non-disclosure.** A missing, inaccessible, trashed, revoked-token or forged-token doc returns one byte-identical 404. The only exception is a 401 for a credential-less CLI, so it can prompt. Member emails are shown to the owner only. The owner's trash view and every owner GET of a trashed doc share one read path; mutations stay strict. [L§1.6; S-gd §5.1, §5.3; L§4.10 I-14]
- **Invites: whether an email has an account is never observable to anyone but that account's holder** (PRODUCT ruling 19; T2.8). Owning an address alone grants nothing.
  - A share by email creates an invite bound to the email and a random token, never to an account. Every share answer, member-list row, invite state, re-share and timing derives from the invites alone; no flow on the inviter's path reads an account by the email, nor an earlier redemption of it.
  - Access comes only from redeeming the link while signed in (or after signing up through `/invite/$token`) as an account whose email matches the invite's; the invite then binds to that account. Any other account gets only "this invite is for another email" (403), which names no email. A squatter who registered the invitee's address gets nothing without the link, and nothing tells an account about an invite before it holds the link, so the bell carries only the inviter's "accepted" notice.
  - A forged, spent, withdrawn or dead link gets one answer. An invite dies when its inviter loses `manage` or its item goes to Trash, re-checked in the redeeming write. A share's insert and raise re-check in their own write that the caller still manages the live item, so a move, trash or revocation that commits while a share is in flight wins and no dead invite is written back. The death is permanent: every write that trashes, moves or (from T2.5) takes away a grant ends its batch with `reapDeadInvites` over what it touched (the subtree or note, or the inviter whose grant changed), which stamps `revoked_at` on each open invite there that is dead at that moment, so a restore or a regained grant never revives one. A dead invite is neither listed nor redeemable, and a manager's re-share writes a fresh one at the new role.
  - The Share dialog tells the owner that a link works only for someone signed in with the email it names.
  - Better-auth's sign-up refusing a taken email is outside this rule: open sign-up with no email delivery (P:People) cannot hide it.
- **Notifications** are re-checked against the live grant when read, and unreachable targets are omitted. [L§1.6 D-G6]
- **One kick path** (`api/fanout.ts`).
  - Covered events: member removal, role change (including upserts and invites), link revocation (every connection that presented the token, signed in or not), agent-key revocation, sign-out, and doc or folder moves and deletes.
  - **Recipients.** A doc grant or doc link reaches that doc's DO; a folder or vault grant or link reaches every live doc in the subtree (one folder-tree query); a session reaches the docs in the PrincipalDO's `doc_sockets`; an agent key reaches the agent's PrincipalDO registry. No registry of anonymous holders is needed, because each recipient closes every connection whose attachment carries the revoked token.
  - The revocation is persisted in each recipient DocDO through an awaited `recheck` (which wakes a hibernated DO) before the REST call returns. If a DO fails to acknowledge, the call fails with 503 so the owner can retry.
  - Durable revocations replace moss-collab's frame-hold queue, because a woken DO already knows. [S-prior §7.4; L§4.7; L§4.10]
  - A promotion kicks nobody (T9.12): the person and their live agents get the same workspace event a lowering sends, and each open note it names (every one, for a folder or vault, and on every channel reconnect) asks REST for its role again. A note that gained suggest or edit binds a fresh session at its new role once every edit is acked, taking the new role's default mode unless the person chose Review, and says so once in moss's feedback pill. A lost notification changes nothing on the server; the next reconnect or reload applies it.
- **Pull validation; kicks are hints** (ruling, 2026-10-05, after T2.5's three check rounds found 15 races in which a push kick was missed: a move landing between a revocation's commit and its recipient query, a failed registration, registry rows pruned by age, an auth endpoint that skipped `endSession`, a decision taken from a stale grant read). A push model cannot be made race-free, so correctness rests on pulling:
  - **Access epoch.** D1 keeps one epoch per vault owner (`access_epochs`), covering all of that owner's vaults. Triggers bump it in the same statement as every write that can lower access there: a grant's role, holder or target changed or the grant removed, a link changed or revoked, a doc or folder moved, trashed or deleted. Per owner rather than per vault, because a doc's owner is a column on its row (a vault would take a folder-chain walk on every frame), and moves never cross owners; a change in one vault costs the owner's other open docs one re-resolution, never a missed one. Triggers cover every path, including ones added later.
  - **Credentials are read directly.** Sessions and agent keys are not epoch-tracked: each validation reads whether the sockets' sessions are unexpired rows and their agents' keys unrevoked, so a session ended by any path (sign-out, better-auth's revoke-session endpoints, a password change, expiry) is seen without a hook.
  - **Admission.** The Worker reads the epoch before it resolves the role and forwards it (`x-moss-epoch`). The DocDO registers the socket, then validates it before sending anything: a revocation that committed during admission is seen there, and one after it is seen by the next validation. Until a validation passes, the socket is pending: the DocDO's `getConnections` (which y-partyserver's update and awareness broadcasts use) leaves it out, and its frames wait for its own validation, so a frame another socket sends mid-admission never reaches it.
  - **Before every frame.** A frame waits for a validation that starts after it arrived (frames arriving meanwhile share the next one): one D1 read of the epoch and the credentials. Every socket admitted under an older epoch is re-resolved through the one resolver; a lowered or lost role closes 4403, a trashed doc 4410, an ended session 4402. A socket that keeps its role takes the new epoch, and its presence is recomputed as a fresh admission would set it (a socket only a link still lifts stops seeing who is here). Validation covers every socket, not only the sender, so nobody hears a frame applied after their access ended. When D1 cannot answer, or has not answered within `ACCESS_DEADLINE_MS` (5 s), nothing applies and the senders close 1013. A server write that reaches every socket (a REST rename) validates first.
  - **Waiting frames are bounded.** A frame is counted before it waits: past 256 frames or 2 MiB waiting from one socket, or 8 MiB from all of them, the arriving socket closes 1013 and its waiting frames are dropped; the client reconnects and resends. So a slow D1 read never lets a reader queue unbounded memory, and honest writers wait at most one deadline.
  - **Tick.** At most `ACCESS_TICK_MS` (5 s) after a frame, an alarm validates again, so a socket that sends nothing closes once its access is gone. An idle DO stops ticking and hibernates; it sends nothing while idle, and its next frame validates first.
  - **Workspace channel.** The PrincipalDO reads its sockets' credentials at admission (after registering), before every event it sends, on every ping and on its own tick, closing an ended session 4402 and a revoked key 4401; a read past the deadline closes 1013.
  - **Kicks are hints.** The fan-out above still runs for instant feedback, and a failed one still answers 503, but a missed kick is caught by the next frame or tick.
  - **A manager's own writes** re-check manage in the write itself (members, links, moves, trash), so someone being demoted or removed cannot create a link, move an item or change a grant that restores their access. A trash that does not commit settles the docs it held open again and tells everyone who can open them, so a pane the hold left terminal reopens.
- **Client handling of 4403.** The client asks the server over REST. A lower role rebinds read-only with a visible message, and the fresh doc's step 2 is inert, so the rebind never loops. No role is terminal `revoked`. [L§4.6]

## 9. The web electronAPI adapter (`apps/web/src/host/bridge/`)

**Shape.** Modeled on moss's own story bridge and installed as a complete object before App mounts. Every namespace and subscription exists (subscriptions return no-op unsubscribers), because `CanvasAreaContent` calls `agent.onStream` unconditionally. [S-ren §2, §0.9; S-prior §14] Timestamps are converted to seconds; folder ids map to `Notes/<a>/<b>` paths (the active vault is the root `Notes`) through a refreshed id↔path map. [S-ren §1.4]

**The inventory.** `bridge/inventory.ts` lists every method with its treatment: `real`, `stub`, `hidden` or `staged:<M>`. A staged method's backend lands in milestone M (folders and trash in M2; search, media upload and unfurl in M3), so until then it is minimally real or its entry points are hidden through the registry; no live control ever 404s. A unit test fails if `ElectronAPI` gains a method the inventory lacks, if a stub is unlisted, or if an entry is still staged after its milestone closed. [L§4.1 host UI found late; L§1.11]

| Namespace | Web treatment |
|---|---|
| `notes` | **Lists.** `getAll` and `getMetadataByIds` read the vault listing (§11), with the live `Y.Text` title overlaid for any bound doc. `getById` returns metadata plus local per-viewer extras, and `content:''` for any doc that will bind.<br>**Content.** `getContent` is the DO export behind a concurrency limit of 3, and it never repaints a bound editor. `create` POSTs a doc, and the DO seeds it. `getHeadings` and `getFrontmatterSuggestions` are REST.<br>**`update` routes by field.** `title`: a `Y.Text` write when bound, otherwise a REST rename request. `content`: always refused loudly. At the pin only duplicate (server-side here) and dev automation fixtures write content through the bridge, so the bridge has no path to the merge endpoint and cannot wipe a doc [L§4.6 D-F3]. `pinned`: `user_doc_prefs`. `layoutMetadata` and `collapsedHeadings`: localStorage. `stickyTabs` and frontmatter-meta fields: no-op.<br>**Lifecycle and links.** `delete`/`restore`: REST, returning only after the server acknowledges. `search`: SearchDO. `getFilesystemPath`: the doc URL. `copyLinkToClipboard`: text/plain plus moss's HTML payload.<br>**Events.** `setOpenFileWatchTargets` is a channel hint. `onDiskChange` comes from the workspace channel and is metadata-only. `onInternalFileOpen` comes from `popstate` and in-app navigation. `onMetadataReindexed` fires after a reconnect or vault switch. `onExternalFileOpen` and `onRequestFlush` never fire; `flushComplete` is a no-op.<br>**Export.** The PDF session methods use sessionStorage plus `window.open('/pdf-export…')`. `exportMarkdown` downloads the DO export. `showInFinder` is **hidden**. |
| `folders` | REST with the id↔path map: list, create, rename, `moveNotes`, `moveFolder`. `delete` moves the subtree to trash. `showInFinder` is **hidden**. |
| `agent` | `execute` rejects with "unavailable on web". `cancel` and `cancelByTabId` are no-ops. `onStream` is a no-op subscription that **must exist**. |
| `chat`, `checkpoints` | `[]`. These are not version history. |
| `files` | `search` and `listDirectory` return `[]`. `open` (the "Open…" item) is **hidden**. |
| `filesystem` | Stubs. `readFile` rejects; its surface is unreachable. |
| `grantedDirs` | `[]`. Connected Folders is **hidden**. |
| `externalNotes` | `false`, `[]` or `null`. The External section renders nothing. |
| `shell` | `revealPath` is **hidden**. |
| `appConfig` | Workspace Location, `setWorkspacePath` and `pickWorkspaceFolder` are **hidden**; the vault switcher replaces them. `restartApp` is a stub. |
| `images` | `save`: folder-scoped upload, editor and above. `pick`: `<input type=file>`, then upload. `persistUrl`: SSRF-safe fetch-and-store. `copyFromNoteAsset`: server copy. `copyFromPath` rejects. |
| `htmlPreview` | `ensure` returns `null`. The patched preview decision renders the live sandboxed iframe. |
| `webEmbedPreview` | `ensure` calls `POST /api/unfurl`. `subscribe` is a no-op. |
| `videoThumbnail` | Stub. `<video>` streams from R2 with Range requests. |
| `remoteWebSurface` | Left undefined. `RemoteWebSurface.tsx` is substituted with a sandboxed iframe [R4] |
| `system` | `createWindow` opens a browser tab (`/d/<id>`) [R4]. `getWindowContext` comes from the route. `setFocusedNoteId` writes the address: `history.pushState` when a pane goes to another note, `history.replaceState` for the first note, a redirect and focus moving between split panes (T9.19). `waitForReady` resolves once the session and vault resolve. `showEmojiPanel` is **hidden** (`/emoji`). `getMediaServerInfo` returns `null`. Drags, global shortcuts and the native menu are no-ops, except that `setImageAltTextMenuEnabled` drives an "Edit Alt Text…" item in a moss-DS image context menu, which fires `onNativeMenuCommand('edit-image-alt-text')` into moss's existing editor (T3.1). |
| `update` | `onReady` never fires, so UpdateWidget never shows. |
| `analytics` | `capture` is a no-op, except that `feedback_submitted` writes a D1 `feedback` row. |
| `settings` | Theme uses localStorage `moss_theme`. Note intelligence uses `user_prefs`. The default-`.md`-editor setting is **hidden** (it returns `true` and the prompt counts as dismissed). |

**Hide registry** (`host/affordances.ts`). Each entry is `{id, site, reason, cite}`. Render sites read `hidden(id)`, and a drift test checks the list. [L§4.1; S-prior §14.2]
- **PRODUCT's named set** [P:Agents]: `share-with-agent`, `ai-run-action` (toolbar action and ⌘K prompt), `reveal-in-finder` (note, folder, trash), `open-directory`, `settings-workspace-location`, `settings-default-md-editor`, `settings-connected-folders`, `create-note-shortcut-label` (⌘N).
- **The same "cannot work on the web" rule:** `title-shortcut-label` (browsers reserve ⌘T) [S-ren §0.10], `emoji-panel` (no OS emoji API), and the in-app browser's `browser-back-forward` and `browser-find` (a cross-origin iframe exposes neither).
- **Unlisted** because they never render at the pin: quick capture, auto-update, open in default app, in-embed ⌘K capture. A test asserts that.
- **Kept with web behavior:** Open in New Window (a browser tab), Save as PDF (browser print), Save as Markdown (a download). [R4]

**Navigation** (`host/navigation.ts`) owns every programmatic navigation: route changes, sign-out, chunk reloads, invite and inbox links. Before navigating, it synchronously commits a refused or read-only input state. Mark-read requests use `keepalive`. [L§4.6 navigation mid-typing] Moss keeps its own back and forward history, and each note a pane goes to (moss's arrows included) is also a browser history entry, so the browser's Back and Forward move between notes. They reopen the note through moss's `navigateToNote` and add no entry; both writes and the popstate bypass the router, so nothing remounts (T9.19).

**New note** [R2]. "+ Note" calls `notes.create`, which POSTs `/api/docs`: the D1 row is written and `DocDO.create` seeds the doc. Moss awaits that round trip with focus still on the button (`createAndActivateNote`, `App.tsx:2842`), and binds took up to 2.7 s on a warm stack, so the seam first blurs the trigger synchronously and arms a document-level guard that consumes printable keys, Space, Enter and Backspace and announces "Opening note…" in the refusal band until a live field takes focus (until T1.4 that is the body; the notice is `[data-input-refusal]`, centered over the top bar until T1.3 builds the band). No keystroke vanishes, and Space or Enter cannot create a second note. App then activates the note with `focusTarget:'title'` (the pin focuses the body). The pane binds, the title opens at first sync, and the pending focus lands. This is deviation 1 in §23. [S-ren §0.1; L§4.4]

## 10. Collaboration binding

### 10.1 Doc session

**Provider.** Per pane per doc, `useDocBinding(docId)` creates a **fresh** Y.Doc on every mount, because neither official plugin variant reconciles a populated doc [S-ren §3.6], plus one hardened `YProvider(origin, docId, doc, {party:'doc-d-o', connect:false, disableBc:true, resyncInterval:4000, params:() => share ? {share} : {}})`. [S-prior §4.1–4.2; S-gd §12.7] Hardening broadcasts awareness on `update` with an origin filter (so tabs don't echo), makes `disconnect()` close with 1000, and registers the socket in a per-tab registry so sign-out severs it in-window.

**One socket per open doc.** Moss's `openSplitTabAtom` and `splitNavigateToNoteAtom` refuse to show the active note in the split pane, but `splitGoBackAtom`, `splitGoForwardAtom` and left-pane navigation do not (`atoms.ts:716–835`). A seam makes moss's rule total: those paths skip or close the split instead. The doc-session registry also refuses a second session for a doc already open in the tab. Sharing one Y.Doc between panes is not an option, because a second binding cannot reconcile a populated doc [S-ren §3.6]. Each pane gets its own `<LexicalCollaboration>`, so split view never shares a binding context. [L§4.3 split-view crash]

**Teardown order:** cursors, listeners, `setLocalState(null)`, disconnect (1000), `doc.destroy()`. [S-prior §3.1] A pane released while its edits are unacked (typed while the socket was down) would destroy the only copy, so the session leaves presence and stays connected without its pane until the DocDO acks them, then tears down in this order; the doc stays held meanwhile, and a pane reopening it binds once the edits are on the server (§10.6). [T0.P; P:Collab "neither ever loses work"]

### 10.2 The plugin: official V1 with four seams

`vendor/lexical-react/` holds `LexicalCollaborationPlugin.tsx` and `useYjsCollaboration.tsx` from @lexical/react 0.48.0. They are V1, with an `XmlText` root named `root`, and carry four marked seams, each forced by a requirement [R12; S-prior §3.3]:

- **(a) Undo.** The plugin's undo manager is the body's one stack (`BodyUndo`): `new UndoManager(root, {trackedOrigins:{binding}, captureTimeout:1000})` plus one `UndoManager` per held payload doc tracking `REGISTER_LOCAL_ORIGIN` (a Y.UndoManager spans one doc). The stack records which manager took each new edit, makes edits one Lexical update wrote in several docs one step, and replays that order; a new edit clears every redo stack. The official `createUndoManager` also tracks `null` and uses 500 ms. [P:Collab undo; L§4.3]
- **(b) Origins.** A Lexical→Yjs update carrying a derived tag, or `UNTRACKED_TAG` (a row a Sheet adds for dropped pictures), runs inside `doc.transact(…, DERIVED_ORIGIN)`. The Yjs→Lexical path skips both `binding` and `DERIVED_ORIGIN`. [L§4.3 derived fold-back]
- **(c) Awareness.** Identity, color and focus come from the presence layer. `username`, `cursorColor` and a memoized `awarenessData` are fixed at mount, because the provider effect depends on all three and any change reconnects. [S-prior §3.3; `useYjsCollaboration.tsx` `useProvider`]
- **(d) Cursors and teardown.** `useAwareness` calls `syncCursorPositions` directly and ignores `syncCursorPositionsFn`, so the label pass (§10.7) hooks the awareness update itself. The official teardown only disconnects; ours also destroys the doc and clears the doc map (§10.1 order).

V2 is rejected because its experimental `XmlElement` root is wire-incompatible. V1 fixes the Yjs schema permanently for the converter, the CLI merge and comment anchors. [S-ren §7.2] `HISTORIC_TAG` is never used to keep a write out of undo; a lint rule over vendor and host code enforces it (moss at the pin has no use). [L§4.3]

The plugin is passed as MarkdownEditor's `collaboration` prop in place of `<HistoryPlugin/>`, and moss's `UndoRedoPlugin` still dispatches undo and redo. [S-ren §3.7]

### 10.3 Seed, first sync, focus

**Before first sync.** The DocDO has seeded the doc and clients use `shouldBootstrap:false`. [L§4.3] The editor mounts with `editorState:null`, `editable:false` and no state cache, and the pane skeleton stays on top until the provider reports `sync(true)`.

**First-sync deadline.** If `sync(true)` has not arrived 8 s after the provider is created, the pane publishes `data-doc-state=retrying` and the banner says it is still connecting. Recovery needs no remount. [R10; L§4.6 57 s invitee open]

**At first sync, in one effect:** `editor.setEditable(canEdit && !terminal)`; open the title; apply the local layout (§10.9); publish `data-doc-state=live`, `data-body-binding=live` and `data-title-binding=live`; then run any pending focus (the title for a new note, the body otherwise). [R2; L§4.19 readiness]

**Closed fields.** Until then the title and body are non-focusable: no tabindex, `contenteditable=false`, `aria-disabled`. Nothing can be typed, so nothing can be swallowed. As defense in depth, one chokepoint refuses `beforeinput`, paste, drop and composition into any closed field and announces it in `[data-input-refusal]`, and a document-level guard consumes a bare Backspace while a bind is pending, so WebKit cannot navigate history. Keys typed while "+ Note" is creating are handled by the opening guard (§9). [P:Notes; L§4.4]

**Editability** is gated only on first sync and role; there is no editable fallback editor. [L§4.6 D-F3] Role and trash changes call `setEditable` and never change the composer key, so they never remount. [S-ren §0.6]

### 10.4 Title and frontmatter

`Y.Text('title')` is the only writer of the name. [R3] The binding lives in `host/collab/title-binding.ts`. [S-ren §4.4; S-prior §6]

- **When the field is open.** `bound ∧ synced ∧ canEdit ∧ ¬terminal ∧ bindingDocId === note.id`. It keys on binding identity, not liveness. [L§4.4]
- **Local writes.** `onInput`, paste, drop and the emoji typeahead all call `writeField(doc, 'title', domText)`. That writes a minimal LCS diff in one transaction under `TITLE_LOCAL_ORIGIN`.
- **Remote writes.** An observer renders `textContent` and remaps the caret from the `YTextEvent` delta. For bound docs, moss's focus-gated sync effect and post-hydration writes are deleted. A mid-edit title is never clobbered, because remote ops merge character by character. During an IME composition, remote ops merge into `Y.Text` at once but the repaint waits for `compositionend`, so the composition is never aborted. [P:Collab title]
- **Projection.** Every change, local or remote, sets `syncNoteEntityAtom` to `title.trim() || 'Untitled'`, so the sidebar, breadcrumb and tabs update locally. The bridge overlays the live title for bound docs. The DO projects the D1 title and filename (§5.1).
- **Trimming.** Only at projection. "Untitled" is never seeded as text. [L§4.4]
- **Undo.** Cmd+Z in the title uses a title-scoped `UndoManager` that tracks `TITLE_LOCAL_ORIGIN`. [P:Collab undo]

**Frontmatter (revised 2026-10-03 after T1.4 failed three checks on concurrent property edits).** Frontmatter is structured CRDT data, not text: `Y.Map('frontmatter')` maps each property key to its value (one entry per key, last writer wins per key), with a `Y.Array('frontmatterOrder')` of keys for display and export order. A per-key text diff over one YAML `Y.Text` could not be made safe: two people adding the same key, or deleting a key while another edits it, merged into corrupted YAML that renamed or dropped neighbouring properties. With a map, concurrent edits to different keys never interact, concurrent edits to one key converge to one value, and a delete removes only that key. Properties and `FrontmatterHeader` keep writing `noteFrontmatterAtom`; the host maps each change to map writes under `FRONTMATTER_LOCAL_ORIGIN`, and the observer parses remote changes back, except for the key being edited (no clobber). YAML is produced only at the serialization boundary (export, CLI pull, the converter), from the map in `frontmatterOrder` order; an import or a moss-format file seeds the map once. Byte-identical round trips of an untouched non-canonical YAML block are no longer promised; the export is canonical YAML of the same keys and values (recorded as a deviation). [P:Tech; P:Collab no-clobber; L§7.1 #5 "fix the sourcing"]

`packages/core/doc-fields.ts` provides read, write and observe for both fields. The LCS diff has a 4M-cell budget, falling back to lines and then to a coarse replace. [S-prior §6.1]

### 10.5 Connection truth and close codes

**Heartbeat.** The provider's 4 s `resyncInterval` keeps frames flowing; `channel-heartbeat` checks `wsLastMessageReceived` every 1 s. If an OPEN socket stays silent for more than 12 s, the client closes it with 4408, detaches it without waiting for its `close` event (a half-open socket may never deliver one), and reconnects. A half-open socket is therefore detected within 13 s, matching L§7.3's "about 13 s". [L§4.6; S-prior §4.3]

**Indicator and banner.** A `connection-truth` reducer combines provider status and heartbeat verdicts; it never consults `navigator.onLine`. It drives `data-connection` on a screen-reader-only indicator in the top bar and the connection notice, which floats as Moss's bottom notice in the pane's bottom region, above the mode row and the docked toolbar, so the note never moves (T9.40). A healthy connection draws nothing; a write waiting more than 2 s for its ack shows one quiet cue there, a presentation delay that outages and refusals skip. Input refusals show in a reserved notice band under the top bar, so a refusal is always visible. Edits keep buffering in the bound Y.Doc and resync on reconnect. [P:Collab; L§4.1 phone shell; glyphdown `DocEditorPage`]

**Handshake failures.** After 3 consecutive handshakes that fail before opening, the client stops and asks REST; a 404 goes terminal `unavailable`. A designed refusal is never retried on a ladder. [L§4.6]

**Hibernation.** Heartbeats pause while `document.hidden` and stop on `pagehide`, so DOs can hibernate. [S-test §6.5]

**Close codes,** defined once in `packages/protocol`. Unicast events use the `__YPS:` envelope so the provider delivers them. [L§4.6; L§4.3; S-prior §20]

| Code | Meaning | Client response |
|---|---|---|
| 1000 | Normal close, or socket superseded | none |
| 1001, 1006, 1011, 1012, 1013, 4408, 4420 | Transient (4408 is the client's heartbeat timeout; 4420 ends a connection over the write rate) | reconnect with backoff, keeping the Y.Doc; banner |
| 4401 | No principal | terminal `session-ended`, then the login route |
| 4402 | Session ended | terminal `session-ended` |
| 4403 | Access revoked or lowered | REST re-ask, then a read-only rebind or terminal `revoked` |
| 4404 | Doc unavailable: missing, no access, forged or revoked link (§4.1) | terminal `unavailable`; the DenialPage on next load |
| 4409 | Write refused; the reason arrives in the unicast just before | discard the local Y.Doc, rebind fresh, announce the refusal |
| 4410 | Doc deleted | terminal `deleted`; a workspace `meta` push naming the doc makes it re-ask REST and reopen if the note is live (a trash that never committed) |
| 4426 | The bundle's client protocol is older than the server admits (§4.1) | terminal `outdated`, with a Reload action that loads the deployed bundle |
| 4429 | Connection limit | terminal `conn-limit`, with a retry action |

### 10.6 Terminal states and durability honesty

**Terminal store.** `host/collab/terminal.ts` is a doc-level `useSyncExternalStore` store keyed by docId, with reasons `deleted`, `revoked`, `session-ended`, `unavailable`, `conn-limit` and `outdated`. A terminal close sets `provider.shouldConnect=false` synchronously inside the close handler, before y-partyserver can schedule a reconnect. Every editable surface (title, body, frontmatter, comment composer, decorator controls) subscribes and goes inert in place, and `data-terminal-reason` is published on the pane. [L§4.6; S-prior §3.4]

**Before a destructive action** (trash or sign-out), the client closes the doc to writes and waits for `data-sync-unacked=0`, at most 5 s; past that, a ConfirmationDialog says some edits have not synced, with Cancel as the default. That attribute is driven by the DO's acks (§5.1). Copy-link never vouches for bytes while unacked. [L§4.6 C-12]

**Unsent edits on the device** (`host/collab/unsent/`). Every local write the ack ledger takes (note, title, properties, payload docs) is also kept, sealed, in one IndexedDB store (`moss-multi-unsent`), committed with `durability: 'strict'`; it is removed only when the ledger no longer holds it after a DocDO ack (§5.1), never on a timer or because it was sent. A record is a write's Yjs update and the strings it inserted (read when it was made, so it can be offered back without the note), sealed with AES-GCM under a per-account key that `GET /api/me/device-key` derives (HKDF-SHA256 over the auth secret, the user id as info) and the tab holds non-extractable in memory; the account, note id, owner, order and state are in the clear for indexing. Each session holds a Web Lock (`moss-multi:unsent:owner:<uuid>`) for its life, so a tab that closes, reloads or is killed releases it. After each sync, a session claims the note's records whose owner lock no one holds, one claim at a time across tabs (`moss-multi:unsent:claim:<account>:<doc>`), and applies them under `RESTORE_ORIGIN`: they keep their client ids, so the DocDO can take each only once, and they go out through the ledger and merge as any write. The note goes first, then payloads (a payload the server's note never named is fresh; one that does not arrive within 20 s is tried at the next restore). Tabs tell each other through a BroadcastChannel (`moss-multi:unsent`) when a note's records change; a session watches the owner lock of records another tab holds (a shared request, which `held` does not count) and claims them as soon as it frees, so a closed tab's words go from an open one at once, offline too, and Connection status never says "All changes saved" while records of the note wait on the device. Records sealed under a key the account no longer has are removed. A write that would not integrate (admission's `missing` rule) and one from a bundle below `MIN_CLIENT_PROTOCOL` are offered back instead (as Copy text: the deletes and formatting of a write are not). One she cannot write in this session is offered back only when REST confirms she can no longer edit the note; otherwise (a share link's view-only open, a stale role) it waits on the device. Suggestion ops are not kept: their leases belong to the window's Suggest fork, which resends what it owes, and no reply tells the session when one has landed, so a suggesting session says "kept in this window". On boot, records of notes no pane opens are sent by a background session per note that lives until acked, or offered back when the note is deleted or no longer hers to edit. Offered-back words stay on the device, marked, until dismissed in Recover unsaved text; a terminal close (`deleted`, `revoked`, `unavailable`) or a 4409 refusal (`doc-cap` → full, `role` → revoked, others → unresolved) offers the session's unacked words there too, except a cut paste, which is rolled back (T3.B32) and lets its records go. The DocDO acks what it took from a socket before it refuses a write, so only words it did not take are offered back. An `outdated` close keeps the records on the device, but they carry the old bundle's protocol, so the bundle the reload loads offers them back to copy ("Moss was updated … Copy it to add it back in"), never sends them. Its Reload does not ask when every unacked edit of the tab is on the device: it waits until they are stored, then reloads. While anything is held only in this window (suggesting, a failed write, no storage, a WebKit frame, offered-back text in memory, a paste landing), it asks, and "Reload anyway" lets go only what cannot outlive the window; records safely on the device stay. Words a closed tab left for a note no tab has open are retried when the browser comes back online or the tab becomes visible. A doc socket carries `account=<user id>`; admission closes it 4402 when the session's user is someone else, so a stale tab never sends one person's words from another's account, and another person on the device never sees or sends them (they wait, sealed, for their writer). Sign-out asks whenever the device keeps anything readable for her, and "Sign out anyway" deletes it and tells her other tabs to stop keeping; a session that ends without sign-out keeps it. No Web Locks or no IndexedDB (Lockdown Mode, some private windows), a failed write, a store the browser took away, or a cross-site frame in WebKit (which keeps a frame's storage in memory until it quits, webkit.org/blog/11338) means nothing outlives the tab, and the connection notice says "kept in this window" instead of "saved on this device" (`data-unsent-device` on `[data-connection]`). Chromium's and Firefox's frames keep storage that lasts, partitioned under the site framing Moss: words typed in a frame go when Moss next opens framed on that site, not in a Moss tab of its own. Browser limits that bound this: WebKit deletes script-writable storage after seven days of Safari use without interaction (home-screen apps exempt) and evicts whole origins under pressure (webkit.org/blog/14403, webkit.org/tracking-prevention); a quota failure may surface only as a transaction abort (w3c.github.io/IndexedDB); Chrome made relaxed durability the default in 121 (developer.chrome.com/blog/indexeddb-durability-mode-now-defaults-to-relaxed); locks are released at unload (w3c.github.io/web-locks §2.6). `navigator.storage.persist()` is not requested: Firefox prompts for it. Prior art: Replicache keeps pending mutations until `lastMutationID` confirms them and recovers other tabs' (doc.replicache.dev/concepts/how-it-works); Figma keeps offline changes, not whole files, in IndexedDB for 30 days (7 on Safari) (help.figma.com/hc/en-us/articles/360040328553); y-indexeddb stores the whole doc and has no notion of acks (github.com/yjs/y-indexeddb).

### 10.7 Presence, colors, cursors

[P:Collab; L§4.5; S-prior §4.4–4.5]

**Each client is a user.** PRODUCT counts every client as a user, including the same person's second window. Presence is therefore keyed by awareness client id, never de-duplicated by account. [P:Collab; L§1.4; L§4.5 dedupe lesson]

**Awareness lifecycle.** The local state is `user = {principalId, name, color, colorSettled, isAgent}`. It is republished every 4 s, preserving anchor and focus; the heartbeat pauses while hidden and re-announces on becoming visible. A client sweep every 2 s removes states older than 12 s, because y-partyserver disables Yjs's own 30 s check, so hard drops clear in 8–14 s. Teardown and `pagehide` call `setLocalState(null)` and `removeAwarenessStates`. A tab hidden for more than 12 s therefore leaves other people's piles and returns within about 1 s of becoming visible; that is what lets an idle doc hibernate (confirmed with the owner at the M0 hand-off).

**Server validation.** The DocDO checks every awareness frame: each client id must belong to the connection, and `user.principalId`, `name` and `isAgent` must equal the connection state, or the frame is dropped. [S-gd §2.10.8] A REST push adds a server-side `isAgent` awareness entry for 15 s. [S-gd §7.5]

**Colors.** A 10-slot palette built from moss DS tokens, each fill with initials ink at contrast ≥ 4.5:1. An FNV hash only seeds the choice; a claim is provisional for 500 ms, then settles. Settled beats provisional, and ties break by UTF-16 `<`, never `localeCompare`. One color per client, remembered in the tab's sessionStorage; hidden tabs never re-claim. Chips and carets read one getter. [L§4.5]

**Face pile.** DS `FacePile` and `AvatarChip` are portaled into the top-bar slot at the start of the right control group, never over the canvas. Zero chips when no other client is present; one per other client, with one principal's chips adjacent; 3 plus "+N" when space runs out; and a Bot badge for agents. [P:Collab; L§1.3; L§1.9]

**Cursors.** The official cursor rendering draws into a pointer-transparent overlay, mounted as a sibling of the editor root through `cursorsContainerRef`. A coalesced decoration pass adds the name label, shown while the peer types and for about 1.5 s after, plus the Bot glyph. Carets and selections use the chip color. [S-prior §4.5; P:Collab]

### 10.8 Undo

The body uses seam (a) and the title its own `UndoManager`. Server-origin writes (seed, push, restore, accept/reject, the comment and suggestion maps) never enter a client manager. History clears on note switch because it lives in the per-mount Y.Doc. Meta+Z from an empty command-palette prompt is routed to the note's `UNDO_COMMAND`. [P:Collab; L§4.3; L§1.4]

### 10.9 Wire exclusions and per-viewer layout

**Exclusions.** A type-aware `excludedProperties` map, shared by the client and the DocDO, falls back from the constructor to `getType()` and throws on an unregistered type. [S-prior §5] It excludes `tab-group.__activeIndex`, `tab-group.__tabWidths`, `table.__colWidths` and `file-link.__resolutionState`, plus the register-owned fields (§10.10). It does **not** exclude `formula.__name`, `__result` or `__formulaId`: they are content at this pin, and excluding them would export `undefined` (this corrects L§4.3 and S-test §3.8). [S-conv §4.1–4.2] Frame scans verify the list, with `__type`, `__result` and `__name` as positive controls. [L§4.3]

**Per-viewer layout** (table widths, tab widths, collapsed headings, active tab) persists in localStorage through `host/collab/layout-local.ts`, which reuses moss's ordinal collect and apply functions. It is applied only after first sync, from ordinal identities rather than Lexical keys captured before hydration (the A-39 family). [R11; S-ren §0.11; L§3 pattern 4]

### 10.10 Background writers, transient styles, decorator payloads

- **Background writers** (ColorCodeConversion, CodeNodeNormalization, ChecklistSort, FileLink resolution, MathCalculation) skip updates tagged `COLLABORATION_TAG`, never run without edit rights, and run no initial sweep on a bound doc (ColorCodeConversion's sweep runs even read-only at the pin); the server importer normalizes instead. Two editors opening one doc can then never rewrite the same text twice (the "WORDWORD" family). [S-conv §4.5; L§4.3]
- **Per-viewer overlays, not tree writes.** Executable formula results, stale flags and file-link resolution are computed per viewer. The DocDO recomputes formula results when it exports. [S-conv §4.3 option 1]
- **Transient `__style` markers.** `--link-selection` (T0.P: `::highlight(link-selection)`) and the formula draft chip move to CSS Custom Highlights or decorations. `--context-selection` stays unreachable while the AI action is hidden. [S-conv §4.4]
- **Decorator payloads are payload docs** (T1.R, [docs/design/registers.md](design/registers.md); T1.F2). @lexical/yjs stores node properties as whole-value attributes that merge last-writer-wins, which loses one side of concurrent edits. Each such payload is instead the `Y.Text('payload')` of its own Y.Doc keyed by the node's stable `__regId`, minted at creation and on every import as 128 random bits (Lexical keys differ across clients, and the id is the payload's only key); the note's doc carries only the id:
  - `code-block.__code`, `html-block.__rawHtml` and `formula.__formula`, written as minimal diffs (T1.9's text diff);
  - `chart.__config` and the sketch grid and labels as the doc's per-key `Y.Map('payload-map')` instead (T3.3; `map-codecs.ts`): object keys and array elements are keys of their own, each array element with a stable id and position, so concurrent edits to different keys both land, a delete never takes a neighbour's edit, and two people creating one absent array both keep their elements.

  The node field is an excluded render cache. Getters read the payload doc and setters diff into it under `REGISTER_LOCAL_ORIGIN`; the converter reads through the getters, so export is unchanged. Only the client (or server mirror) that mints an id writes its payload's first text, outside every undo manager: a client right after the commit that sends the element, the mirror inside it; a copy (`$copyNode`, clipboard, import) mints a fresh id seeded with its source's text. Payload docs sync on the doc socket under message 7 (`[7, regId, y-protocols sync message]`): a client holds one per id its tree names, sends a step 1 and its unacked writes on every connect and wake (after the note's unacked writes, which name the blocks it made offline), and acks name each payload they cover (`ack.p`, each acked frame's clock ranges as far as the server holds them). The DocDO keeps a naming index (id → live elements) from each note transaction's own structs, stores payload updates in their own rows, and records each payload's readers (principals it was sent to, that wrote it, or that made an element naming it while it was served). A payload is served (fanned out, its step 1 answered, read by duplicates, exports and the mirror) only while an element names it and that element came from the server or from one of its readers; otherwise it is withheld: its updates are stored and acked, never sent. An element that names a withheld payload and came from anyone else is renamed by the DocDO to a fresh, empty id, so no later move or undo of it can reveal the text. So a deleted block's text reappears, with its original items, for its deleter's undo or a raced move, but never for someone who merely names its id. Writes to a withheld payload come only from its readers or from a connection minting a new id, at most 64 withheld ids per connection and a quarter of the state cap per principal (kept in SQLite, so a wake resets nothing), so nobody can crowd out another's; nothing is evicted. Every write to a withheld payload by a non-reader is refused, whatever it carries, so no ack or refusal tells them which clocks the server holds. A note or payload frame that needs a clock the doc lacks (a struct past it, an origin or parent it lacks, a delete of clocks it lacks) closes 4420: Yjs would hold it pending, uncounted by any cap, and integrate it inside a later sender's transaction, crediting that sender with its elements. A client sends only what it holds and holds nothing the server lacks, so it never sends one. After each note update the DocDO also keeps one element per id (the lowest item id; concurrent moves are the only cause). A payload withheld for 30 days is dropped; the state cap counts the note plus every stored payload; at most 256 payload docs stay in memory. Load moves an M1 doc's `Y.Map('registers')` entries and pre-register attributes into payload docs under fresh ids, and removes every legacy attribute, including one M1 left beside an id. Per note update the DocDO's work is the ids the update touched, and a client refreshes only the nodes an update touched or whose payload changed; neither re-reads every payload. `callout.__level` and the code language stay whole-value, since each is a single choice. [P:Collab "neither ever loses work"; L§4.3; S-conv §4.6]

### 10.11 Stored layout: only what differs from the defaults

V1 stores each node as a Yjs type (an `XmlText` for an element, an `XmlElement` for a decorator, a `Y.Map` for a text run) with one entry per synced property. The patched binding (`patches/@lexical__yjs@0.48.0.patch`, LEAN_LAYOUT) leaves out a property whose value is its class's default: a primitive that a fresh `new Klass()` has, the same in every fresh node (a default that varies, such as a minted id, is always written). `__type` is always written. Nothing is packed or renamed, so concurrent changes to different properties of one node both survive. A plain paragraph costs 5 structs instead of 15, a list item 6 instead of 16, a two-cell table row 16 instead of 62 (T3.B31b; measured with `packages/sync/measure/structs-per-block.ts`). [T3.B31b]

- **Reader.** A missing key reads as the class default: the binding builds `new Klass()` and applies the keys it finds, and a whole read (or a key an undo removed) falls back to the default.
- **Back to default.** Once a key is stored, every change writes it, a return to the default included. The binding never deletes a key, so last-writer-wins stays per property and a reader of the earlier layout agrees. Undo too: Yjs would delete a key when an undo takes back the write that created it, so the body's undo writes the class default in its place in the same transaction (`keepLeanDefault`, `packages/sync/src/lean-defaults.ts`), and a redo replaces that default like any value. An `undefined` default reads the same either way and is not written. A client still on the earlier build's undo deletes such a key, and its reader would hand the node `undefined`: after any client frame that leaves a body node's key empty, the DocDO writes the class default back (`keepLeanKeys`), so every peer, the deleting one included, reads the default.
- **Wrong types.** The same write-back covers a key a client frame sets to a value of the wrong type for a number, string or boolean default, or to a non-finite number (that older build's next indent after such an undo writes NaN, which no indent or outdent can change). Type and finiteness only: a negative indent or an unknown format bit is the editor's to read. `__type`, keys whose default is null or undefined, and payload docs are left alone; the work is per key the frame wrote. [T3.B33]
  - A write-back applies only while the key still holds the empty or wrong entry it was found with, and is written under client id 0 (`REPAIR_CLIENT`): Yjs keeps the higher client id's of two concurrent writes to a key, so a peer's write concurrent with a write-back wins on every peer.
  - It is counted with the frame that causes it: admission predicts the write-backs from the frame alone (`predictRepairs`, an upper bound: a struct and some bytes each) against the structure guard and the state cap, and refuses the frame whole past either, or past 10,000 write-backs.
  - The residual: on that older build, a redo of a first write after its undo was written back does nothing, since Yjs's redo refuses a map value that a change the redoing client did not make follows. Every peer keeps the default and peers converge; the user redoes it by hand.
- **Compatibility.** Docs written in the full layout read exactly as before and are never rewritten (their items keep their ids, so comment anchors and cursors stay valid); new writes to them are lean. A client on the earlier binding reads a lean doc (its fresh nodes start at the same defaults) and converges when editing it. No stored-data migration. Server writes (seed, import, push, restore, duplicate) go through the same binding.
- **Pinned defaults.** `packages/sync/src/converter/fixtures/node-defaults.json` lists every synced property's default for every registered node class; `lean-layout.test.ts` fails when one changes, since a re-pin of vendor/moss that changes a default changes what every lean doc reads, and needs a migration decision.

### 10.12 Keeping words the deleter did not see

A delete removes what its author's copy held, and nothing else. When someone deletes, converts, undoes, restores or pushes over a block while another person (or window) is typing into it, the words the deleter never saw stay: the block stays, or comes back, holding them. Published Yjs deletes a block and everything later typed into it; the patched Yjs (`patches/yjs@13.6.31.patch`, KEEP_AT_MERGE) names each block a delete removes and, at merge, spares a named block that holds text the delete did not cover. The binding (`patches/@lexical__yjs@0.48.0.patch`) shows a spared block as an ordinary block. Host code reaches the rule through `packages/sync/src/keep-rule.ts`, which refuses to load on unpatched Yjs. [T9.57]

- **One merge rule.** Every client and the server merge by this rule. A tab on the earlier bundle would merge by the published one, so it may not write: the client protocol is 3 (`packages/protocol/src/client-protocol.ts`). A protocol-2 tab is let in only to hand back what it holds: the DocDO sends sync step 1, keeps the text in its answer that the note lacks for that person (`doc/handback.ts`), never applies it, and closes 4426. The person's next tab on the note offers the text in the Recover unsaved text card.
- **Dual write.** A note is stored as the earlier build stored it (`ystate`, `yupdates`) until its first edit after the update. That edit first saves a normal version of the note as it stood, then sets `keep-form` and stores the note in the new form (`kstate`, `kupdates`). From then each write also writes an old-form copy into `ystate` and `yupdates` in the same storage transaction, derived from the new form in one direction: a kept block is an ordinary live block there, so the earlier build opens it as it is. Nothing edits the copy. After each save the DocDO reads the copy and compares every shared type with the note (body text and blocks, title, frontmatter, comments, suggestions); on a mismatch it logs the type's name, never content, and rebuilds the copy. A write that brings a dead block back cannot be said in the old form, so it marks the copy behind in the same transaction and the copy is rebuilt after the frame (or at load after a crash). If the earlier build wrote the copy since (its fingerprint no longer matches), the new form is set aside and the note reads the copy, switching again at its next edit.
- **What the copy can't carry.** Undo history (as today, never stored). A kept block's who-deleted-it notice. A skeleton a window could still type into: the earlier build collects it on load, so words for it typed after a switch back are dropped by the earlier build as they are today.
- **Switchover.** Once no deployment can be rolled back to a build before protocol 3 (the earlier build retired from every environment) and the after-save comparison has logged no mismatch over a full release, one change removes `oldFormUpdateOf` and `rebuildOld` and stops writing `ystate`/`yupdates` for switched notes.
- **Receipts, not a timer.** A dead block keeps its insides while some window could still type into it. That is causal stability (Shapiro, Preguiça, Baquero, Zawirski, "A comprehensive study of Convergent and Commutative Replicated Data Types", INRIA RR-7506, 2011, §4.1, Definition 4.1: an update is stable once every replica has delivered every update concurrent with it, which needs the replicas known). Notion keeps deleted characters as tombstones for the same reason, "because there may be in-flight or offline operations that depend on the IDs of the deleted characters" (Notion, "How Notion handles concurrent editing with CRDTs"). The server marks its position, `{t:'mark', n}`, n the newest `kupdates` row; each editor window (one id per client doc, on the socket's `window` parameter) answers `{t:'seen', n}` once the server has acked everything the window typed before it heard the mark, as Replicache confirms pending mutations by `lastMutationID` and a client resumes from its cookie (Replicache, "How Replicache Works"), and as a Linear client sends a checkpoint, "the ID of the last change it applied" (Linear, "Rebuilding Linear's delta sync read path"). Windows and dead blocks are stored (`keep_windows`, `keep_skeletons`) and survive a restart; a window still open at a restart counts as dropped then. A block goes, collected exactly as published Yjs would have, once every other window has answered past its death and its deleter's window has answered a release, `{t:'release', n, homes}`, sent to it once no one else can type into the block (or has ended). Until it answers, the deleter's undo puts the block's insides back into the block itself, so words a co-editor typed there stand in one line; from the release on, and whenever its socket is down, its undo puts back a copy, as published Yjs does. Alone in a note, the release goes out with the next mark round (150 ms), so a block is held for about one round trip. A delete with no window open (a server write with nobody in the note) goes at once. A clean close ends a window.
- **Cutoff for a vanished window.** A window that dropped without a clean close is waited for 30 days (`KEEP_CUTOFF_MS`), then given up. Cassandra waits `gc_grace_seconds`, ten days by default, and a node down longer brings deleted data back (Apache Cassandra documentation, "Tombstones"); Figma keeps offline changes up to 30 days in Chrome and Firefox and 7 in Safari (Figma Help Center, "What can I do offline in Figma?"). Under the note's size limits the oldest skeletons are taken back first, never one younger than 5 minutes (`TAKE_BACK_FLOOR_MS`) that another window has not answered past, and never one whose open deleter's window has not answered its release. The note's limits leave the insides of kept blocks out (`heldStructs`), so a write, an undo that puts a block back included, is admitted exactly where m9 admits it; the take-back runs when the note with them passes the structure cap. Words that arrive later for a block already collected are refused (`write-refused: unresolved`, 4409) and offered back in the Recover unsaved text card; the window is retired and its next session starts afresh.
- **Undo.** The deleter's undo follows one rule, table U (the tests in `packages/sync/test/harness/keep-undo-late.test.ts` are named by its rows). "In place" puts the block's own insides back into the block, which revives it on every copy; "a copy" makes a new block in its place with its current attributes, as published Yjs's redo does. Her window allows in place (`doc._redoInPlace`) only while its socket is live and someone else's presence is in the note, and only for a block her own change removed that the server has not released to her.

  | Row | When she undoes | What was removed | What her undo does | What late words for the block do |
  | --- | --- | --- | --- | --- |
  | U1 | Online, a co-editor's presence in the note | A block her change removed, not released | In place | Land in that block: one line, theirs where they typed |
  | U2 | Online, a co-editor present | A block the server released to her (every other window had answered) | A copy | None can come: every window that could type into it has answered |
  | U3 | Online, nobody else's presence | A block her change removed | A copy | From a window the server still waits for (a co-editor offline with unsent words, her own other window or phone offline): they land in the old block, which comes back beside the copy. Two blocks: the copy with her words, then the old one with theirs, in that order. Nothing is lost; m9 loses those words |
  | U4 | Her socket is down | Any | A copy | As U3 |
  | U5 | Any | Any, and the late write is an agent's push or API write from an older base | As its row | Not a window: the push is merged into the note as it is now, by text, so it lands on whichever block holds the line. One line |
  | U6 | Any | A block already collected (its windows answered, the cutoff passed, or a take-back) | A copy | Refused out loud (4409 `unresolved`) and offered back in Recover unsaved text |
  | U7 | Any | A block a co-editor's change ended (a kept line whose words they removed) | A copy | As U3 |
  | U8 | Any | A block with nothing of its own to put back (an empty line) | A copy | As U3 |

  Someone joining between her delete and her undo makes her undo U1 or U2 (a window that opens after the delete cannot have typed into the block); someone leaving between them makes it U3. U3, U4, U7 and U8 can leave a line as two blocks.

  **Known limitation: the line twice (U3, U4).** She removes a line or a list item and undoes it while nobody else's presence is in the note; a co-editor (or her own other window or phone) who was offline with unsent words in that line comes back after her undo. Every word is kept once, but the line shows as two blocks: her line as she put it back, then, right after it, a block holding only the late words. On m9 the late words are lost (the same sequences run on m9 in CI end with none of them). The later fix: when a block dies, the server tells the deleter's window which windows have not yet answered for it, dropped ones included, and her undo puts those blocks back in place whoever is online. It costs one server event and a client flag, but turns in-place undo on in most shared notes, so the comment anchor, suggestion preview and sliced-redo cases it broke when it applied to every undo must be fixed first; an undo before that event arrives would still give two blocks.

  **Gap: text kept as a block's property or in its payload.** The rule keeps words typed as a block's content. It does not yet keep text typed into a property of a block someone removes: a link's address, a tab's label, an image's alt text, a formula's name, a colour code's value. That text is lost, as on m9. Code, HTML, formula, chart and sketch blocks keep their text in a payload doc of their own: a removal leaves the typed text withheld on the server, not lost, but nothing brings the block back with it unless its deleter undoes. Covering both needs no change to the stored form or the protocol; it follows as its own change.
- **Agents.** A direct push or sync, an accepted suggestion and a restore name only what the server held when they ran, so the rule covers them as it covers people, with suggestions on or off. Where an agent's push rewrote words a person was editing at the same time (the person typed against characters the push deleted), the person's words stay, the push's change in that block is taken back, and the agent's next push returns it as a failed hunk, which the CLI puts in the file's `.rej` (`doc/agent-writes.ts`). What the push deleted keeps its text until every window has confirmed the push.
- **Telling people.** Each kept block is told to every socket as `{t:'kept-words', block, writers, deletedBy, at}` (`packages/protocol/src/kept-words.ts`), and `apps/web/src/host/collab/kept-words.ts` holds it per note for the UI, with the Lexical node that shows the block. A version that holds the kept words as ordinary text is saved at most every 10 minutes.
- **Out of scope.** Unsent edits stored on the device across a closed tab.

## 11. Workspace metadata and vaults

**Metadata for docs that aren't bound** comes over REST plus push:
- `GET /api/workspace?vault=` returns the active vault's accessible docs and folders, the surfaced shared items (below), and the owner's trashed docs for the Trash view, mapped to `NoteMetadataRecord`.
- Every change (create, rename or filename, move, trash, restore, share, `updated_at`) runs `fanout.publishMeta(docIds)`. That calls `PrincipalDO.publish` for each id in `principalsWithAccess`.
- The tab's channel then calls `notes.onDiskChange(ids, [])`, metadata-only. A bound id never appears in `contentNoteIds`. Moss refetches `getMetadataByIds`. [S-ren §2.1; L§4.4]

There is no polling and no per-doc watch socket. [S-prior §14.1] Bound docs ignore `updatedAt` entirely: no init refetch and no remount. [S-ren §3.5] Background content reads, such as the MathCalculation fan-out, pass through the 3-request limiter. [L§4.1 remounts mid-typing]

**Vaults and discovery** [P:Notes; L§1.11 a capability with no UI; glyphdown `fileTree.ts`, `useActiveVault.ts`]. A vault is moss's root `Notes`, and the sidebar lists the active vault.
- **Shared with you has a section of its own.** A doc or folder shared directly with the caller, whose parent the caller cannot see, is listed in the notes panel's Shared section in whichever vault is active (glyphdown's never-lose-a-node rule, kept), and not in that vault's tree. The section is drawn as Moss's Pinned section: a header reading "Shared" that collapses for the session, the rows Moss draws for notes and folders, and nothing at all while nothing is shared with the caller. Its rows offer no move, drag or folder-create actions, and the id↔path map gives them collision-free path segments. The section is not a folder: nothing is created in it or dropped on it. A share link's own listing has no Shared section. This departs from glyphdown, whose shared items sit at the tree root, on the owner's ruling of 2026-12-06 (Notion's Shared section; Google Drive's Shared with me). [L§4.10 FOLDER-CREATE-WEB]
- **The active vault** follows the URL when the caller can see the doc's vault. Otherwise it stays the persisted choice (Home by default), with the doc under Shared. An explicit switch wins until the next navigation.
- **Vaults.** The notes-panel header stays Moss's, empty but for its toggle. The footer's app menu names the vault on screen and its Switch vault… lists owned vaults, then vaults with a root grant with the role, the one on screen checked, then New vault…. Managing (rename, Share vault…, the owner-only trash, New vault) is Settings' Vaults section, closed at rest (T9.31). Members see no vault actions. [S-ren §1.3]
- **The bell** sits in the top-bar collab slot with Share, the connection indicator and the face pile, as L§1.3 records, so it stays visible when the notes panel is collapsed. [L§1.3 nothing floats]

## 12. One converter

[P:Tech; L§4.16; S-conv]

**The split** is generated by extraction (§2.1); function bodies stay byte-identical to upstream.
- New pure modules: `editor/markdown/{text-style, transformers, normalize, pipeline}.ts` and `editor/commands.ts`.
- Eight decorators (Chart, CodeBlock, EmbedPill, HtmlBlockquote, Image, Sketch, Video, WebEmbed) split into `X.ts` and `X.view.tsx`. `decorate()` returns `renderNodeView(type, props)` from `nodes/node-views.ts`, which only the client fills. Every view is wrapped in its own error boundary with a placeholder. [L§4.2 throwing decorator]
- `MarkdownEditor.tsx` re-exports the old names. [S-conv §2.3]

**Same code on both sides.** `pipeline.ts` exports `$importNoteBody(md, {comments?, layout?})` and `$exportNoteBody()`. Client paste and import, the DocDO and the CLI path all call them with the same `MARKDOWN_EDITOR_NODES` and the same 45-entry `MARKDOWN_EDITOR_TRANSFORMERS`, whose order tests pin. [S-conv §1.2]

**File shape.** A `.md` file is the frontmatter block (canonical YAML from the `frontmatter` map, §10.4) followed by the body.
- The title is the doc's name, carried by the filename projection, and is never written into the body.
- Import never lifts an H1 into the title, so both of moss's H1 rules are bypassed.
- A doc created from a file takes its title from the file stem. [R3; P:Notes "H1 is content"; S-gd §7.5]
- **Moss interchange** is a separate, explicit path (migrating a moss vault in, or exporting for moss). Moss saves the title as a leading `# Title` line and strips it on import, so this path maps that line to and from `Y.Text('title')` and carries the comments sidecar. The default import and export never lift or write a title line. [S-ren §0.2]

**Fixes and runtime rules.**
- Formulas get deterministic ids on import, so the client, the DO and the CLI agree. [S-conv B9]
- Moss's silent line loss on rejected IMAGE and TABLE lines is fixed by returning `false`. This is a deviation with a regression fixture. [S-conv §1.2; P:Tech]
- The converter closure uses `@lexical/code-core`. A one-line `prism-global-install` precedes any code-prism import in a server entry. [S-conv B4; L§4.1]
- Server bindings pass a no-op `syncCursorPositionsFn` and register no mutation listeners. [S-conv B8]

**Gates** (remote CI). [S-conv §5]
- L1: per-family fixtures in Node without a DOM (goldens and a fixpoint).
- L2: a workerd import smoke plus 2 MB CPU timing.
- L3: parity against moss's pristine pipeline at the pin.
- L4: replication A → Y.Doc → B → server export, plus a wire scan.
- L5: journeys G1–G3.
- Plus the negative controls in S-conv §5.6.

## 13. Comments and suggestions as CRDT data (comments resolved by docs/design/comments.md, T4.0; suggestions by T5.0)

[P:Meaning; P:Tech; L§4.11–4.12; S-conv §3; S-gd §6.1–6.2]

### Comments

- **Data.** `Y.Map('comments')` holds JSON records only: `c:<id>` threads `{text` (moss's mention encoding), `author` (server principal id), `createdAt`/`updatedAt` (seconds at the moss boundary), `seq` (the DocDO's write order, which orders records within one second), `source, parentId, imageUrls, resolvedAt, resolvedBy, reactions {emoji → principalIds}}`, and `a:<id>` anchors `{kind, start, end` (base64 RelativePositions on the first and last unit), `status anchored|orphaned, quote, lost?}`.
- **Only the DocDO writes the map,** through `writeComments`, under a reserved Yjs client id R persisted in `meta.commentsClient`.
  - Clients call REST. The DO checks role ≥ commenter, takes authorship from the server principal, writes under `COMMENT_ORIGIN`, and returns the root author so the Worker can write notifications.
  - Commenters never get CRDT write access. Gate 2b (§5.1) refuses any client frame with an R struct, a reference to R, a string parent outside the client roots, or a delete of a live R item, which by induction over Yjs's integrate keeps every item in `comments` R's. [S-gd §12 option a; T4.0]
- **Anchors** are positions, never searches. A frame-scoped engine (`packages/core/src/anchor-frame.ts`) runs pre-GC in `afterTransaction`, only for comments whose endpoint the frame deletes or whose lost place a new item names. It shrinks a comment to its surviving characters, re-mints it onto text the same frame inserted between the same survivors when that text reads the same (format splits, Enter, joins), or orphans it with its lost place, and reattaches an orphan only when live items inside that place read exactly as the lost passage did (undo, redo). A comment never jumps (PRODUCT restart ruling 18). The quote is searched, with glyphdown's thresholds (0.8 context, 8-character minimum), only once, at create or import, for an anchor that never had positions. Clients replay offline writes under a frame discipline that never merges a deleting update with another's inserts. [S-conv §3.2; S-gd §6.1; T4.0]
- **Paint is derived, with zero tree mutation:** CSS Custom Highlight ranges plus per-comment geometry for the gutter and popover.
  - An adapter answers moss's 8 tree queries.
  - `CREATE_COMMENT_COMMAND` is the single write seam.
  - No MarkNode or `__commentIds` ever enters the synced tree, so typing after a comment cannot lose keystrokes. [L§4.3 B24]
- **Converter.** On import, `%%m:` markers plus the sidecar become anchors. Export is clean by construction. An optional moss interchange export (markers plus `comments.json`) supports migration back.

### Suggestions

Designed in [docs/design/suggestions.md](design/suggestions.md) (T5.0, after a design panel), which wins where this summary is shorter. PRODUCT restart rulings 16 and 17. [S-gd §6.2; L§4.12]

- **A suggester never writes the body** (`root`, `registers`, `title`, `frontmatter`). Its doc-changing frames are refused by role before apply (§5.1 step 2). Pending suggestions live beside the body, not in it; this departs from glyphdown, whose inserts enter the text (DEVIATIONS 29).
- **Records.** `Y.Map('suggestions')` maps id → `{meta, ops, parts}`, written only by the DocDO under `server-suggestions`; client frames that touch it are refused for every role (SP7). `meta` is JSON (author, status open|accepted|rejected|withdrawn, the leased Yjs client ids, outdated or broken badges). `ops` are the V1 updates the author's fork produced, stored verbatim. `parts` are `delete` parts naming exact live body item ids, with a display quote.
- **Ingest is bookkeeping, O(frame).** `suggest-lease` hands out client ids absent from the body and from every other lease. `suggest-ops` checks with `parseUpdateMeta` that every client is leased to the author and bound to the record, with no clock gap, plus caps and a registry check on `__type` values; then one server transaction appends the update. `suggest-delete` checks every target is a live body item no lease wrote. A frame for an accepted record opens a continuation record; a rejected or withdrawn one answers `record-closed`.
- **Live suggest mode** is a toggle in moss's floating toolbar; a role-locked suggester sees a "Suggesting" chip instead. [L§1.3] The pane binds a real moss editor to a fork F (the body plus the author's open records) under the active lease. Every F transaction whose origin is not one of the shim's own is forwarded as `suggest-ops`; explicit deletes over body items become delete parts painted as a strike. Nothing a suggester types is refused except on a `record-closed` race or a cap, and then the unsaved text is offered back. Title and Properties are read-only.
- **Accept** (editor and above, REST, rate-limited) hydrates a mirror, applies the record's ops and parts in one transaction, and lands the mirror's diff under `suggest-accept` only if every gate passes: G0 the previewed record, G1 nothing parked, G2 only leased clients, G3 only `root` and `registers`, G4 no register aliasing, G5 not outdated (removed items live, no foreign item inside a removed run, every inserted struct live), G6 the reviewer's projection-diff hash, G7 a headless bind, G8 the state cap. Otherwise 409 and nothing applies; an outdated or broken record is badged and its text can be copied.
- **Reject and withdraw** write only the record (status, and `ops` and `parts` cleared). Nobody can type inside a pending suggestion, so another person's words are never inside one (ruling 16).
- **Paint and review.** Review mode (the default for viewers and commenters, one click for everyone) binds a read-only editor to the composite of every valid open record and shows suggestions inline. Edit mode binds to the body and paints wedges, gutter bars, strikes, attribute dots and a hover preview. A Suggestions button beside moss's `CommentsMenuButton` lists glyphdown's cards in the moss DS, with Accept and Reject (editor and above) or Withdraw (the author). Moss's ActionsPanel stays the inert agent panel. [P:Agents; P intro]
- **Export** is the body, clean, with no pending suggestion; `?view=working` exports the composite. No marker enters any `.md`. Live suggestions notify, not just pushed ones.

## 14. History

[P:Meaning; L§4.13; S-gd §6.3]

- **Storage.** A DocDO table `versions(id, kind auto|named|restore-point, name, created_at, author_ids, title, full_title, frontmatter, markdown, lexical_json, payloads, comments, anchors | r2_key)`. A version's bytes count every field, the title included; content over 1.5 MB spills to R2 (a restore point is staged in chunked DocDO SQLite in the restore's turn and moved to R2 after, so a restore never waits on R2), and a version lists with at most 200 characters of its title. A spill whose row was never written or was pruned is swept until R2 confirms its delete.
- **Bounds.** Version storage is bounded per note by pruning, never by charging a person or a vault, and nothing about versions refuses an edit. In the write that adds an auto version or restore point, a note keeps at most `VERSION_AUTO_KEPT` (50) auto versions and `VERSION_RESTORE_POINTS_KEPT` (20) restore points, and at most `VERSION_HISTORY_BYTES_PER_NOTE` (4 × the state cap) of their bytes: past it the oldest auto versions go first, then restore points beyond the newest `VERSION_RESTORE_POINTS_PROTECTED` (3), so a restore always keeps its restore point. Named versions are never pruned; a note keeps at most `NAMED_VERSIONS_PER_NOTE` (50) and each person at most `NAMED_VERSIONS_PER_PERSON` (10) on it, refused 409 `note-version-limit` or `version-limit` (checked and inserted in one turn), and saves are rate-limited per person. Notes are bounded per acting user (T3.S3b), so total version storage is bounded too. A pruned spill is deleted from R2 by a sweep retried at the next version write or wake.
- **Triggers:**
  - the last disconnect, when the doc changed;
  - every push;
  - activity: 500 updates or 10 minutes since the last auto version, checked in `onSave` and after payload edits;
  - a named version on request, rate-limited;
  - a restore point before each restore and an auto version after.
- **Restore is an edit.** It runs `serverWrite` with an identity-preserving two-tier reconcile from the version's Lexical JSON. That is moss-collab's `tree-markdown` reconcile, re-derived on 0.48 (SP12).
  - Title and frontmatter restore by minimal diffs.
  - The result's export is verified against the target; on a mismatch the restore is refused with 409.
  - **Restore is three-way against its base** (ruling, 2026-10-07, M6 review). When Restore is opened, the client captures the state vectors of the note and of each payload it holds, an empty one included (one still loading is left out): the base, the state the restorer previewed. The server cuts the live state back to the base, reconciles the version onto that, and merges the diff into the live note. The version's content replaces what existed at the base; every insert made after it, by anyone (a peer's typing, an agent's write), stays where it was typed, in the body and in payload docs. A deletion made after the base stands for text the version does not hold; text the version holds is restored. Before anything applies, the server checks that the reconciled base exports as the version and that every insert made after the base is still visible in the result, and that every payload typed in after the base is still named by a block of the result, or refuses 409 `restore-unverified`. A missing base, one that leaves out a payload the note named at it, one older than `RESTORE_BASE_MAX_AGE_MS` (10 minutes), or one that is not a state of the doc is refused 409 `restore-base-stale`, asking the person to open Restore again. With nothing typed since the base, the result is the version exactly.
  - Anchors and concurrent peer inserts survive; a detached comment the version held anchored is re-anchored on its restored units when they read the same. The restore point is stored in the same turn, before the restore applies, or the restore is refused. Clients cannot undo a restore. [S-prior §8.3; L§4.13]
- **UI.** Moss has no history surface at the pin: `TimelinePopoutModal` is the agent action-timeline modal (`tab: ActionTabEntry`), and only `VersionHistoryEmptyState` exists. The History view is glyphdown's history page (`d.$docId.history.tsx`) rebuilt in the moss DS, opened from a History control inline in the top bar and occupying the editor pane, never floating. This corrects L§4.13's "port TimelinePopoutModal".
  - A version list with auto, named and restore-point badges.
  - View renders the version in an unbound read-only MarkdownEditor; Diff vs current uses glyphdown's diff library.
  - Restore asks through moss's ConfirmationDialog.
  - `VersionHistoryEmptyState`, from which a first named checkpoint can be saved.
  - A failed fetch shows an error, never an empty state. [L§4.13; L§1.3 honest states]

## 15. Search and links

- `notes.search` (including `searchTrashed`) and the FileLink typeahead call `GET /api/search`, which filters by `accessibleDocs` and can scope to a vault.
- Backlinks come from `GET /api/docs/:id/backlinks` and render in `LinksSection`.
- `[[X]]` resolves within the vault against the normalized title, then the filename stem. Unresolved links show the unresolved state. `getHeadings` comes from the DO export.

[R3; S-gd §6.4; L§1.3]

## 16. Assets, HTML, embeds

[P:Notes media; L§4.15; S-gd §6.5]

**Upload.** `POST /api/docs/:id/assets?filename=` takes a raw body and requires editor or above on the doc, a signed-in editor link included.
- Storage is content-addressed (`asset-blobs/sha256/<hash>`) with refcounts and versions. A name the doc's record or its folder already gives other bytes gets `-2`.
- Allowed types are exactly png, jpg, jpeg, gif, webp, svg, mp4, webm and mov. Anything else gets 415, and so do bytes that are not the type their name declares (a signature check per type; for SVG, an XML document whose root is `<svg>`), before any row or blob is written.
- Caps: 10 MB for images and 95 MB for video, through the Worker (SP9).

**References: a doc's media are its own record** (ruling, 2026-10-04). Access is granted per doc, so a read that resolved a note's media by filename in its folder let a doc-only grant reach other files there, through text, moves or copies; six T3.1 checks failed on it.
- Markdown keeps moss's relative form, `![alt](assets/<file>)`. The substituted `asset-url.ts` maps that to `/api/docs/:docId/assets/<file>`, with the share token appended.
- Each doc keeps a media record (`doc_media`, §6) mapping each `assets/<file>` it uses to the immutable bytes placed in it: an upload into this doc, a copy from a doc the copier can read (`POST /api/docs/:id/assets/copy`, moss's cross-note paste), or a duplicate, which takes the source's whole record. [S-ren §2.5] A copy or duplicate commits only while the caller still reads the live source, in the statement that writes it; a copy's `sourceShare`, the link its pasted asset URL carried, opens only the source, and the page's link only the target. [T3.B10]
- `GET /api/docs/:id/assets/<file>` resolves only through that doc's record, to that exact version, for any reader of the doc. It never looks a filename up in the doc's folder, so writing a filename into the note grants nothing, and no one, the folder's owner included, reads through a doc a file it was never given.
- A move changes nothing: the record goes with the doc, so a path never binds to a different file in the destination folder and references are never renamed. A duplicate keeps its names too.
- The folder `assets/` namespace (`assets`, unique `(folder_id, filename)`) only names uploaded versions collision-safely, to materialize export and sync (M7).

**Serving.**
- Every read, a `?version=` one included, is `private, no-cache` with ETag/304, so a browser revalidates each time and never shows one account's cached media to the next one signed in there. [T3.B10]
- HTTP Range (206) serves video.
- SVG gets `content-security-policy: sandbox` and `nosniff`. [L§4.15; L§4.17]
- Only a single file under `assets/` is uploaded media; moss desktop's derived files (`assets/.moss-cache/…`, `video-thumb-*`) and local paths stay unresolvable and read as desktop files. A web video poster is the clip's first frame. `GET /api/docs/:id/export` is the DocDO markdown for any reader.

**HTML and embeds.**
- **HTML blocks** render live in an iframe of the Worker's `/frame/html` document with `sandbox="allow-scripts"`, an opaque origin that takes the block HTML by postMessage (§4.1). A `data:` iframe would inherit the page's nonce CSP and never run the block's scripts (SP13).
- **Web embeds and pills** call `POST /api/unfurl`: SSRF-safe, oEmbed or OpenGraph, cached, throttled with 429.
- **The in-app browser** is a sandboxed iframe, with "open in new tab" as the fallback for sites that refuse framing.
- **YouTube** embeds by URL.
- **Pasting a remote image** runs an SSRF-safe fetch-and-store.

[R4; P:Notes; S-ren §0.13, §2.6]

## 17. CLI and daemon

[P:Agents; R9; S-gd §7; L§4.16]

**Package.** `packages/cli` builds the binary `moss-multi`, never `moss` (`~/.local/bin/moss` is moss desktop's launcher). It is glyphdown's command surface:
- login (device flow or `--key`), logout;
- list, vaults, cat (raw bytes, no trailing newline), new, add, url;
- mv (a title write);
- rm (trash; prints "moved to Trash — you can restore it for 30 days" and `{action:'trashed', restorable:true, retentionDays:30}`);
- clone, pull, push `[--suggest] [--force]`, sync `[--json]`;
- history, snapshot, comments, comment, suggestions, share.

Configuration lives in `~/.config/moss-multi/config.json` (mode 0600) and `MOSS_MULTI_API_KEY` / `MOSS_MULTI_SERVER`. `MOSS_MULTI_NO_OPEN=1` (and any CI environment) stops the CLI from opening a browser; it prints the sign-in URL instead, so QA and scripts never touch a person's own browser. Each workspace keeps `.moss-multi/<docId>/{meta.json, base.md}`. Exit codes: 0 clean, 1 other, 2 failed hunks, 3 degenerate. Doc references take an id, a URL or a unique title prefix (H-19); `url` prints `/d/<id>`, which opens the doc itself, not an empty workspace (H-10). [L§1.8; L§4.10]

**Client safety.** No CLI request follows a redirect (a 3xx is an error), so the key or session goes only to the configured server. Device sign-in opens a verification page only if it is http(s) on the server's own origin. Server text is escaped before it reaches a terminal, `--json` escapes control and bidi characters, and only `cat` writes raw bytes. The key is redacted from every output. Every local read or write passes one confinement check: inside the workspace's real path, no symbolic links, and moss's filename rules. The workspace is found from the working directory, never from a file's own directory.

**Push.** `POST /api/docs/:id/push {newText, baseHash, baseText?, suggest?}`:
1. Take a PrincipalDO rate token.
2. `DocDO.push` looks up the base (409 `base-missing` if absent) and runs glyphdown's pure three-way `computeMergedTarget`.
3. Refuse degenerate pushes (empty, or deleting more than 60% of the doc) whether or not the doc drifted, unless `--force`. A whole-doc wipe never lands through a fast path. [L§4.6 D-F3]
4. Land through the identity-preserving reconcile in one `serverWrite`. Untouched blocks keep their Yjs identity, and changed text nodes are edited word by word: a kept word keeps its items, a corrected word is edited by its letters, any other changed word is replaced whole.
5. Check the size cap on the simulated result (§5.1) and return failed hunks.

CRLF becomes LF at the boundary. [P:Tech; S-prior §8.2–8.3]

**Sync** follows glyphdown's tracked-file classification.
- An untracked `.md` becomes a new doc titled from its file stem, and the local file is renamed to the filename projection.
- An adopted file is tracked right after create, against the created revision's export (`content` in the `POST /api/docs` answer), so a later server edit reaches it through the normal three-way pass and a retry never makes a second doc.
- Server filename changes rename local files.
- Deletes never propagate. [R9]
- **Scope.** A workspace may hold `.moss-multi/scope.json` (`init --scope` writes it): `allow` (note folders, files or path globs), `follow` (entry notes whose links, moss wiki links by title or note id and relative markdown links, reach other notes, `depth` hops out, default 1, re-read every pass) and `deny` (paths or globs never synced, winning over both). Patterns compare as targets resolve: NFC, and without case only on a volume that folds case. A moss note is its folder, so a pattern matching the folder or one above it matches the note. Only `allow` authorizes an upload (adopting a note, pushing its edits, sending its media): a note only `follow` reaches is download only, since a link may have come in a pull, and is reported as `follow-only`. `moss-multi scope confirm`, the one place uploads widen, reads the local files and lists every note follow reaches that allow does not cover (path, title, the notes linking to it, and a mark when a reaching link is also in that note's synced base, so it may have come from the server); it appends them to `allow` as exact paths only on a yes at an interactive prompt, or, without a terminal, `--yes <path>...` naming exactly the paths to add (`--yes` alone is refused). `sync` and `watch` never confirm. An allowed moss note sends the media in its own folder; media in a folder plain notes share is sent only when allow covers the file. Sync, pull, push and add touch only in-scope notes: an out-of-scope file is never read for upload, adopted or written, `--json` counts such files as one `out-of-scope` record, a tracked note that leaves scope stops syncing and keeps its doc, and a server rename onto a name outside the scope (or one that changes whether the note uploads) is not followed. A file inside a workspace with its own scope file, nested below the one the working directory selects (or below an unscoped folder), belongs to that workspace: `add`, `pull` and `push` refuse it, and `sync` and `watch` neither read nor write it even when they tracked it before the nested scope existed, so a command run from outside a vault cannot bypass its scope. Link syntax inside code, a moss title line and frontmatter are not links, and a denied file inside an in-scope note's folder (its assets, comments.json) is not sent. A scope file sync cannot read exactly (bad JSON, an unknown key) stops the pass before any request. Without the file every `.md` is in scope.

**Daemon.** `moss-multi watch [dir]` runs the same loop on debounced filesystem events and a 60 s idle tick. It respects `retry-after`, uses REST only, and holds no sockets. [R9; S-gd §7.5]

**Attribution.** Pushes carry the agent principal as their origin, and the DocDO adds Bot-badged presence. [P:Agents]

## 18. Security defaults

- **Secrets.** Fail closed on a weak or missing secret. Test hooks are refused on non-loopback origins. `.dev.vars` never ships, and secrets are set with `wrangler secret put`. [L§4.9; L§4.17]
- **OAuth.** Providers are registered and rendered only when configured; none are. [P:People]
- **Trust boundary.** Client `x-moss-*` and `x-partykit-*` headers are stripped by prefix. Only the `doc-d-o` party is reachable. Internal DO calls are RPC. [S-gd §1.3; S-prior §7.6]
- **Cross-origin cookies.** The browser attaches the session cookie to every request for the host, and a same-site page (another port on 127.0.0.1, a sibling subdomain) gets past SameSite=Lax. One gate (`worker/origin-gate.ts`): when the principal came from a cookie, a socket upgrade (`/parties`, `/api/workspace/ws`) or an unsafe `/api/*` method must carry Origin equal to `BETTER_AUTH_URL`'s, else REST gets 403 and the socket closes 4401 after the upgrade, before any doc lookup. Bearer tokens, agent keys and a share token alone are never ambient and pass; reads are not gated. better-auth checks `/api/auth/*` itself. [T0.12]
- **Framing by other sites.** `MOSS_FRAME_ANCESTORS` (a Worker secret, from `PILOT_FRAME_ANCESTORS` on the pilot) lists at most 10 exact origins, https unless loopback, with no path, wildcard or keyword. The Worker refuses to serve a value it cannot read exactly, as it does a weak secret (`auth/config.ts`); the deploy preflight refuses it first. Empty, the default, is the behavior before the setting existed: `frame-ancestors 'self'`, the same cookies and no `/api/frame-check`. Set, `frame-ancestors` adds those origins, and a framed page gets its own session cookie (§7, framed sessions). The app's Lax cookie is never set, read or renamed for a framed request, so a person signed in in a tab of their own stays signed in, with one cookie. Threats:
  - *Clickjacking from an unlisted site.* `frame-ancestors` is checked against every ancestor, so an unlisted page cannot frame the app, nor a listed page that it frames itself. Only HTML documents carry the policy, and `/api` never answers HTML.
  - *Login CSRF.* Every unsafe `/api/auth/*` request must carry `BETTER_AUTH_URL`'s Origin before anything is counted (`auth/route.ts`), framed or not. The page in the frame is the app's own origin, so its sign-in passes; the embedding page's own scripts cannot send that Origin, and `moss-frame` is a custom header, which no other origin can add without a CORS preflight the app never answers. So no other site can sign a visitor into an account it chose, in a frame or anywhere.
  - *Socket hijack and cross-site writes.* A framed session is a cookie principal (`credential: 'cookie'`), so the origin gate above applies unchanged: a socket or an unsafe request carrying the frame cookie from the embedding page, from a nested frame or from an HTML block (Origin `null`) is refused. Only the framed app, whose Origin is its own, passes. SameSite=None would also let other pages in the partition send the cookie on blind GETs (an `<img>` probing whether a note or asset opens, or a GET with a side effect), so the Worker reads the frame cookie only on the app's own requests and on page loads outside `/api` (§7, framed sessions); every browser that keeps a partitioned cookie sends that fetch metadata (Chrome 76, Firefox 90, Safari 16.4 [MDN: Sec-Fetch-Site]). `/api/frame-check` sets its probe only for the app's own request.
  - *Leakage to nested frames.* The cookie is HttpOnly and host-only, so no script, embed or other origin's frame ever reads it. HTML blocks run in `/frame/html`, an opaque origin with `sandbox allow-scripts`; inside a framed app the frame cookie rides along on their requests to the app, which find no session in it, as above. Partitioned confines the cookie to the embedding site's partition (Chrome also keys on a cross-site ancestor bit), so another site never sees it, and the app's own tab never does either.
  - *Browsers.* The frame needs third-party partitioned cookies. Chrome has supported `Partitioned` (CHIPS) since 114 and keeps third-party cookies on by default, with the cross-site ancestor bit since 128 [Chrome: privacysandbox.google.com/overview/status; Chrome 128 release notes]. Firefox shipped it in 131, took it out in 132, and has had it again since 141; Total Cookie Protection already partitions third-party cookies by default [MDN: Firefox 131 notes, Partitioned cookies]. Safari shipped CHIPS in 18.4, removed it in 18.5, and shipped it again in 26.2; between those versions, and wherever a person blocks all cookies, it keeps none in the frame [WebKit: Safari 18.4 and 26.2 feature posts]. So the framed login card first asks `/api/frame-check`, which sets a 60-second partitioned probe cookie and says whether it came back; when it did not, the card offers "Open Moss in a new tab" instead of a sign-in that cannot stick. That tab is the app's own, with its Lax cookie. The j07-frame journey runs the whole framed flow in Chromium; CI's Linux WebKit keeps no cookie in the frame, so there it checks the offer and runs the same flow in the tab it opens. OAuth providers refuse to be framed, so in a frame the card offers a provider's sign-in as a link to a tab of the app's own (§7). Save as PDF in a frame loads `/pdf-export` in a hidden frame of the page instead of a new tab, which would hold none of the frame's session, so the note's media loads on that session. The list of origins is not secret: every page's `frame-ancestors` header names it.
- **Disclosure.** The 404 for missing, inaccessible, trashed, revoked or forged docs is byte-identical, and member emails go to owners only. [L§1.6; S-gd §5.3]
- **Share tokens** are threaded through every doc, asset, list, metadata and socket path. The link role is a ceiling, and anonymous access is capped at viewer. [L§4.10]
- **Revocation** goes through one kick path, persisted in the DocDO before the request returns. Sign-out severs every socket of the session. [§8; L§4.9]
- **Refusals are loud:** a unicast reason, then a close code, and the client resyncs. The ingress gate is role-aware. [P:Tech]
- **Limits:** every `/api` and `/api/auth` request body is capped before any handler reads it at 1 MiB of JSON, past which the Worker answers 413 (`worker/route.ts`, T8.3a); a note create and a push (`CREATE_BODY_MAX_BYTES`, about 24 MiB), media uploads (§16) and version restores (§14) cap their own bodies and read them only after auth, access and the rate token. 1.02 million characters of text per note, a structure guard of 165,000 structs and a storage bound derived from both (§5.1), 50 connections per doc, 300 writes per 5 s per connection (overflow closes 4420 and discards nothing), 8 KB of awareness, 60 pushes per minute per identity, 60 new notes per minute and 2,000 per day per acting user and 10,000 live notes per creator (§5.2), invites 20 per hour per inviter, and the sign-in, sign-up and device-code limits (§7). [P:Tech; S-gd §5.3]
- **Every route that adds rows per call is bounded** (`packages/protocol/src/limits.ts`), so one account cannot grow D1, R2 or the DO count without limit: notes as above; folders and vaults 1,000 a day per creator; agent keys 50 a day per person; share links 50 a day per person; feedback 20 a day per person; invites 20 an hour per inviter; media uploads and copies 60 a minute per identity (and per link and address) within a 2 GB media quota per vault; grants name only existing accounts and agents; renames 60 a minute per principal; unfurls and remote images 30 a minute per identity; doc content 1.02 million characters per note (with the structure guard and the stored-byte bound, A§5.1) and 300 writes per 5 s per socket. Revoked keys and links count toward their day. Each bound is charged to the acting person (an agent to its owner) through an index, so filling one never blocks anyone else. [T3.S3b]
- **Awareness identity** is stamped and validated by the server, so the Bot badge and chips cannot be spoofed. [S-gd §2.10.8]
- **SSRF** (unfurl, remote images): manual redirects re-checked on every hop (at most 5), A/AAAA vetting through DoH, private, loopback, link-local, CGNAT, ULA and obfuscated IPv4 addresses rejected, HTTPS only, fail closed, 429 throttle. [L§4.17]
- **User HTML** runs only in opaque-origin sandboxed iframes, never with `allow-same-origin` on `srcdoc` or `data:`. SVG is served with a sandbox CSP and HTML assets don't exist. [L§4.17; S-gd §6.6]
- **Agent keys** are stored as sha256 hashes. Revoking a key closes its sockets. [L§1.6 D-G7]
- **Sign-out** posts a JSON `{}` body, and polling and subscriptions stop synchronously. [L§4.9; L§4.6]
- **Transient backend failures** degrade in place and never bounce a signed-in user to `/login`. [R10]
- **Test data** uses `@example.invalid` principals only; the owner's account is never touched. [R8; L§4.20]

## 19. DOM contract and test hooks

**The DOM contract.** These attributes ship in production builds, because the deployed build strips automation globals. Names and value unions live in one module, `packages/protocol/src/dom-contract.ts`, imported by the product, by `e2e/lib` and by the QA prelude. A rename breaks typecheck instead of a run. [L§4.19; L§4.20; S-test §3.4]

| Attribute | On | Values and rule |
|---|---|---|
| `meta[name=moss-build]`, `html[data-client-build]` | head, html | `commit:hash`; must equal `/api/version` on every navigation |
| `data-app-state` | html | `booting`, `ready`, `degraded` (ruling 10) |
| `data-editor-pane` + `data-doc-id` | each pane root | the doc id |
| `data-doc-state` | pane | `binding`, `retrying` (first-sync deadline passed), `live`, `offline`, `terminal`. `live` only after first sync **and** an editable root, set in one effect |
| `data-title-binding`, `data-body-binding` | title field, body root | `unbound`, `live`, `readonly`, `terminal`. While not `live`, the element is non-focusable, and so is everything in it except, in a `readonly` body, a `data-comment-entry` |
| `data-comment-entry` | a block header's Add comment (code, chart, canvas, media; vendor seam) | the commenter's block entry point |
| `data-editor-generation` | body root | +1 on every Lexical editor creation (remount detector) |
| `data-sync-unacked` | pane | `0` or `1` (§10.6) |
| `data-notice-band` | reserved band below each pane’s top bar | input-refusal notices |
| `data-connection-banner` | connection notice | `offline`, `retrying`, `halted`, or the terminal reason |
| `data-connection-cue` | pending-write cue in the bottom region | `pending`, `settled` |
| `data-connection` | connection indicator | `online`, `reconnecting`, `offline` |
| `data-unsent-device` | connection indicator | `kept` (unacked edits outlive the tab, §10.6) or `window` |
| `data-unsent-handback` | an entry of Recover unsaved text | why words kept on the device were offered back: `deleted`, `revoked`, `full`, `outdated`, `unresolved`, `suggestion` |
| `data-terminal-reason` | pane | `deleted`, `revoked`, `session-ended`, `unavailable`, `conn-limit` (S-test's `suggest-policy` is not terminal; it is a 4409 resync) |
| `data-role` | pane | the effective role |
| `data-presence-pile` > `data-presence-chip[data-client-id][data-principal-id][data-presence-color][data-self]` | top bar | zero chips when no other client is present |
| `data-remote-caret`, `data-remote-selection`, `data-remote-label` (each with `data-principal-id`) | cursor overlay | one color getter for chips and carets |
| `data-collab-chrome` | every web-added control | must sit inside `[data-top-bar]` or the notes-panel header |
| `data-editor-canvas` | scrollable editor region | target of the floating-chrome detector |
| `data-overlay-surface` | DS menu, dialog, popover and sheet primitives (vendor seam), and the phone notes overlay | the detector's allowlist |
| `data-input-refusal` | the single refusal announcer, a visible live region in the reserved notice band | the refusal text |
| `data-sidebar-row` + `data-doc-id` + `data-active` | notes-list rows | |
| `data-sidebar-section="shared"` | the notes panel's Shared section | |

**Test hooks.** Two hooks exist, and only when all four conditions hold: `MOSS_TEST_HOOKS=1`, a loopback request origin, a loopback `BETTER_AUTH_URL`, and an `x-moss-test-hook` header equal to the per-run secret. Otherwise they return the unknown-route 404.
- `GET /__test/docs/:id/instance` calls `probeInstance`.
- `POST /__test/docs/:id/reset` calls `ctx.abort()`.
- `POST /__test/docs/:id/reset?at=<step>` arms a reset at a named heavy step of the note's server (`none` disarms) and answers how many it made.

Content is never seeded through hooks. [S-test §3.7; R7] Hooks never exist on staging, so the owner-only `GET /api/docs/:id/instance` returns the same probe in every environment; wake can then be proven on real Cloudflare (SP14). It reads nothing from the doc.

## 20. Verification architecture

S-test is the detailed design of record, but where it disagrees with this file or BUILDPLAN, they win. Known corrections: the frame scan's forbidden keys are §10.9's list (S-test §3.8's `__result`, `__stale` and `__name` would fail a correct build), and `__result` and `__name` are positive controls; `data-terminal-reason` values are §19's, held in `dom-contract.ts`; journey milestones follow BUILDPLAN.

- **CI, on ubuntu.**
  - `plan` decides the lanes.
  - `checks`: typecheck, lint (including the `HISTORIC_TAG` ban), unit tests, converter L1–L4, schema DDL, vendor drift and re-extraction, the dependency rule, Tailwind coverage, and `trace.mjs` (every BUILDPLAN trace row has a tagged leg by its milestone). A checks-only dispatch lane takes about 5 min.
  - `build`: one vite build with provenance.
  - `e2e[chromium, webkit]`: run under `wrangler dev --local` on those exact bytes, sharded by journey group with one stack per shard. `@slow` legs (60 s holds, soaks, idles) run at milestone gates and nightly.
  - `oracle` and `parity`, then `ci-ok`.
  - Separately: a `red-proof` dispatch, which overlays `packages/protocol/src/dom-contract.ts` with `e2e/` so tests naming new readiness attributes compile on the base, plus a nightly soak and calibration. [S-test §2; R6]
- **Budget.** Task iterations dispatch Chromium-only grep runs; checkers reuse the implementer's green run for the same head SHA and dispatch only WebKit and changed timing legs; the full suite in both engines runs at milestone gates. BUILDPLAN Spending holds the per-task numbers.
- **One living Playwright suite** (`e2e/journeys/jNN-*.spec.ts`).
  - It checks 9 global invariants on every actor of every test, and selftest fixtures prove each detector can fail.
  - Every journey uses at least 2 distinct per-run principals, and user actions go through the UI only.
  - Real severs use `routeWebSocket` and SIGSTOP. Hibernation is induced and then proven by an instance-id change. [S-test §3; L§7.1 #11–13]
- **Local work.** `scripts/stack.mjs` is the same launcher CI uses. It allows at most 5 stacks machine-wide (`MOSS_MAX_STACKS` overrides), reaps orphans, refuses translated Node, and records host state (a bb dev stack or Nightly running, load) with each run so local deaths are classed as infrastructure. `scripts/qa.mjs` drives bb Browser Automation (local headless Chrome for Testing) with per-principal contexts and 2× PNGs. The checker's pass is a change's one browser QA pass. No tests ever run locally. [S-test §4; owner rule; L§5.1]
- **Parity.**
  - The Ladle oracle is built in CI from moss@pin, with the `main.tsx` Prism and font preamble added. The shell stories are `app--default` and `app--empty-notes`; with no deploy key (OA1) it is built from `moss-vendor.mjs pristine` (§22). Capturing it on CI's ubuntu Chromium changes L§1.1's owner-gated capture baseline, so it is put to the owner at the M0 hand-off.
  - A target passes with a pixel diff of at most 0.05%, a largest blob of at most 16 px², and the diff image read.
  - Targets grow with each milestone to every moss surface a seam changes and a story covers: the shell (M0), the top bar with peers present and the new note (M1), the trash view (M2), Settings (M3), the comment gutter and popover (M4). Only the web chrome's own rects are masked, never the whole slot, so displaced moss chrome still fails.
  - Node families use computed-style parity against an oracle-only Ladle story that renders the family corpus in pristine moss's MarkdownEditor, built in CI. No moss desktop is launched. [S-test §5; L§4.19]
- **Surfaces moss lacks** (login, share dialog, presence, connection pill and banner, bell, vault switcher, history, suggestions) are judged against glyphdown@faf98d0 rendered with moss styling. T0.11 captures 2× light and dark reference shots once; each such task's checker reads a glyphdown | ours | neighbouring-moss triptych, and the critic gets the reference index. [L§1.1 visual bar; L§1.11 gameable gates; L§5.2]

## 21. Deploy (canary from M1, full suite at M8)

- **Target.** Staging only, on the owner's personal Cloudflare account; run `wrangler whoami` first. A canary deploy runs at M1 exit and every milestone after, because only staging surfaced era 2's unstyled build, OAuth 500 and stale chunks. [R15; L§5.4; L§3 era 2]
- **Permanent names**, never renamed, because DO storage is bound to the Worker name: Worker `moss-multi-staging`, D1 `moss-multi-staging`, R2 `moss-multi-staging-assets`. DO migration `v1 new_sqlite_classes: [DocDO, PrincipalDO, SearchDO]`.
- **Build.** `env.staging` in `wrangler.jsonc`; build with `CLOUDFLARE_ENV=staging`, because a bare build bakes in the wrong bindings. [L§4.18]
- **Workflow.** `deploy-staging` deploys the exact `dist` the suite tested, then asserts that staging `/api/version.bundleHash` matches. Test hooks must return 404 on staging. Production stays undecided.
- **Test data.** A fixed pool of `@example.invalid` principals and docs is reused across runs, with a request budget per run, because soft-deleted DOs never reclaim storage. [L§4.7; L§8 Q12] [S-test §2.11]

## 22. Spikes and open items

| Id | Question | Task | Default if it fails |
|---|---|---|---|
| SP1 | Do React 19.3.0, Start 1.168.32, Vite 8.1.5, plugin-react 6.0.2 and Tailwind 3 build the vendored renderer, with moss aliases resolving in the client environment? | T0.3, T0.5a | Use `enforce:'pre'` resolve transforms. If Start rejects 19.3, pin React 19.2.8 after a moss typecheck, and record that in METHOD.md. |
| SP2 | Does the extracted converter load and run in workerd? Measure Worker upload size, cold start, peak heap (a 128 MB isolate holds the live doc, the mirror and a headless tree) and CPU at 2 MB, and the worst state-to-markdown ratio `r` that sets `STATE_CAP` (§5.1). | T0.6 | Fix the import graph, never twin nodes. If CPU or heap exceeds budget, move export off the request path (cached per state) and release the mirror after each `serverWrite`. |
| SP3 | Does the V1 binding round-trip through a real DocDO over a real WebSocket: seed, sync, edit, restart, reopen? | T0.7, T0.8 | Diagnose with instrumentation. The fresh-doc-per-mount rule stays. |
| SP4 | What is workerd's idle-eviction time? Do sockets survive `ctx.abort()`? | T1.7 | `IDLE_MS = max(95 s, 1.2 × measured)`. Fail loudly above 150 s. |
| SP5 | At 0.48, does two-tab concurrent typing cascade (#343 or markdown-shortcut follow-ups)? Does a pane rerender reconnect? (StrictMode double effects don't run in production builds; unstable provider-effect dependencies do.) | T0.8, T1.6 | Add a tagged-update latch in the vendored plugin only if proven; pin the effect dependencies in seam (c). |
| SP6 | What does per-frame awareness validation cost in the DocDO? | T1.5 | Validate only identity changes; cache the per-client verdict. |
| SP7 | Can an update be classified by the root types it touches without applying it (comment and suggestion map write protection)? **Not needed for comments (T4.0): six review rounds broke every classifier that predicted Yjs placement; comments are protected by a reserved writer id checked per struct (A§13). T5.0 decides suggestions.** | T4.0 | Apply to the mirror doc and read `changedParentTypes`. |
| SP8 | Registers for decorator payloads: a stable `__regId`, the host view wrapper, the undo scope, converter getters, and later the CLI merge and vetting. | T1.9, T3.3 | No pre-booked loss. If a payload cannot take a register, ask the owner with the data loss stated plainly. |
| SP9 | Can video upload through the Worker under the body limit, with R2 Range reads? | T3.1 | Presigned R2 upload with a server-side finalize. |
| SP10 | Comment paint: the CSS Custom Highlight API in WebKit, and geometry for moss's gutter and popover. **Yes (T4.0): background, overlap and underline paint with zero DOM mutations in Chromium and Linux WebKit; Range rects and a caret hit-test serve the gutter and pointer.** | T4.0 | A pointer-transparent overlay with stable per-comment elements. |
| SP11 | Suggester vetting on a mirror for tree deltas, with structural ops (checkbox, table row, list indent) as suggestion parts. **Answered (T5.0, after a design panel): no per-frame vetting. A suggester types into a private fork; its transactions are stored as records and never applied to the body until an editor accepts; accept is gated on the applied mirror transaction (docs/design/suggestions.md §4). No operation is refused.** | T5.0 | Ask the owner with options before refusing any structural op in suggest mode. |
| SP12 | Port the identity-preserving reconcile to 0.48: restore, then push. | T6.1 | Block-level landing with verify-or-refuse (409), never a silent rebuild. |
| SP13 | Does a `data:` iframe inherit the page CSP in Chromium and WebKit, blocking moss-html scripts? **Yes in Chromium (T0.5a), so the default applies: `/frame/html`.** | T0.5a | Serve HTML blocks from a dedicated route whose response carries `content-security-policy: sandbox allow-scripts`, still opaque-origin. |
| SP14 | How does hibernation behave on real Cloudflare (about 10 s idle with hibernatable sockets, wakes re-sending step 1, per-wake state rebuild)? | T1.10 | Treat every staging difference from workerd as a product defect in the wake path; keep j04's staging legs in the canary. |
| SP15 | Does Linux WebKit navigate history on a bare Backspace, so the j02 leg can fail on the CI engine? | T0.9a | Run that leg on a macOS runner at milestone gates. |
| OA1 | **Owner action.** A read-only deploy key on brsbl/moss, so CI can build the Ladle oracle. | T0.5a | Build the oracle from vendored pristine files plus moss's stories and `.ladle` (moss-vendor `pristine`), with a non-frozen install recorded. |
| OA2 | **Owner action, before T0.1.** An Actions budget for this private repo of about 3,000 billable minutes a month (BUILDPLAN Spending). | T0.1 | None. Without it, work pauses and is reported; gates are never silently degraded. |
| OA3 | **Owner action, before T1.10.** A Cloudflare API token for Actions; R2 enabled once in the dashboard (error 10042); one "Allow" click for `wrangler login`. Expect an 8-minute first TLS certificate. | T1.10 | The canary waits; local legs continue. [L§5.4] |

## 23. Deviations at start (registry: docs/DEVIATIONS.md)

| # | Deviation from moss@pin | Authority |
|---|---|---|
| 1 | "+ Note" focuses the title after bind; the pin focuses the body | R2 |
| 2 | The title is a CRDT name projected to the filename. The H1 is body content; import never lifts it, and `.md` has no title line | R3; P:Notes |
| 3 | Hidden native-only affordances (§9 registry) | P:Agents |
| 4 | ⌘N and ⌘T chips and `/emoji` hidden; browsers reserve the shortcuts and there is no emoji API | P:Agents ("cannot work → hidden") |
| 5 | Image alt text is edited from a web image context menu instead of the native Edit menu | P:Notes "web-adapted equivalents" |
| 6 | Per-viewer layout lives in localStorage; tab-width resize is no longer undoable | R11; owner confirmation at M0 hand-off |
| 7 | New Window opens a tab; PDF uses browser print; the in-app browser is a sandboxed iframe whose back, forward and find are hidden (§9) | R4 |
| 8 | Converter line-loss fix (rejected image and table lines no longer vanish) | P:Tech "never silently discarded"; owner confirmation at M0 hand-off |
| 9 | Formula recompute and wiki-link resolution are per-viewer overlays, not synced writes | P:Collab; S-conv §4.3; owner confirmation at M0 hand-off |
| 10 | The floating toolbar hides while the editor is unfocused (T1.6); the sidebar Trash button accepts a dropped note (T2.3) | L§1.3 (owner, 07-29) |
| 11 | Below 640 px the notes panel overlays the canvas and the chrome row yields in order | P:Viewports Tier A; L§1.9 |
| 12 | Split navigation never shows one doc in both panes (moss's own rule, made total) | P:Collab one binding per doc; §10.1; owner confirmation at M0 hand-off |

A new deviation needs an owner ruling; rows marked "owner confirmation" were made under delegation and go to the owner in one batched list at the M0 hand-off. [L§1.3 ruling 13]
