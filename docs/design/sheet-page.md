# Sheet page

A Sheet is an ordinary note whose frontmatter says `page: sheet`. Each of its top-level tables is a grid: it fills the
window's width with no cell borders, column titles sit over a thin line, and each picture and its notes read as one
reference. Headings and text between the tables split the page into sections; a table inside another block stays an
ordinary table. A client without this knows nothing of `page: sheet` and shows a note with a table; so does plain
Markdown.

## Making one

"+ Note" has a menu (the chevron at its right end) with Note and Sheet. Sheet creates a note whose Markdown is the
frontmatter and a three-column table (`apps/web/src/host/sheet/create.ts`). The server puts an empty line above its
table (`intro` on `POST /api/docs`, `seedSheetIntro` in `packages/sync/src/server-doc.ts`), so Enter from the title
lands there for an intro and not in the first column's title; the file then opens with an empty line. A Sheet made
from a file (an import, the CLI) is kept as written.

## Pictures

Moss places several dropped, pasted or chosen media where one goes. On a Sheet's table (`host/sheet/fill.ts`) they go
one per cell of that table. Where they go is held when she drops, pastes or opens the picker: the cell, by its node, never the
selection. Each lands as its own upload finishes: the first in the cell she chose while it holds what it held then,
each next one in the next empty body cell after the last one's, in reading order and in the order given, with rows
added at the end as needed. A cell that someone has written in or put a picture in meanwhile, or that is gone with its
row or column, is passed over for the next empty cell from the place it had; with that table gone, a picture goes on a
new line where it was, never into another table. So nothing lands over words, a picture that uploaded always lands where she can see
it, and someone dropping after another person's drop has arrived gets cells of their own. Two drops on the same cell at
the same instant, before either has arrived at the other, both land in that cell, as on any table: nothing is lost
and nothing moves afterwards. A failed upload keeps its cell empty, so the others neither shift nor drop. Each picture
is its own edit, as moss's single-file drop is. A row added for them is not: it is added in an update no undo takes
back (`UNTRACKED_TAG`, `host/collab/origins.ts`), so undoing a drop takes out only its pictures, and the row stays
with whatever anyone has typed in it, online or not. A row the drop added that no one has typed in stays too, empty.

Several files chosen in the picker go the same way: each lands as its own answer arrives, and one that fails, or
whose answer is cut off, keeps its cell without holding back the others. Each pick takes its own listener when it
starts, so a second pick made while the first still uploads lands its pictures in its own cells, and the first's in
its. A picture is placed as moss's own drop
places it: added to the cell, after what is there, never in place of a paragraph, even an empty one, so words someone
types in that paragraph meanwhile stay.

Until the last one lands, leaving the page asks first, as for edits not yet saved. Leaving the note in a pane asks
too, with a prompt like the window's, only for uploads into that pane's note (`host/sheet/landing.ts`): switching
notes, going back or forward, closing a split or its right side. Cancel keeps the note open; leaving anyway stops its
uploads from landing anywhere. An unrelated note is never held up. Seams: `MediaDropPlugin` (drop), `VideoPastePlugin`
(paste), the slash menu's "From computer" (`registry.ts`, which holds the place before the picker opens and places
each file through `host/media/pick-slots.ts` as it uploads), moss's `App` and `useNavigationHistory` (the ways out of
a pane). Moss's upload code is unchanged.

### Kept photos

Until each lands, the files dropped, pasted or picked on a Sheet's table are kept on the device
(`host/sheet/kept-photos.ts`), in IndexedDB, sealed with the account's device key as unsent words are. Each photo is a
small record (its note and batch, the board's Yjs id and the body cell the batch was held at, its name, type and
upload path, whether it landed) with its bytes stored apart, so listing a note's photos reads no photo. Every photo's
record is saved first, all in one write before any is read, so one she leaves before its bytes are kept is still named when she
comes back, never just gone: a phone asks nothing before a reload (WebKit bug 219102). Then one photo is read, sealed and
saved at a time, and the first upload starts once the first is saved; a file over the upload limit, or one after the
store ran out of room, only uploads, as before, and a file that can't be read is passed over. Until every one is
saved, leaving says today's words. A photo not kept keeps its path once uploaded, so in the note it is known by it. A photo goes into the note only once its path is saved, and while she
can edit; its bytes go once it lands. It leaves the store only when it landed, she dismissed it, the server refused it
for good (its type, or a file too large), or she signed out; after any other failure, an upload offline or a full
vault among them, it stays for the card. A write still on its way never brings back one she let go. Storage the
browser closed, as a phone does when it puts the page to sleep, is opened again. Kept photos go after 30 days, when
Moss opens.

One tab at a time owns a note's photos, by a Web Lock per account and note: the tab filling a batch, or adding or
dismissing them. A drop on a note another tab owns only uploads.

When the page goes away mid-batch (a bb thread opened, the tab closed, a crash), the note shows a card in its notice
stack once it is live, synced and editable, after any unsent words are back (it looks again when any of that changes): "6 photos didn’t finish uploading.", with
Add them and Dismiss (`KeptPhotosCard.tsx`), each waiting at most 15 s for another tab to let go of them before the
card offers them again. Those neither kept nor uploaded can't be added from here, and the card
names them until she dismisses them: "2 photos weren’t saved on this phone. Add them again from your library.", or
after the others, "24 photos didn’t finish uploading. 2 more weren’t saved on this phone. Add those again from your
library." (on a computer: "on this computer. Add them again."). Nothing uploads by itself. A photo whose path the note already names is
saved as landed first, and never offered again, even after she removes it. Add them (`kept-resume.ts`) goes on batch
by batch, by the fill's rules: from the next empty cell after the last one that landed, if it is still on its board;
else from the cell the batch held; with its board gone, at the note's end, never in another table. A photo uploaded
before the page went is placed without uploading again. A failure that isn't a refusal for good, or leaving the note,
stops them all, and the rest stay offered. Dismiss lets go of the photos the card showed. Leaving anyway in a pane
keeps them too, and its question says so: "Pictures are still uploading to this note. Leave it anyway? They’ll be
offered when you come back to this note on this device." Sign-out asks first, naming photos when there are any it would lose, never for those only named
(with unsent edits as well, in one sentence for the mix), waits for a save under way, and clears them in every tab,
without the device key.

While photos are on their way, each empty cell that will take one shows the gray loading shape of a picture still
loading (`data-sheet-coming`, sheet.css), on her screen only and never in the note; a row the fill adds gets them as
it appears, and two batches on one board each keep theirs.

An agent's push keeps every cell it did not change as it is in the live note, so it never removes a paragraph someone
is typing in beside a picture: it reuses the untouched nodes around a run of edited ones (`packages/sync/src/push.ts`),
also when it adds or removes rows beside them, and keeps the empty lines moss leaves before and between pictures and
above the table, which the file cannot say back. A row is known by its photos first: a photo whose file is in the note
once before a push and once after marks its row as the same row, whatever the push added, removed or captioned around
it. Then by the cells it kept, a cell with something in it counting most, and then by its place between rows already
known; a row the push left nowhere is replaced only when nothing in it matches and no row sits in its place. A row's
cells follow the table's columns, so a column added or removed takes its cell in every row and no cell, an empty one
too, slides into the next column. A column is known the same way (`pairColumns`): by a header with words in it found
once, then by the photos and cells it holds, then by its place; a Sheet's columns are untitled at first.
When two rows or two columns could each be the one meant, holding alike what the push holds, and one has something
in it, the push is refused rather than guessed. Only the cells a push changed change: a row that
loses or swaps its photo stays the same row, so words someone typed offline in another of its cells stay. The push
(`packages/sync/src/push.ts`) and the doc taking it (`packages/core/src/reconcile.ts`) pair rows and cells the same way.
A row the push moved is refused, as any moved block is, also when the push edited it. Words typed offline go with
their row or column when the push removes it, and with text the push cleared that they were typed into: a paragraph
the push empties is made anew, as text typed into a removed text node has nowhere to go. A note added under every picture of a large board changes every row's
line by long insertions; the merge compares those lines one by one, by word when they are too changed for a character
diff (`packages/core/src/merge.ts`), so the push lands instead of reading as a deletion of the board.

A picture is drawn as moss draws it, at most its cell's width and moss's picture height. The table lays out at fixed
column widths, so a cell's width never depends on its pictures.

## Shared column widths

A table's `__colWidths` never rides the wire: on an ordinary note each person keeps their own widths, as before. A
Sheet's widths live beside the body, in the doc's `sheetWidths` map (`packages/sync/src/sheet-widths.ts`): one entry
per column of each table, keyed by the Yjs identity of the column's title cell, so each table keeps its own. A drag writes only the columns it changed
(`host/sheet/widths.ts`), the two beside the edge dragged, measured against the widths the table showed when the drag
began, and written in proportion with what the map holds (the first widths written add up to 960). So two people
dragging different edges at once, in windows of any size, both keep theirs. The table takes the shared
widths whenever they or its columns change: a peer's resize, an undo or a redo (the map is in the body's undo scope),
or this viewer's saved layout. A Sheet's tables are left out of the widths each viewer saves for an ordinary note
(`host/collab/layout-local.ts`), so the widths she set before it became a Sheet come back when it is an ordinary note
again. An entry that is missing or not a width falls back to the others' average; with none,
the table has no widths and its columns are equal. When a file write changes any width, a column it leaves out keeps
the width it showed, and each width it gives is kept exactly; only a drag in the browser, which measures within a
pixel, leaves a column it moved by one pixel or less as it was.

In the file, a Sheet's widths are moss's own comment line before the table:

```
<!-- moss-table-column-widths: 400, 200, 300 -->
| Picture | Type | Notes |
```

Moss reads that comment into a table's widths on any note. The server's editors take a Sheet's shared widths into its
table when they read the doc, and after a write (an import, a push, a restore) the widths it gave the table become the
shared ones; the converter writes the comment only inside `withSheetWidths(true)`
(`vendor/extract/moss/markdown/fixes.ts`), which the server enters when the note's frontmatter (or a pushed file's)
says `page: sheet`. An ordinary note's export stays free of it. Widths render as proportions of the page width
(`host/sheet/fit.ts`, through `TableColumnLayoutPlugin`).

Because the widths are not in the body, a server that does not know them compares and keeps a Sheet's table as it does
any table: going back to such a server loses the shared widths, and no word, picture or comment
(`scripts/ci/sheet-way-back.mjs`). Going back while a window still holds a Sheet's edits it has not sent (made
offline) is not covered: the older server refuses that window's update for the widths in it.

## Columns

Columns are added and deleted as on any table. There is no column move: a table's cells are drawn, walked by the arrow
keys, copied and written to the file in their order in the tree, and Yjs has no move, so a moved column's cells would
be deleted and made again, taking with them words someone was typing into them and the comments on them. Typing into a
column someone deletes behaves as on any table: the words go with the column, and kept words offer them back.

## Narrow panes

At a canvas width of 600 px or less (a side panel, bb's panel, a phone) each table's rows stack into one column. The column
titles stay the header row's own cells, so they are edited where they are: each sits over its column's cell in the
first row, and every later cell shows its column's title above it, unless it is empty (`host/sheet/paint.ts` writes
the title onto each cell; `sheet.css` shows it and orders the cells). An empty cell keeps its empty line, to tap and
write in. Stacked, the table has one column and no column edges to drag
(`TableColumnResizePlugin`). The page takes a phone's side margins there at any window width, so a Sheet in a
narrow panel keeps its width for pictures.

## Spacing

Every Sheet spacing, column-title and divider value is a custom property at the top of `host/sheet/sheet.css`:

| Property | Value | What it is |
| --- | --- | --- |
| `--sheet-page-max-width` | none | the page's width; an ordinary note stops at Moss's blocks lane |
| `--sheet-margin-left`, `--sheet-margin-right` | 3rem, 5rem | the page's side margins; the right one holds the comment gutter's icons |
| `--sheet-narrow-margin-left`, `--sheet-narrow-margin-right` | 1.5rem, 2.25rem | the side margins at 600 px or less, a phone's |
| `--sheet-column-gap` | 32px | between two columns, split between their cells so equal columns hold equal content |
| `--sheet-row-gap` | 48px | below each row |
| `--sheet-media-gap` | 8px | below a picture in a cell |
| `--sheet-paragraph-gap` | 4px | below each paragraph in a cell |
| `--sheet-title-font-size`, `-line-height`, `-font-weight`, `-color` | 12px, 1.4, 500, `--ink-muted` | column titles |
| `--sheet-title-to-divider` | 12px | from a title to its line |
| `--sheet-divider-width`, `-color` | 1px, `--border-subtle` | the line under each title; 0 hides it |
| `--sheet-divider-to-content` | 16px | from the line to the cell's content |
| `--sheet-stack-cell-gap` | 20px | below each cell of a row when rows stack |
| `--sheet-stack-row-gap` | 56px | below a row's last cell when rows stack, so a row reads as one group |
| `--sheet-stack-title-to-divider`, `--sheet-stack-divider-to-content` | 8px, 12px | a title's line gaps when rows stack |

## Blocks inside a cell

A Markdown table cell holds one line. As on any note, a callout, a code block or an HTML block put inside a cell is
written to the file as its plain text, and comes back as text.
