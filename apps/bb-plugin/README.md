# Moss Next for bb

Moss Next is moss-multi's web client running inside [bb](https://getbb.app) as a plugin: the same app as the web site,
built for bb's address, on the computer and the phone. bb's bar shows only "Moss Next"; Moss's own toolbar and panels
are the page.

## Build and install

One command builds the client and packages the plugin from one commit:

```sh
pnpm build:bb-plugin --out <empty folder outside the repository>
bb plugin install path:<that folder>
bb plugin config moss-next set siteUrl https://<your Moss site>
```

The build refuses a working tree with uncommitted changes (`--allow-dirty` overrides it for local testing). The site's
address is the plugin's only setting and lives in bb, never in the repository.

## How it works

- `client/` and `client.json`: the web client built with `MOSS_HOST=bb-plugin` (`apps/web/src/host/platform/bb-plugin.ts`)
  and every file's SHA-256, the commit and the client protocol it speaks.
- `src/server/`: the plugin's routes on bb (see `index.ts`). bb matches plugin routes by exact path, so the app's
  own path rides in `?p=`: the page is `/m?p=/d/<id>`, its API calls go to `/m-api?p=/api/...`.
- `src/app/app.tsx`: one entry in bb's navigation that frames the page.

If the Moss site has moved past the plugin's client protocol, the page says Moss Next needs an update; it never reloads
in a loop.

## Security

Every request but the pinned build's files must come from bb's owner. What else holds:

- **The session never reaches the browser.** The plugin signs in to the Moss site for the page and keeps the site's
  cookies (or a device sign-in's token) in its own storage on the bb server. Answers to the page carry no
  `Set-Cookie`, and token fields are removed from sign-in and session answers (`forward.ts`).
- **Requests are tied to the Moss page.** The plugin mints a page key only when bb's owner opens the page as a page
  or frame (never for a script's fetch), and every API call and socket ticket must carry it. A note's pictures, which
  load as elements and can't carry a header, are admitted without it only when the browser says they are a same-origin
  image, video or audio load (`guard.ts`).
- **Sockets need single-use tickets.** bb doesn't say who opened a plugin socket, so the page first asks for a ticket
  (page key required), good for one socket, to one path, for 20 seconds (`keys.ts`).
- **Cross-site requests are refused**: any `Origin` other than bb's, `Origin: null` (an HTML block's sandboxed frame),
  and any `Sec-Fetch-Site` other than `same-origin`. Each refusal has a test (`guard.test.ts`).
- **Only the pinned build runs.** At startup every file is checked against `client.json`; a changed or extra file means
  the plugin serves nothing but a notice. Code is never loaded from the Moss site, and the HTML-block frame document
  comes from the pin too.
- **Strict content policy.** The page allows scripts only from bb's address with a per-load nonce, connections only to
  bb's address, and no plugins; every forwarded answer is sent with `sandbox; default-src 'none'`, so nothing the site
  returns can run on bb's address.
- **HTML blocks are sandboxed**: they run in the frame document as an opaque origin, with no access to the page, its
  storage or the session, and their requests are refused.
- **Logs and errors never carry the session**: a failure is logged as method and path only, without the query.
- **Unsent words are sealed to the account**, as on the web: encrypted in the browser with a key the Moss site derives
  for the signed-in account.

### What can't be protected

The plugin shares bb's address with bb itself and with every other plugin page. Anything that runs as a same-origin
page there (another plugin's page, or bb's own page if it were compromised) can open the Moss page in a frame and use
it as the owner would: read what it shows, act through it, and read its local storage, including the sealed bytes of
unsent words (not the key). The page key and tickets stop other pages' requests, not a page that drives the Moss page
itself. bb's plugins are full-trust code on the bb server too: a plugin can read this plugin's stored session. Install
only plugins you trust.
