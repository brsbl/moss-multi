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

The build refuses a working tree with uncommitted changes, and a package whose checkout changed while it was built.
`--allow-dirty` builds one anyway, marked as dirty, and the plugin refuses to serve it. The web app's own build in
`apps/web/dist` is set aside while the plugin's is made, and put back. The site's address is the plugin's only setting and lives in bb, never in the repository;
changing it signs Moss Next out.

## How it works

- `client/` and `client.json`: the web client built with `MOSS_HOST=bb-plugin` (`apps/web/src/host/platform/bb-plugin.ts`)
  and every file's SHA-256, the commit and the client protocol it speaks.
- `src/server/`: the plugin's routes on bb (see `index.ts`). bb matches plugin routes by exact path, so the app's
  own path rides in `?p=`: the page is `/m?p=/d/<id>`, its API calls go to `/m-api?p=/api/...`.
- `src/app/app.tsx`: one entry in bb's navigation that frames the page.
- Theme: with Moss's theme on System, the page follows bb's, not the device's. bb marks its page dark with a `dark`
  class on its `<html>`; the frame, on bb's own address, reads it at first paint and watches it
  (`apps/web/src/host/platform/bb-theme.ts`). Light or Dark chosen in Moss still win.

If the Moss site has moved past the plugin's client protocol, the page says Moss Next needs an update; it never reloads
in a loop.

## Known gaps

- A comment, reply or suggestion typed while offline is lost when she switches from Moss Next to a bb thread: bb
  removes the page's frame, with no warning. Note text is kept: each edit is also copied, sealed, to the device's
  storage as it is typed, so the next open sends it even when storing it had not finished. Drafts will be kept too,
  next.
- Google and GitHub sign-in wait for Moss's device sign-in; email sign-in works.

## Security

Every request but the pinned build's files must come from bb's owner. What else holds:

- **The session never reaches the browser.** The plugin signs in to the Moss site for the page and keeps the site's
  cookies (or a device sign-in's token) in its own storage on the bb server, with the site they came from: a changed
  site address drops them, and they are never sent anywhere else. Answers to the page carry no `Set-Cookie`, token
  fields are removed from sign-in and session answers, and nothing the session reads is cached (`no-store`).
- **Requests are tied to the Moss page.** The plugin mints a page key only when bb's owner opens the page as a page
  or frame (never for a script's fetch), and every API call and socket ticket must carry it. A note's pictures, which
  load as elements and can't carry a header, are admitted without it only when the browser says they are a same-origin
  image, video or audio load (`guard.ts`).
- **Signing out ends every page's key**, so each open page must load again. So does changing the site address,
  which also closes every open socket, before any call of an old page reaches the new site. A page whose key has ended is told so,
  and loads again once its unsent words are stored on the device (or asks first, as Reload does), showing her
  signed out, or signed in if she has signed back in.
- **Bounded work for the site**: auth answers are capped at 1 MB, a socket holds at most 8 MB waiting for the other
  side, and a request is given up once nothing has moved for a minute, so a slow upload of a large picture still
  finishes. The site's version check is given up after 10 seconds.
- **Sockets need single-use tickets.** bb doesn't say who opened a plugin socket, so the page first asks for a ticket
  (page key required), good for one socket, to one path, for 20 seconds (`keys.ts`).
- **Cross-site requests are refused**: any `Origin` other than bb's, `Origin: null` (an HTML block's sandboxed frame),
  and any `Sec-Fetch-Site` other than `same-origin`. Each refusal has a test (`guard.test.ts`).
- **Only the pinned build runs.** At startup every file is checked against `client.json`; a changed or extra file means
  the plugin serves nothing but a notice. Code is never loaded from the Moss site, and the HTML-block frame document
  comes from the pin too.
- **Strict content policy.** The page allows scripts and workers only from the pinned build's own path on bb's address
  (`…/moss-next/http/mc/`) or with a per-load nonce, connections only to bb's address, and no plugins; every forwarded answer is sent with `sandbox; default-src 'none'`, so nothing the site
  returns can run on bb's address.
- **HTML blocks are sandboxed**: they run in the frame document as an opaque origin, with no access to the page, its
  storage or the session, and their requests are refused.
- **Logs and errors never carry the session**: a failure is logged as method and path only, without the query.
- **Unsent words are sealed to the account**, as on the web: encrypted in the browser with a key the Moss site derives
  for the signed-in account.

### What can't be protected

Anything that holds a bb owner sign-in counts as the person signed in to Moss: another browser signed in to bb, the
bb app on another device, and agents and scripts acting as bb's owner can all use Moss Next as she would.

bb doesn't say how much is waiting on the socket to the page, so what the site sends a slow page is capped only per
message (8 MB), not in total.

Signing out drops the session on the bb server, but it can't clear Moss's local data on bb's address (the sealed
unsent words and caches in the browser's storage), since that storage belongs to bb's address as a whole.


The plugin shares bb's address with bb itself and with every other plugin page. Anything that runs as a same-origin
page there (another plugin's page, or bb's own page if it were compromised) can open the Moss page in a frame and use
it as the owner would: read what it shows, act through it, and read its local storage, including the sealed bytes of
unsent words (not the key). The page key and tickets stop other pages' requests, not a page that drives the Moss page
itself. bb's plugins are full-trust code on the bb server too: a plugin can read this plugin's stored session. Install
only plugins you trust.
