# Syncing Moss notes between a Mac and a Linux replica

Two replicas keep one scoped set of Moss notes in sync through a moss-multi deployment:

- **M, the Mac** holds the notes in Moss's folders (`<Title>/<Title>.md`). Its scope allows the notes it may upload and
  denies private folders.
- **L, the Linux replica** starts empty. Its scope follows the same entry note, so it pulls from the server only the
  notes that note links to. Agents read and edit them there, and may create new ones.

Each replica runs `moss-multi watch` as a service. When the Mac is offline, L keeps working. When the Mac returns, its
daemon pulls every change. That includes a note an agent made and linked from a followed note, which arrives download
only. If Moss saves an open note over a pulled edit, sync keeps the pulled edit and pushes only the new typing; anything
it cannot place goes to `<note>.md.rej`, never to the server.

The scope rules are in `moss-multi help` (`init --scope`, `scope confirm`): only `allow` uploads, `follow` pulls, and
`deny` always wins.

## 1. Install the CLI (both replicas)

The CLI is one bundled file with no install step. It needs Node 24.18.1 or later (`node --version`).

1. Download the `moss-multi-cli` artifact from a green CI run of the commit you want. With the GitHub CLI:

   ```sh
   gh run download <run-id> --repo brsbl/moss-multi --name moss-multi-cli --dir ~/moss-multi-cli
   cd ~/moss-multi-cli
   ```

   You can also download the artifact zip from the run's page and unzip it into `~/moss-multi-cli`. The steps below use that folder.

2. Verify the checksums. On macOS, run `shasum -a 256 -c SHA256SUMS`. On Linux, run `sha256sum -c SHA256SUMS`. Every
   line must say `OK`. The bundle's SHA-256 must also match the `sha256` printed in that run's **Pack the CLI** step.

3. Put the CLI on your PATH:

   ```sh
   install -d ~/.local/lib/moss-multi ~/.local/bin
   install -m 755 moss-multi.mjs moss-multi-watch.sh ~/.local/lib/moss-multi/
   ln -sf ~/.local/lib/moss-multi/moss-multi.mjs ~/.local/bin/moss-multi
   ```

   Add `~/.local/bin` to your PATH if it is not there, for example in `~/.zshrc` or `~/.profile`:
   `export PATH="$HOME/.local/bin:$PATH"`.

4. Check the install: `moss-multi --version` prints `moss-multi <version> (commit <sha>)`. The commit must equal the
   `commit` in `release.json`.

## 2. Operator checklist

Mint one agent key per replica in the web app under **Settings → Agents** (for example "Mac" and "Linux agent").

On each replica:

1. **Sign in with the agent key.** The key never goes on a command line, into shell history or into a file others can
   read. Create the env file private first, then paste the key into it with an editor:

   ```sh
   mkdir -p -m 700 ~/.config/moss-multi
   install -m 600 /dev/null ~/.config/moss-multi/watch.env
   ${EDITOR:-nano} ~/.config/moss-multi/watch.env
   ```

   The file holds two lines; paste the key after the second `=`:

   ```ini
   MOSS_MULTI_SERVER=https://notes.example.com
   MOSS_MULTI_API_KEY=<paste the agent key>
   ```

   Then sign the CLI in from that file. `--key -` reads the key from stdin, and `login` stores it at mode 600:

   ```sh
   sed -n 's/^MOSS_MULTI_API_KEY=//p' ~/.config/moss-multi/watch.env | MOSS_MULTI_NO_OPEN=1 moss-multi login --server https://notes.example.com --key -
   moss-multi whoami
   ```

   The service refuses the env file unless its mode is 600, and it never logs the key.

2. **Scope the workspace.**

   On the Mac, in the Moss notes folder:

   ```sh
   cd ~/Moss/Notes
   moss-multi init --scope --follow 'Moss Home' --deny 'Personal/**' --deny 'Admin/Finance/**'
   moss-multi scope confirm     # read the list; answer y to allow exactly those notes
   moss-multi sync              # the first upload
   ```

   Still on the Mac, print the Linux replica's scope and copy it over (for example with `scp`):

   ```sh
   moss-multi scope replica > ~/replica-scope.json
   ```

   It has the Mac's `follow`, `depth` and `deny`, plus a `**/<Title>` deny entry for each title a followed note links
   to that a denied note goes by. L holds none of the denied notes, so these keep it from pulling a server note of the
   same title in their place. Those titles already appear in the followed notes' text.

   On Linux, in an empty folder, with `~/replica-scope.json` copied from the Mac:

   ```sh
   mkdir -p ~/Notes && cd ~/Notes
   moss-multi init
   install -m 600 ~/replica-scope.json ~/Notes/.moss-multi/scope.json
   moss-multi sync              # pulls Moss Home and the notes it links to
   ```

   The replica scope's `allow: ["**"]` lets L upload what its agents edit or create. L only ever holds notes it pulled
   through `follow`, plus the agents' own notes, and its deny list keeps a file an agent writes under a denied folder
   from leaving L. A link that carries a Moss id (`[[Title|<id>]]`) reaches only the note with that id, never another
   note of its title, so L follows title and path links only. A new note reaches the Mac only if a followed note links
   to it within the scope's `depth` (default 1, so link it from Moss Home). On the Mac it is download only until
   `moss-multi scope confirm` adds it. Run `scope replica` again after you change the Mac's scope or its private notes.

3. **Install the service.** Make the log folder first, then follow the steps for that system.

   **macOS (launchd agent):**

   ```sh
   mkdir -p ~/Library/Logs/moss-multi ~/Library/LaunchAgents
   sed "s#/Users/YOU#$HOME#g" ~/moss-multi-cli/app.moss-multi.watch.plist > ~/Library/LaunchAgents/app.moss-multi.watch.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/app.moss-multi.watch.plist
   ```

   Edit the last `ProgramArguments` entry first if the notes are not in `~/Moss/Notes`, and the `PATH` entry if `node`
   is elsewhere. The agent starts at login, restarts after a failure and logs to `~/Library/Logs/moss-multi/watch.log`.
   To stop it, run `launchctl bootout gui/$(id -u)/app.moss-multi.watch`.

   **Linux (systemd user unit):**

   ```sh
   mkdir -p ~/.local/state/moss-multi ~/.config/systemd/user
   cp ~/moss-multi-cli/moss-multi-watch.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now moss-multi-watch
   loginctl enable-linger "$USER"
   ```

   Edit the `ExecStart` line's last argument first if the workspace is not `~/Notes`. The unit restarts on failure and
   logs to `~/.local/state/moss-multi/watch.log`. With lingering it starts at boot without a login session. To stop it,
   run `systemctl --user disable --now moss-multi-watch`.

Both services run `moss-multi-watch.sh`, which reads the env file and sets `MOSS_MULTI_NO_OPEN=1`. It then runs
`moss-multi watch <workspace>`. Exit 78 in the log means the env file is missing or readable by others. systemd stops
retrying; launchd retries every 10 seconds until you fix it.

## 3. Checking on it

- `tail -f` the log. Each pulled, pushed or created note is one line, and failures go to the same file.
- A `<note>.md.rej` file beside a note holds typing that sync could not place. The note holds the server's text. Copy
  back what you want and delete the `.rej` file.
- Every server change is a version in the note's History, so nothing sync wrote is lost.
- An image or video uploads only from its note's own `assets/` folder, and only if no text from the server ever named it
  in that folder. Before sync writes a note, a title or a `.rej` file from the server, it records in
  `.moss-multi/served-names.json` every media name that text could refer to. A name recorded there is only ever
  downloaded from that folder, so a collaborator cannot make your replica upload a file you keep. The limit: once the
  server has shown a name in a folder, a file of that name never uploads from it again. To change an image, save it
  under a new name. A note moved to another folder takes its old folder's names with it, even when you edit it before
  the next sync. When sync starts tracking a new note (a moved, copied or new file), a media name in it that the server
  showed in any other folder does not upload from the new note either, so give a new image a name of its own. Sync
  decodes every escape and encoding in a text, however deeply nested. A text that names more than 10,000 media files,
  or is encoded in more than 128 different ways, makes its whole folder download-only, and sync reports that on each
  upload it skips. If `served-names.json` is lost or damaged, sync rebuilds it from every note (hidden ones included), base
  and file present, so the images already in those folders upload only under new names after that. If part of the
  workspace cannot be read during the rebuild, nothing uploads anywhere until it can, and sync reports which path it
  could not read.
- A note holds at most 1.02 million characters of text and 165,000 pieces of structure (every line, list item and
  table cell, and the note's past edits), and one push or new note carries at most 4 MB of markdown. A push, add or
  sync that would pass a limit lands nothing; the log names the note and the limit it met. Split a note that reaches
  one into smaller notes.

## 4. The notes sync: one folder, both ways

`moss-multi notes` keeps one folder of Moss notes and the server in step both ways. It is separate from `sync` and
`watch`: it refuses a folder they use, and they refuse one it owns.

- Each note keeps the id in its `meta.json` on the server (a note without one gets one, as Moss writes it), so a
  rename or a move re-attaches to the same note.
- A file save is sent against the version both sides last agreed on. When the note did not change in the app since
  then, the save lands whole, moves and rewrites included, and the app keeps the version before it. Otherwise the
  two are merged; where both changed the same words, the app keeps its own and the file's version becomes one
  suggestion. A save that puts back an earlier title keeps the recent one.
- Changes in the app are written into the file. The file is replaced, never edited in place: the new file is written
  first, the old one is moved aside, and the new one takes its place. A save that lands in between is never lost: it
  is read as the next save. The earlier version is kept by a link, so a program still writing to the old file writes
  into the kept copy, and the sync reads that as the next save, at once and again two seconds later. A write cut off
  midway is put right when the sync starts again.
- A note the sync is unsure of stops: a title or the same property changed on both sides, each its own way, a
  suggestion the app keeps only part of, or a change it cannot write exactly. Nothing is written or sent for it, both
  versions stay as they are, and the note is listed with the reason, as a comment in the app and in
  `moss-multi notes status <folder>`. Once the file and the app hold the same text again, it goes on.
- A request cut off midway is sent again under the same id when the sync starts again; the server answers it as it
  did the first time and changes nothing more.
- The sync asks the server every few seconds for the notes that changed, and lists every note every few minutes. A
  note moved to the Trash in the app shows up within those few minutes; a note deleted or moved out on either side
  is reported and never brought back, and the other side keeps its copy.
- Every earlier version of a file the sync replaced is kept for 30 days outside the folder, with the sync's state (in
  `~/Library/Application Support/moss-multi/notes/` on macOS), then deleted. `moss-multi notes versions <folder>
  <note.md>` lists them; copy one over the note to put it back.
- Before the first copy, nothing is sent until you confirm what will be. `moss-multi notes dry-run <folder>` lists every
  note and picture it would send, with sizes, and a code; `moss-multi notes confirm <folder> <code>` confirms that exact
  list. Until the first copy is complete the sync sends nothing else: if a note or picture outside the list appears, it
  stops and says so. Once it is complete, the log says `first copy complete` and `notes status` shows it.
- Notes and pictures are read and written inside the folder only: a link in it is never followed, and a note file
  larger than a note can be is never read.

Known limits, each a rare race the saved earlier versions cover:

- A new comment on a picture, saved with a save that becomes a suggestion, can be lost if the sync stops before the
  suggestion's answer is written and starts again.
- A program that keeps the note open and writes again after the sync replaced the file a second time, within a few
  seconds, puts those words only into the saved versions.
- An editor writing into `comments.json` through a handle it opened before the sync replaced that file loses its write;
  the earlier `comments.json` is not kept.
- A stop in the moment `comments.json` is being replaced can leave the earlier one aside; the next start reads the note
  as having no local comments and takes the server's.
- A note deleted while the sync was down, during the few seconds it watches a replaced file, can come back; a stop
  between the two steps of putting back a replaced file can leave the note under two names, which stops it.
- A replaced file set aside in a folder renamed before the sync starts again is left beside the note, not moved into
  the saved versions.
- A picture whose note gives its folder to another note while the picture is being sent or looked up can be written
  into the other note's folder.

It runs as a launchd agent, with its own key in its own env file. It needs no `moss-multi login`. With the CLI
installed as in step 1, replace `/path/to/notes-folder` with the folder:

1. Make an agent key for it in Moss Next (Settings, Agents), and put it in an env file only you can read:

   ```sh
   install -d -m 700 ~/.config/moss-multi
   install -m 600 /dev/null ~/.config/moss-multi/notes.env
   ${EDITOR:-nano} ~/.config/moss-multi/notes.env
   ```

   with these two lines, the key pasted over the placeholder:

   ```
   MOSS_MULTI_SERVER=https://notes.example.com
   MOSS_MULTI_API_KEY=<the agent key>
   ```

2. See what the first copy would send, and confirm it with the code printed at the end:

   ```sh
   moss-multi notes dry-run /path/to/notes-folder
   moss-multi notes confirm /path/to/notes-folder <code>
   ```

3. Put the folder's full path on the first line of its own file, so any folder name works as it is:

   ```sh
   ${EDITOR:-nano} ~/.config/moss-multi/notes.folder
   ```

4. Install and start (it starts again at every login):

   ```sh
   install -m 755 ~/moss-multi-cli/moss-multi-notes.sh ~/.local/lib/moss-multi/ && mkdir -p ~/Library/Logs/moss-multi ~/Library/LaunchAgents && sed -e "s#/Users/YOU#$HOME#g" ~/moss-multi-cli/app.moss-multi.notes.plist > ~/Library/LaunchAgents/app.moss-multi.notes.plist && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/app.moss-multi.notes.plist
   ```

To stop it:

```sh
launchctl bootout gui/$(id -u)/app.moss-multi.notes
```

To undo it: stop it, remove the service, its log and its key file, and tell the sync the folder is no longer its own.
The notes and their `meta.json` files stay as they are, and so do the saved earlier versions; `undo` says where they
are, and how to revoke the key (Settings, Agents, in Moss Next), which stops it working on the server:

```sh
launchctl bootout gui/$(id -u)/app.moss-multi.notes 2>/dev/null; rm -f ~/Library/LaunchAgents/app.moss-multi.notes.plist ~/.local/lib/moss-multi/moss-multi-notes.sh ~/Library/Logs/moss-multi/notes.log ~/.config/moss-multi/notes.env ~/.config/moss-multi/notes.folder; moss-multi notes undo /path/to/notes-folder
```
