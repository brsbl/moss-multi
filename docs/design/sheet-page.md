# Sheet page

A Sheet is an ordinary note whose frontmatter says `page: sheet` and whose first top-level table is the page: it
fills the note's width with no cell borders, column titles sit over a thin line, and each picture and its notes read as
one reference. A client without this knows nothing of `page: sheet` and shows a note with a table; so does plain
Markdown.

## Making one

"+ Note" has a menu (the chevron at its right end) with Note and Sheet. Sheet creates a note whose Markdown is the
frontmatter and a three-column table (`apps/web/src/host/sheet/create.ts`).

## Several pictures at once

Moss places several dropped, pasted or chosen media where one goes. On a Sheet's table (`host/sheet/fill.ts`) the first
still goes where moss puts it; each next one goes into the next empty body cell, in reading order and in the order
given, with rows added at the end as needed. They land in one editor update, so one undo takes them all back. A failed
upload keeps its cell empty, so the others neither shift nor drop. Seams: `MediaDropPlugin` (drop),
`VideoPastePlugin` (paste) and the slash menu's "From computer" (`registry.ts`, with `host/media/pick-slots.ts` keeping
a failed pick's slot).

## Shared column widths

A table's `__colWidths` never rides the wire: on an ordinary note each person keeps their own widths, as before. On a
Sheet's table they are mirrored into the table's node state `mossSheetWidths` (`host/sheet/widths.ts`), which syncs:
a resize writes the state, and a peer's resize, an undo or a restored local layout reads it back.

In the file, a Sheet's widths are moss's own comment line before the table:

```
<!-- moss-table-column-widths: 400, 200, 300 -->
| Picture | Type | Notes |
```

The converter reads and writes that comment only inside `withSheetWidths(true)` (`vendor/extract/moss/markdown/fixes.ts`),
which the server enters when the note's frontmatter (or a pushed file's) says `page: sheet`: an import, an export
and a push. An ordinary note's export stays free of it. Widths render as proportions of the page width
(`host/sheet/fit.ts`, through `TableColumnLayoutPlugin`).

## Moving a column

The column menu (`TableActionMenuPlugin`) has Move left and Move right, using Lexical's `$moveTableColumn`, disabled
at the table's edges. Yjs has no move: the moved cells are deleted and created again, so words someone types into such
a cell before hearing of the move would land in a deleted cell. Each move records, on the table's node state
`mossColumnMoves`, the mover's state vector (`host/sheet/move.ts`; the last eight moves are kept). When a peer's
transaction deletes a cell holding this client's words (`host/sheet/forward.ts`), the cell's text is read before the
delete reaches the editor; once it has, the words the move had not seen go back into the cell where the column went, at
the same place in its text, or as a paragraph of their own. Each client puts back only its own words, so nothing is
doubled, whether the words were sent late or after time offline. A column delete records no move and puts nothing
back.

## Narrow panes

At a canvas width of 600 px or less (a side panel, a phone) the rows stack into one column and each cell shows its
column's title above it (`host/sheet/paint.ts` writes the title onto each cell; `sheet.css` shows it).

## Spacing

Every Sheet spacing, column-title and divider value is a custom property at the top of `host/sheet/sheet.css`:

| Property | Value | What it is |
| --- | --- | --- |
| `--sheet-column-gap` | 32px | after each column but the last |
| `--sheet-row-gap` | 48px | below each row |
| `--sheet-media-gap` | 8px | below a picture in a cell |
| `--sheet-paragraph-gap` | 4px | below each paragraph in a cell |
| `--sheet-title-font-size`, `-line-height`, `-font-weight`, `-color` | 12px, 1.4, 400, `--ink-muted` | column titles |
| `--sheet-title-to-divider` | 12px | from a title to its line |
| `--sheet-divider-width`, `-color` | 1px, `--border-subtle` | the line under each title; 0 hides it |
| `--sheet-divider-to-content` | 16px | from the line to the cell's content |
| `--sheet-stack-cell-gap` | 40px | below each cell when rows stack |

## Blocks inside a cell

A Markdown table cell holds one line. As on any note, a callout, a code block or an HTML block put inside a cell is
written to the file as its plain text, and comes back as text.
