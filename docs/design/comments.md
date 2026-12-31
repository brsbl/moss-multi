# Comments as CRDT data: design review (T4.0)

This resolves A§13's comments sketch for M4 (BUILDPLAN T4.1–T4.4). It follows the 2026-10-04 design panel, which replaced the six-round first attempt (`t/T4.0-r1`): C2's identity-free anchors with C1's reserved-writer write guard. It was written against `origin/m4` at `80a4327`, yjs 13.6.31, @lexical/yjs 0.48.0 and moss at the pin `762abb777`. The spike proves only the load-bearing properties (§10). The owner summary comes first; the design starts at "The whole design".

## Owner summary

**What this decides.** In M4 a comment becomes shared data inside the note, like the note's text and title. Everyone sees new comments, replies, reactions and resolves arrive live. Nothing about a comment is written into the note's text, so typing next to or inside a comment never loses a keystroke, and a downloaded `.md` never contains comment markers.

**How it works.**
1. **Only the server writes comments, under its own reserved signature.** Every comment write carries a writer id that only the server uses. A browser's edit is refused, loudly, if it carries that id, points at it, aims at the comments directly, or deletes a comment. Reviewers spent six rounds finding ways around the old "predict what this edit will do" check; this rule doesn't predict anything, so there is nothing to outguess. A malformed edit that the database would hold back and apply later is dropped instead, and the note is never saved with one inside.
2. **A comment stays on its own characters.** Bolding, Enter, line breaks, joining paragraphs and markdown shortcuts keep it on exactly the text you commented on; the server checks, in the same step, that the re-written text reads the same and sits between the same untouched neighbours. One rare case detaches instead: a shortcut that rewrites a stretch where the commented words appear twice, such as a link whose address also contains its label (`[example](https://example.invalid)` on a comment on "example"). The server cannot tell which copy is yours, so it detaches the comment rather than guess (limitation 9 in §7).
3. **Deleting the text detaches the comment; undo brings it back.** The comment stays in the thread list marked as detached. It reattaches only when the restored text reappears in exactly the spot it was deleted from and reads exactly the same, which is what undo and redo do, online or offline. Typing the same words again lands just after that spot, so it does not reattach. Two rare cases look identical to an undo and are written into PRODUCT ruling 18 as a clarification: a collaborator who hadn't seen the deletion typing inside it, and a paragraph deleted after its text and then restored.
4. **It stays fast with many comments.** The server only looks at comments whose first or last character an edit actually deletes, capped at 32 per character, so a keystroke in a note with 2,000 comments does no comment work at all, unless it lands inside the place a detached comment's text was deleted from; there it costs one bounded check for all the detached comments that share that place. The tests count this, and T4.2 measured it in Cloudflare's runtime (§5.6).
5. **Highlights are painted on top of the page, never into it**, proven in Chrome's and Safari's engines.

**For you to confirm at the M4 hand-off.** The four decisions in §14, and the one accepted gap above: a comment whose words repeat inside a rewritten stretch detaches rather than risk landing on the wrong copy.

**What's next.** T4.1 builds the server side (the comment API, the guard inside the live server, import). T4.2 wires the anchor engine and the offline replay rule. T4.3 connects moss's comment UI with the painting. T4.4 adds reactions, mentions, edit and delete rules, and notifications.

---

**The whole design in a few sentences.** Comment data lives in `Y.Map('comments')` in the note's Y.Doc, and only the DocDO writes it, under a reserved Yjs client id R. A client frame can never place or delete an R item; this is proved by induction and needs no prediction of Yjs placement. An anchor is two RelativePositions. After a frame it changes in only four ways:
1. it shrinks to its own surviving characters;
2. in the frame that deleted an endpoint, it is re-minted onto text that frame inserted, between the same surviving neighbours, and only if that text reads the same;
3. it becomes orphaned and records its *lost place*;
4. an orphan reattaches only when live items inside its own lost place read exactly as the lost passage did.

Nothing searches the document for a positioned anchor, scores similarity, or trusts undo-copy identity.

## 0. Invariants (the checker reviews against these)

- **I1 Write isolation.** Every item in the `comments` subtree has client R, and every deletion of a live R item comes from a `writeComments` transaction.
- **I2 No late integration.** No struct or delete integrates after the frame that carried it, and nothing parked is ever persisted.
- **I3 Lineage endpoints.** An anchored comment's endpoints are always one of:
  - (a) the items it was minted on;
  - (b) items that were inside its live range when a frame began and survived that frame;
  - (c) items placed by I4 or I5.
- **I4 Gap re-mint.** A re-mint within one frame targets only items that frame inserted and that are still live, between the same two survivors in flattened order. Their text-mode tokens must equal the pre-frame range exactly.
- **I5 Exact reattach.** An orphan reattaches only to live items inside its own lost-place segments, and only when their full-mode token stream equals the recorded `pre` signature exactly.
- **I6 No search.** A quote search runs only at create or import, for an anchor that never had positions.
- **I7 Frame-bounded cost.** Server work per frame is O(the Yjs transaction's structs plus delete ranges) times fixed constants: the 32-comment overlap cap and the 4,096-struct walk budget. It never depends on doc size or comment count.
- **I8 Durable anchor state.** Anchor changes are written in the same synchronous turn as their frame. All in-memory indexes are rebuilt from records at onStart.

**Supported liveness (the list the spike proves).** A comment keeps its exact characters through:
- format on, off, or across its boundary (V1 split and join);
- Enter before or inside it (the range may then cross blocks);
- a soft break;
- a Backspace join of its block;
- the moss markdown inline shortcuts, including one that wraps the commented text, when that text occurs once in the span the shortcut rewrites. When it occurs more than once there (a repeat in the span, or a link label that also appears in its URL), the comment orphans by design: P2 #9 (coordinator amendment, 2026-10-04).

It orphans on deletion of all its characters, including its block. It reattaches on undo or redo of:
- a text deletion, including one across a bold that split the comment over either edge;
- a block deletion;
- a cross-block deletion;
- a text deletion followed by deletion of its paragraph, with both undone, including when the text was the paragraph's whole text;
- delete, undo, redo, undo;
- each of the above made offline and replayed under the frame discipline (§6), including a text deletion and its paragraph's deletion replayed as one delete-only frame.

A shape not on this list must fail toward orphaned or shrunk, never toward other text. Such a gap is a P2 follow-on, not a design break.

## 1. Pinned Yjs facts

Each has a CI test in `packages/sync/test/harness/yjs-facts.test.ts`, on yjs 13.6.31 and @lexical/yjs 0.48.0.

| Fact | Statement | Source | Test |
|---|---|---|---|
| F1 | `afterTransaction` runs before `tryGcDeleteSet` and struct merging, so deleted content, parents and children are still readable in the hook. | yjs `src/utils/Transaction.js:313` emits it inside `callAll`; `:325` GCs and `:327` merges in the `finally` after it | F1 |
| F2 | An `XmlText` insert (`insert`/`insertEmbed`, the only way V1 writes text, property maps, linebreaks and blocks) runs `minimizeAttributeChanges`, which skips deleted items. Any insert by a replica that has seen a deletion lands after the whole run of tombstones that follows the insert point. | yjs `src/types/YText.js:200` (`minimizeAttributeChanges` steps over `right.deleted`), called at `:262` (`insertText`) and `:291` | F2 |
| F3 | `redoItem` for list items inserts the copy with `origin = item.left` (traced into the redone parent) and `rightOrigin = item`, so a copy lands before its original. A deleted parent is redone first, and children are placed inside the new parent between the copies of their old neighbours; a child none of whose neighbours has a copy there gets neither origin nor right origin. | yjs `src/structs/Item.js:161-169` (parent first), `:174-206` (left and right traced), `:233-243` | F3 (text, block, cross-block, and the lifted case); the empty-parent case by the scene `lift-empty-paragraph-undo-restores-comment` |
| F4 | Every container type @lexical/yjs V1 creates for moss's node registry is an `XmlText`: decorators are `XmlElement` leaves, and text-node property maps and linebreaks are map embeds. The one nested type an attribute holds is a node's NodeState, a `__state` Y.Map of JSON values (the callout fixture has one), which tokens read like any attribute. No node at the pin declares slots, so no text lives outside the child lists. | @lexical/yjs `src/Utils.ts:301-352` (`$createCollabNodeFromLexicalNode`), `:605-646` (NodeState), `:270-298` (slots only for nodes that declare them) | F4: a registry scan plus the converter corpus |
| F5 | Integrate takes a non-R item's parent only from its string parent, its ID parent, its left item (origin, or the held predecessor `(client, clock−1)` for a partly held struct), or its right item (rightOrigin). | yjs `src/structs/Item.js:372-416` (`getMissing`), `:419-426` (`integrate` with an offset) | Proved in §3; the guard suite and its fast-check exercise it |

## 2. Data model

`Y.Map('comments')` holds JSON values only, with no nested Y types:

- `c:<id>` is the thread record (author principal id, text in moss's mention encoding, imageUrls, timestamps in seconds, `parentId` for replies, `resolvedAt`/`resolvedBy`, `reactions {emoji → principalIds}`, `source`, `seq`: the DocDO's write order, which breaks a same-second `createdAt` tie). Root delete promotes the oldest reply by `createdAt` then `seq` (§12).
- `a:<id>` is the anchor record of a root, kept separate so a re-mint rewrites about 200 bytes, not the thread:

```ts
interface Anchor {
  kind: 'text' | 'block';
  start: string; end: string;           // b64 RelativePositions: start assoc 0 on the first unit, end assoc -1 on the last
  status: 'anchored' | 'orphaned';
  quote: string;                        // server-computed at mint; rewritten only on a status change; display only
  lost?: LostPlace;                     // orphaned with a recoverable place
}
interface Seg { list: ItemId | 'root'; left: ItemId | null; last?: ItemId; right?: ItemId | null }
  // (left, last] over the members in one list; (left, right) once re-homed by a lift (§5.5)
interface LostPlace {
  v: 1;
  segs: Seg[];                          // in flattened document order
  members: [client, clock, len][];      // top-level deleted members, ≤ 512 runs
  pre: { h: string; n: number; a: number; b: number }; // 128-bit SHA-256 prefix of full-mode tokens, length, comment span [a,b)
  inner?: { at: number; list: number; pre: LostPlace['pre']; inner?: … }; // set by a lift, depth ≤ 3
}
```

A unit is a character, a decorator (an `XmlElement` embed) or an opaque embed. The spike types are `packages/core/src/anchor-frame.ts`. `inner.list` (the token index of the inner place's list in the outer stream) is added to the panel's shape: without it, a place at the end of a block's children and one right after the block share a token offset.

## 3. Write isolation

**Writer.** `writeComments(fn)` (`CommentsWriter.write`, `packages/sync/src/doc/comments-guard.ts`) is the only code that touches `comments`. It sets `doc.clientID = R`, runs `doc.transact(fn, COMMENT_ORIGIN)`, and restores the clientID in `finally`. It is never called from inside an observer or `afterTransaction`: it runs after `applyUpdate` returns, in the same synchronous turn. It keeps a sorted array of R's live clocks, updated from each of its own transactions.

**Ingress guard (gate 2b in `classifySync`).** It runs on every sync step-2 or update frame, inert or not, whatever the role, before apply, and reuses the frame decode. The frame is refused with `write-refused('protected-type')` and 4409 if:
- (a) any Item, GC or Skip struct has client R;
- (b) any Item names R as origin, rightOrigin or ID parent;
- (c) any Item has a string parent outside `CLIENT_ROOTS = {root, title, frontmatter, frontmatterOrder, registers}`;
- (d) a delete range on client R covers a live R item (a binary search in R's live clocks).

It costs O(frame · log) and follows no references.

**Proof of I1 (from F5).** By induction over integrations. Initially every comments item is R. A non-R item gets its parent from an allowlisted string (c), a non-R ID parent (b), a non-R origin (b), its own non-R held predecessor (a), or a non-R right item (b). By the induction hypothesis none of these is in `comments`, so the item does not land there. A map overwrite deletes the entry's previous item, which would have to be a comments item, so the overwriting item would itself need to be in `comments`. Merges are same-client only. A deletion of a live R item needs a delete range on client R, which (d) refuses. Nothing in the proof predicts where Yjs places a struct.

**Pending purge and compaction (I2).**
- **Missing dependency: 4420, before apply** (coordinator ruling, 2026-10-05). `classifySync` marks a frame `missing` when it needs a clock the DocDO lacks: a struct past the held clocks, an origin, right origin or parent the doc lacks, or a delete of clocks it lacks. The DocDO closes such a frame 4420 before apply, with no `write-refused` event. It is transient: the client keeps its Y.Doc and its next step 2 carries what the frame depended on. So such a frame never parks, and its other structs do not land either. 4409 is kept for guard violations: the comments root, R items, protected types. The guard runs first, so a frame that is both a guard violation and a missing dependency is refused 4409.
- `DocStore.record` no longer compacts inside the `update` handler: Yjs's `encodeStateAsUpdate` includes `pendingStructs` and `pendingDs`, so a compaction there could snapshot structs a frame left parked.
- After `super.onMessage` applies a client sync frame, if `store.pendingStructs` or `store.pendingDs` is non-null (defense in depth: the 4420 check above should leave nothing to park), the DO nulls both, unicasts `write-refused('unresolved')` and closes 4409.
- Then it flushes anchor writes, then runs any due compaction (`compactIfDue`, which also covers an update too large for one row). Server writes compact in their own handler, since nothing is ever parked between frames.
- Honest clients never send a missing dependency, because everything they hold arrived over the same ordered socket. A frame Yjs throws on mid-apply (a self-parented struct) is purged and refused 4409 `unresolved` (T4.1 wires this into the DocDO; the spike host does it).

**R lifecycle.** R is persisted as `meta.commentsClient`, regenerated at first write if any struct already has that client (`newCommentsClient`). `onStart` regenerates the DO's own clientID if it equals R. Marker import writes records through `writeComments` right after its tree diff, in the same turn.

**Proof of I8.** The frame's row and the R row are written in one turn, and DO output gates hold their broadcast until both commit. EP, MI and AI (§5.1) are rebuilt from `a:` records at onStart in O(comments × depth). The engine skips the `persistence`, `server-seed` and `COMMENT_ORIGIN` origins.

## 4. Create and import

**Create.** A commenter or above sends `{id, text, anchor: {kind, start, end, quote?}}`.
- Both positions must resolve (`followUndoneDeletions = false`), in order, under `root`. Otherwise:
  - 409 `anchor-pending`: an item the server lacks; the client retries after an ack covers it, at most 3 times;
  - 409 `anchor-gone`: an empty range.
- The server computes `quote` from its own projection. The client's quote is advisory; the server's is returned.
- If any character of the new range would be covered by more than 32 anchored comments, the answer is 409 `too-many-overlapping`, an O(C log C) sweep at create.
- Caps: 2,000 records per doc, 60 operations per principal per minute (429), and a quote of at most 10,000 characters (413).

**Quote-only create (REST, CLI, agents)** runs one search with A§13's thresholds (8-character minimum, 0.8 context similarity, with the round-1 suffix fix in `similarity`). It needs a unique best match, otherwise 409 `quote-ambiguous` or `quote-not-found` (`findQuote` in `packages/core/src/tree-anchor.ts`). It never runs again.

**Client minting.** The composer seam mints at open, from the live selection through the pane's binding: `collabNodeMap.get(key)` gives a `CollabTextNode`, and the index is `getOffset() + 1 + offset` in `_parent._xmlText` (start assoc 0, end assoc -1). A block comment anchors the decorator's one embed. The spike shows these bytes equal the projection-minted ones (`tree-anchor.test.ts`).

**Import.** Positions are minted from `%%m:` markers in the import's own serverWrite (§13). Sidecar comments with no marker go through the quote-only path once. Export never reads `comments`.

## 5. The anchor engine

`packages/core/src/anchor-frame.ts` is pure; the DocDO runs it in its pre-GC `afterTransaction` hook for client frames and serverWrite origins (`DocComments` in `packages/sync/src/doc/comments.ts`). It is read-only: it collects changes, and `writeComments` flushes them after apply returns. The supported-liveness and never-jump scenes run against the real DocDO in the Node harness (`anchor-scenes.test.ts`, `anchor-integrity.test.ts`), with a fast-check of random concurrent edits (`anchor-lineage.test.ts`).

**Liveness predicates.** `preLive(x)`: `x.id.clock < beforeState[client]` and the item was live before this transaction (or deleted by it). `postLive(x)`: `!x.deleted`. A *survivor* is preLive and postLive. `frameNew(x)`: `x.id.clock ≥ beforeState[client]`.

**Token modes.** One flattened walk visits each block before its children; a decorator is atomic.
- `text` mode, used for gap maps: characters, plus a decorator fingerprint (nodeName plus its sorted attributes, which include the register key). Format maps, linebreak maps and block boundaries are skipped.
- `full` mode, used for lost places: adds the property-map attributes (including linebreaks), formats, and a block-open token (its attributes). Attributes are read at their pre-frame or post-frame values.

### 5.1 Indexes (in memory, rebuilt from records)

- **EP.** Endpoint item id → anchored comment ids.
- **MI.** Lost member runs, the two bounds of a re-homed place, and the block of a re-homed place with no live bound (an empty restored block), → orphan ids.
- **AI.** The ancestor blocks of each orphan's segment lists → orphan ids (depth ≤ 32).

EP and MI are disjoint clock spans per client, so a lookup is a binary search. The overlap cap bounds each item's fan-out in EP to 32. It does not bound MI: disjoint comments under one deleted run or block all name that same member. The decision's sharing rule (§5.4) bounds it instead, by group: MI is keyed by group (orphans whose lost places have the same segments and members), so a struct shared by k orphans names one group. Each client's spans are a treap, so a record update costs O(log S) to find its place plus the spans it touches, and only the touched spans are counted (`stats.index`).

### 5.2 Anchored comments: only when the transaction deletes an endpoint

Each delete range in `txn.deleteSet` is looked up in EP. Comments whose endpoints survive are never visited, so typing inside or at the edges of a range costs nothing and writes nothing. For each hit comment:
1. **Gap map (I4).** For each deleted endpoint, walk the flattened order both ways to the nearest survivors (at most 4,096 structs per direction). Let D be the text-mode tokens of the preLive-but-not-postLive items in the gap, and I those of the frameNew postLive items.
   - If D == I, map the endpoint by offset.
   - Otherwise let p = LCP and s = LCSuffix, with p + s ≤ min(|D|, |I|). If the comment's part of the gap occurs exactly once in D and exactly once in I, map it if it lies wholly in D[0, p) or in D[|D|−s, |D|).
   - Otherwise apply the *wrap rule*, which reads I as D with tokens removed. A run I[j, j+n) equal to the part can be the part in such a reading when I[0, j) fits in order into D before the part and I[j+n, |I|) fits in order into D after it. Map onto that run if it is the only such run, and if no other occurrence of the part in D could be that same run in a reading. Otherwise do not map: never a guess.
   - Accept the mapping only if the whole new range, in text mode, equals the pre-frame range. Then re-mint.
   - This carries V1 format split and join, Enter (the end may move into the new block), soft break, a join, and the markdown inline shortcuts. A shortcut that wraps the commented text (`**`, `_`, `~~`, `` ` ``, `==`, a `[text](url)` link) makes Lexical delete the text with its delimiters and reinsert it as a new node, so D is I plus the delimiters, and neither the prefix nor the suffix holds the comment. The wrap rule maps it, even when the commented text recurs later in the same text node, which Lexical then deletes and reinserts in the same gap. It adds no new target: the run is frame-new, between the same survivors, the only run the comment's text can be, and the comment's text the only passage that run can be. The whole-range check still applies. A frame that leaves one of two identical passages, with either one a valid reading, maps neither copy.
   - The coordinator amendment (2026-10-04) ratifies this rule as the amendment to decision §4.2. When the comment's text is ambiguous in the rewritten span, no run is the only reading and the comment orphans (P2 #9). The commonest honest case is a link whose URL contains its label: D holds the label twice, once in the brackets and once in the URL, and I holds it once.
2. **Survivor shrink (I3b).** Otherwise, re-mint each deleted endpoint onto the nearest surviving unit inside the pre-frame range, walking inward. Replacement text typed at a deleted edge is not adopted. Whitespace alone does not count: when only spaces the comment covered survive (a text diff keeps the separator between two words deleted together across a bold), the comment takes the lost path instead (T4.3 check).
3. **Lose (§5.3).** If no survivor exists, the comment takes the lost path. A walk over budget orphans it with no `lost`.

### 5.3 Losing the text

**Members.** M is the set of preLive structs of the pre-frame range that this transaction deleted, each lifted to its outermost ancestor deleted in this same transaction. Members are whole structs, the granularity at which Yjs's UndoManager restores: a struct is split at every deletion boundary, so it holds only characters deleted together. Inside a block (any list but the root), M also takes the siblings this transaction deleted next to the list's first and last member, up to the nearest item it did not delete, within one 4,096-struct walk shared by every list (over it, the comment is detached with no `lost`): the text node's property map, and uncommented text deleted in the same stroke. An undo restores those into the same place, so a lifted place re-homed into an empty restored block (§5.5) reads exactly as `pre` once refilled. Root-level places never lift, so they keep the plain rule.

**Segments.** For each list that holds top-level members, the segment is `(left, last]`: `left` is the item immediately left of that list's first member (or the list start), and `last` is the list's last member. Segments are in flattened order.

**Signature.** `pre` is the full-mode tokens of the preLive items, with their full subtrees, from each list's first member to its last, in flattened order (so a survivor between two members, such as the property map of a text node a bold split off inside the comment, reads as the reattach walk reads it; T4.3 check), with [a, b) the comment's span inside it, hashed to 128 bits of SHA-256.

**Outcome.** If the segments' live tokens already equal `pre` (a same-frame undo), reattach. Otherwise write `status: 'orphaned'`, `quote` = the pre-frame text, positions unchanged, and `lost`. Over budget, or more than 512 member runs, orphans with no `lost`: permanently detached, the safe failure.

**Why an honest retype cannot reattach.** By F2, an insert by a replica that has seen the deletion lands after the tombstone run that ends at or after `last` (the extension above ends `last` at the run's end), so it is outside the segment. That includes text typed at the comment's old spot and new blocks inserted after a deleted block, which in flattened order come after its whole subtree. The exception is a place that a lift re-homed into a restored block (§5.5): when a text deletion and its paragraph's deletion reach the server as one frame and the paragraph alone is restored, typing the exact passage there reattaches the comment (P2 #2).

**Why an undo does reattach.** By F3, an undo or redo copy lands between `item.left` and `item`, inside `(left, last]`. Redo chains behave the same way, and a restored block's children sit inside the restored block, which is itself inside the segment.

### 5.4 Reattach (I5)

**Trigger.** A frame-new item whose `origin` or `rightOrigin` falls in an MI run, or a frame-new list item with neither, whose parent block is in MI. F3 points undo copies' right origins at members and a lifted copy's origin at a re-homed bound; a stale peer's insert into the span points there too. When the restored block is empty, the first copy into it has neither origin nor right origin (F3: no neighbour has a copy in the new parent), so the block itself is the trigger (§5.5). A frame-new item also triggers through its enclosing blocks: each block's right origin is looked up in MI, at most 32 blocks up and each block once per frame. An undo copy of a deleted block whose parent survives names the original as its right origin (F3), so text a later undo puts back inside a restored member block reaches the orphan even though its own origins name copies. This is the case when a text deletion and its paragraph's deletion reach the server as one delete-only frame (§6): the place is the whole paragraph, the first undo restores the paragraph without the text and fails the check, and the second undo refills it. Each group is checked at most once per frame. Orphans with an identical segment set share one walk, read up to the group's longest `pre`, and the walk's length and signature are looked up among the group's `pre` signatures (decision §4.4), so a forged frame naming a member shared by k orphans costs one short walk and no per-orphan work; only orphans whose signature matches are re-minted (`anchor-cost: 500 disjoint comments…`).

**Check.** Walk each segment, plus the full subtrees of its live items, in full mode, with a budget of 4,096 + 4n structs, stopping as soon as the stream is longer than `pre.n`.
- On an equal length and signature, re-mint the start and end on the live units at [a, b) and set `status: 'anchored'`.
- A failed check writes nothing.

The panel described a token-by-token comparison that stops at the first mismatch. A 128-bit signature cannot be compared token by token, so the spike stops at the stream length instead; the bound is the same (`4,096 + 4n`), and the forged one-item frame in the cost test stops after two structs for its whole group. The measured cost (§5.6) did not need a prefix-hash array.

### 5.5 Lift (an orphan's place inside a block this transaction deletes)

AI is looked up for each deleted block in `txn.deleteSet`. While still pre-GC:
- compute the outer lost place around the outermost deleted block (§5.3), shared by every orphan under it;
- store the old `pre` as `inner = {at: k, list, pre}`, where k is the token offset of the old place inside the outer stream and `list` the token of its list's block-open.

When the outer place matches (the block was restored), the inner place is re-homed in the restored copy: between the live children of the same list around offset k, splitting a merged character run if k falls inside it. Its MI trigger is those two bounds (F3: a later undo traces its copies' origin and right origin to them). If the restored list has no live children, both bounds are null and the place is the whole list; its trigger is the list's block, reached by a frame-new list item with no origin and no right origin under it. The check is unchanged: the list's live items must read exactly as `inner.pre`. Nesting is limited to depth 3, and only single-segment places lift; deeper or cross-block orphans become permanently detached.

### 5.6 Cost (I7), by mechanism

| Mechanism | Bound per frame | Counted by |
|---|---|---|
| Guard | O(F · log N) over the frame's structs and delete ranges | — |
| EP lookups | one binary search per delete range | `stats.lookups` |
| Hit comment | ≤ two 4,096-struct gap walks + one 4,096-struct member extension (§5.3) + two range walks (≤ 4,096 + 4 × 10,000) + one loss emission + one check (`COMMENT_BUDGET`), × ≤ 32 comments per deleted endpoint | `stats.structs`, `stats.comments` |
| Lift | one emission per deleted outer block, shared by every orphan under it; the writes are one per lifted orphan, bounded by the 2,000-record cap | `stats.structs` |
| Reattach trigger | one MI search per frame-new struct's origin and right origin, one for its parent block when it has neither, and one per enclosing block's right origin (each block once per frame, ≤ 32 deep); one check per segment-set group, ≤ 4,096 + 4n structs, stopping past n tokens; a re-mint per orphan whose signature the walk matches | `stats.structs`, `stats.comments` |
| Decorator fingerprints | each historical attribute value stepped over is a counted visit of the walk reading it, so a long history fails safe to orphaned at that walk's budget | `stats.structs` |
| Index maintenance | per record written after the flush: O(log S) to find its spans (S the client's spans), plus the spans it touches | `stats.index`, also in `stats.structs` |
| Records | written only on a re-mint or a status change | — |

Never per frame: a whole-doc projection, an LCS, a store scan, a container scan, or a mirror apply. Within a frame, comments that share a gap or a lost place share its walk and tokens: the engine caches them per frame, since the doc does not change while a frame is read.

The counters (`anchor-cost.test.ts`): on a 2,000-comment, 500-orphan doc a single-key insert or delete visits zero structs and zero comments; a frame deleting one character shared by 32 comments visits 32 comments within 32 × 64 structs; a forged one-item frame inside the place 500 orphans share (one deleted run, or one deleted paragraph) checks one group in at most 8 structs, with work identical to 5 orphans; a decorator's attribute history is counted and stops at the walk budget; and a re-mint's index updates touch the same spans whether its client has 10 or 1,900 other indexed spans.

The workerd CPU per frame (T4.2; `scripts/measure-converter.mjs`, run by CI's "Converter in workerd" step on the DocDO's comments module, a note with 2,000 comments and 240 long orphans; budgets in METHOD.md):

| Frame | CPU per frame | Budget |
|---|---|---|
| A single key, touching no endpoint (300 frames) | 0.07 ms | 0.5 ms |
| Deleting and retyping a character 32 comments share, 31 re-minted (50 frames) | 1.4 ms | 10 ms |
| A forged one-item frame inside a long orphan's lost place (100 frames) | 0.1 ms | 1 ms |
| Deleting a paragraph that holds 500 comments, 500 orphan records written (5 frames) | 12–18 ms | 100 ms |
| Deleting the paragraph that holds 500 orphans' lost place, 500 lifted records written (5 frames) | 8 ms | 100 ms |

The last two are output-proportional and bounded by the 2,000-record cap; before the per-frame caches it was 228 ms, every orphan walking the paragraph's gap and lost place on its own.

## 6. Client

**Frame discipline** (honest-client transport; `groupPending` in `packages/core/src/group-pending.ts`, sent by `Replay` in `apps/web/src/host/collab/replay.ts`; the doc session wraps its provider's sync handler and update handler, so the package needs no patch):
- Each local Yjs transaction's update is kept separately, as `AckLedger.#pending` already does.
- On recovery or reconnect, before answering step 1, the client replays pending updates as separate frames, coalescing only runs of insert-only updates or runs of delete-only updates. An update that both inserts and deletes goes alone. A deleting update is never merged with another update's inserts.
- The client then sends step 2, which arrives inert. It holds only the client's own structs and the delete set: the DocDO may have written comment records under R while the replay ran, and a step 2 echoing them would be refused by the guard (a).
- From a socket's open until that step 2, local writes are held behind the replay, also on the socket after a replay cut off by a close: a write sent live before the server's step 1 is processed would reach the DocDO ahead of the backlog it depends on and be closed 4420 as a missing dependency.
- Replay is paced to at most 40 frames per second, below the 300-per-5-s rate limit.

The discipline matters only for honest users and ruling 18. Safety (I1–I8) never depends on it: a client that ignores it can at most keep a comment on identical text in the identical place.

**Paint.** The client resolves positions with `followUndoneDeletions = false` and paints with CSS Custom Highlights (SP10, §11). It runs the same pure §5.2 engine read-only on every applied transaction as an overlay until the server's `a:` record arrives, so a bold never blinks the highlight. Orphans show `quote` in the thread list, marked as detached.

**Refusals.** A 4409 takes the existing discard-and-rebind path (A§10.5); `unresolved` reads "Your last change could not be saved. Reconnecting to the saved note."

## 7. Accepted limitations (P2 register)

1. Live text that ends up inside a deleted span (a concurrent peer, or a mixed transaction) blocks reattachment until a later copy arrives after it is removed. In that state, typing exactly the deleted text in exactly that spot can reattach the comment.
2. When a paragraph is deleted after its commented text and both are undone, an exact retype at the restored spot after the first undo can reattach the comment (the open bounds of a lift). If the text was the paragraph's whole text, the restored paragraph is empty and that spot is the whole paragraph: typing the passage into it, with the same formats, reattaches the comment there.
3. A forged frame that deletes and retypes identical text in one frame keeps the comment on identical text in the identical place.
4. An undo of a partial trim does not regrow the highlight. The comment stays on its surviving text.
5. Undoing an adjacent older deletion inside a segment, or anything over budget, leaves the comment detached.
6. Version restore re-mints a detached comment from the version (T6.2): on the restored units at the span the version recorded, only when they read exactly as they did then. A version captured while the comment was detached does not reattach it.
7. Dragging a block or cut-and-paste orphans the comment.
8. Orphans whose lost place spans blocks, or is nested deeper than 3 lifts, do not lift; deleting their block detaches them.
9. **Ambiguous text inside a rewritten span** (coordinator amendment, 2026-10-04; the decision's register). When one frame rewrites a span in which the comment's text occurs more than once, so that the rewritten text could be either occurrence, the comment orphans rather than guess. Examples, each a test asserting the orphan:
   - a link shortcut whose label also appears in its URL: `link-label-in-url-orphans-the-comment`;
   - a frame that leaves one of two identical passages: never-jump "a frame that keeps one of two identical passages never picks one for the comment".

   The same shapes keep the comment when the text is unambiguous: `link-label-not-in-url-keeps-the-comment`, the wrapping-shortcut scenes, and `markdown-wrap-keeps-first-of-two-identical-passages`, where position in the node decides.
10. Importing a moss sidecar drops a comment's `imageUrl` and `imageUrls`: the text and thread import, the attached images do not (T4.1 check P2). Carrying them needs the media admission of T3.2s for each URL.
11. A quote-only create compares at most 32 characters of the caller's prefix and suffix, and a quote that occurs more than 1,000 times is ambiguous (`MAX_QUOTE_MATCHES`), so one search stays bounded (T4.1 check P1).
12. A sidecar import runs at most 100 quote-only searches (`MAX_IMPORT_SEARCHES`) over one projection; later position-less entries are dropped, earliest `createdAt` first (T4.1 check P1, attempt 3).
13. Comment writes may fill only 80% of the state cap (`COMMENT_STATE_SHARE`), counting each record and anchor as encoded, quote included; past it, create answers 413 `doc-cap` and import drops the later records. The remaining 20% is the typing headroom, so comments never make a note uneditable (T4.1 check P1, attempt 3).

None of these moves a comment to different text or to another occurrence.

## 8. Disposition of every finding

Every finding in `.panel/T4.0-review-history.md` (six rounds and two commit security reviews) and every panel-review break on C1, C2 and C3 that touches an adopted part. "Test" names the spike test that proves it, or the follow-on task's red-first test.

| Source | Finding | Disposition |
|---|---|---|
| R1 P1 | A partly held forged struct splices its tail into the latest comment record | I1: the tail lands beside its own client's held predecessor; an R struct is refused (a). Test: guard "tail splices at R's and the DocDO's latest clocks" |
| R1 P1 | The classifier loops on cyclic parents | I7: the guard follows no references. A cycle parks or throws in Yjs and is purged (I2). Test: "parent cycles and right origins that name each other are purged" |
| R1 P1 | `similarity` ignored the common suffix | Kept fixed, create-only (I6). Test: `tree-anchor.test.ts` similarity |
| R1 P1 | A stale quote plus a later format collapse orphans the comment | No quote fallback for positioned anchors (I6); format splits are gap maps (I4). Test: the bold scenes |
| R1 P2 | Root delete strands replies | T4.4: root delete promotes the oldest reply, with the anchor and resolution, in one writeComments call. Test: T4.4 "deleting a root with replies keeps the thread anchored under the promoted reply" |
| R1 P2 | Notifications for agent principals | T4.4: user principals only. Test: T4.4 "mentioning an agent writes no notification row" |
| R2 P1 | A held left origin hid a missing right origin | (b) for R; any other missing dependency is closed 4420 before apply (I2). Test: "a missing right origin beside a held left origin" |
| R2 P1 | Refreshed anchors lived in memory until the save tick | I8. Test: T4.1 "restart between a deletion and its undo: the comment still reattaches" |
| R2 P2 | Stale evidence, empty log | This table and §10 |
| R3 P1 | The quote fallback moved a comment to another occurrence | I6. Test: never-jump "two identical lines" |
| R3 P2 | The cost note ignored the quote's context | No context is stored; records are written only on a re-mint or status change (§5.6) |
| R4 P1 | A stale peer's insert was taken for an undo | I5 compares the whole place. Test: never-jump "a stale peer typing inside the deleted span"; identical text in the identical spot is P2 #1 |
| R4 P1 | Delete and retype in one frame re-anchored | Frame discipline (§6). Test: "offline: delete it, then retype it identically"; a forged frame is P2 #3 |
| R4 P1 | Delete and undo in one frame stayed orphaned | Gap map, D == I. Test: "delete then undo, in the same frame" |
| R5 P1 | Batched in-range edit plus deletion, then undo, never reattached | Discipline plus `pre` over the members (the typed X is preLive in the deleting frame). Test: "offline: type inside it, delete all of it, undo" reattaches as `brXown` |
| R5 P2 | A split elsewhere plus delete-and-retype in one frame re-mints | Separate frames under the discipline; a forged frame is P2 #3 |
| R5 P2 | The restore candidate search does not backtrack | Not applicable: there is no candidate search |
| R5 P2 | A stale peer typing the exact deleted text there reattaches | P2 #1, and the ruling 18 clarification |
| R6 P1 | A fully held struct with a missing dependency parks and the classifier admits it | I2: a missing dependency is closed 4420 before apply, and a purge follows every applied frame. Test: "a fully held struct with a forged missing origin is closed 4420 and nothing parks" |
| R6 P1 | Delete, undo, redo, undo in one frame stays orphaned | Gap map over the frame's live copies. Test: "delete, undo, redo, undo: frame by frame, and as one frame" |
| R6 P2 | The cost note understated per-frame work | §5.6, counted. T4.2 records the workerd CPU budget |
| Security review | `refreshAnchors` does whole-doc work on every frame | I7. Test: `anchor-cost.test.ts`; T4.2 workerd budget |
| Security review fe3c2f8 | Forged undo copies around new text attach another person's comment | I5. Test: never-jump "forged edge copies around new text" |
| C1 §1 P2 | Compaction snapshots parked structs | I2: compaction after the purge. Test: "a frame with a missing dependency is closed 4420 before apply; a forced compaction and a restart leave nothing parked" |
| C1 P1 | A forged copy chain placed far from the lost text | Not adopted: no right-origin identity; placement decides. Test: never-jump "a forged item whose origin is a distant live item" |
| C1 P1 | An index re-mint lands on surviving text | Not adopted: I4 targets only frame-new items. Test: never-jump "an identical paste over a different occurrence" |
| C1 P1 | A batched format split plus a keystroke orphans | The gap is bounded by survivors, so a keystroke elsewhere is outside D and I; under the discipline the split travels alone. Test: T4.2 fast-check over random concurrent edits |
| C1 P1 | Batched in-range edit plus block deletion, then undo | Segments over full member subtrees plus the discipline. Tests: "block delete then undo", "offline: type inside it…" |
| C1 P1 | Cross-block delete then undo | Per-list segments. Test: "cross-block delete (after an Enter inside it) then undo" |
| C1 P1 | Anchor work grows with comment count | EP plus the 32 overlap cap. Test: cost "one character shared by 32 comments" |
| C1 P2 | A decorator swap carries a block comment through U+FFFC | Decorator fingerprints. Test: never-jump "a decorator swapped for a different one" |
| C2 P1 | The mirror judge's inert-frame bypass | The mirror is dropped; the guard runs on every sync frame. Test: T4.1 "an inert step 2 carrying an R struct is refused 4409" |
| C2 P1 | Same-frame delete plus identical retype keeps the comment | Discipline; a forged frame is P2 #3 |
| C2 P1 | The lost place leaves out a deleted block's children | Segments include full member subtrees. Tests: block and cross-block undo |
| C2 P1 | A batched interior edit, deletion and undo leaves a partial range | Survivor rule (I3b) plus `pre` over the members. Test: "offline: type inside it…" |
| C2 P1 | Container-indexed rechecks are not frame-bounded | MI trigger only. Test: cost "a forged one-item frame naming a lost member" |
| C2 P2 | A delete-only frame never rechecks | P2 #1 and #5 |
| C2 P2 | The lift's open bounds let a retype reattach | P2 #2 |
| C2 P2 | An adjacent older undo blocks reattachment | P2 #5 |
| C3 P1/P2 | Endpoint envelopes, unseen comments, lineage rows, companion-doc restore | Not applicable: no lineage declarations or companion doc |
| T4.0 check P1 | A markdown shortcut that wraps the commented text orphans it, though the shortcuts are on the supported list | The wrap rule (§5.2). Tests: "a markdown shortcut that wraps its text" for `**`, `_`, `~~`, `` ` ``, `==` and a link; never-jump "a frame that keeps one of two identical passages" |
| T4.0 check P1 (round 3) | The wrap rule orphans a comment after a shortcut when its text recurs later in the same text node | The wrap rule maps through the readings of I as D minus tokens, not a unique occurrence (§5.2). Test: "markdown-wrap-keeps-first-of-two-identical-passages"; the never-jump guard stays |
| T4.0 check P2 (round 3) | Typing `==marked==` then a space in the real app drops the word | Outside T4.0 (it changes no editor code): a PROGRESS follow-up owned by T3.3 (inline markdown shortcuts) |
| T4.0 check P1 (round 4) | A link shortcut orphans the comment when its label also appears in the URL | P2 #9 under the coordinator amendment: ambiguous text in a rewritten span fails safe. Tests: `link-label-in-url-orphans-the-comment`, and `link-label-not-in-url-keeps-the-comment` for the unambiguous case |
| T4.0 check P2 (round 4) | §10 cited the earlier wrap-rule runs | §10 cites each round's red and green runs |
| T4.0 check P1 (round 5) | A comment on a paragraph's whole text stays detached after deleting the text, then the empty paragraph, then undoing both: the first undo restores an empty block, so the re-homed place has no bound and the second undo's copies name no origin | Two rule changes, the check unchanged (I5). §5.4/§5.5: a frame-new list item with neither origin, under the empty re-homed block, triggers the check. §5.3: inside a block, members extend over the frame's adjacent deletions, so the refilled block reads exactly as `pre` (the text node's property map came back with the text). Tests: `lift-empty-paragraph-undo-restores-comment`, "lift: a comment on part of a paragraph whose whole text is deleted…", "lift: the deletion also takes an uncommented neighbour…"; retyping into the empty restored block is P2 #2 |
| T4.0 check P1 (round 6) | A text deletion and its paragraph's deletion made offline reach the server as one delete-only frame, so the place is the whole paragraph; after both undos the passage reads as before but nothing triggers the check (the second undo's copies name only the first undo's copies) | §5.4: a frame-new item also triggers through its enclosing blocks' right origins, which for an undo copy of a member block name that member (F3). The check is unchanged (I5). Tests: `offline-lift-empty-paragraph-coalesced-deletes-undo-restores-comment` and `offline-lift-partial-text-coalesced-deletes-undo-restores-comment`; a retype after the first undo is P2 #2 |
| T4.0 check P2 | MI fan-out is not bounded by the overlap cap | §5.1, §5.4: the sharing rule, by group. Test: T4.2 "anchor-cost: 500 disjoint comments orphaned by one deleted run…" |
| T4.0 check P2 | Attribute history is read outside the walk budget | Test: T4.2 "anchor-attribute-history-obeys-walk-budget" |
| T4.0 check P2 | SpanIndex maintenance is O(spans of the client) and uncounted | Test: T4.2 "anchor-index-maintenance-is-frame-bounded" |
| T4.0 check P2 | The pending test cannot fail if compaction moves back into the update handler | Test: T4.1 "mixed-pending-frame-compacts-only-after-purge" |
| T4.0 check P2 | Ruling numbering collides with T5.0's rulings 16 and 17 | The comment ruling is restart ruling 18, with its trace row R18 |
| C3 P2 | Region-diff prefix mapping keeps a comment on replacement text | V1's text diff keeps the common prefix as survivors, so typing over a commented selection shrinks the comment to those characters (P2 #4 family); the gap map's prefix rule needs the comment's whole part inside the common prefix and unique in both |

## 9. Architecture edits landed with this review

- A§13: "SP7 is the classifier" and the 0.5 re-anchor threshold are dropped; the reserved writer and the frame engine replace them; the 0.8 / 8-character thresholds stay, create-only.
- A§5.1: gate 2b's R checks join the `onMessage` order; compaction moves out of the update handler to after the pending purge; the anchor indexes join the in-memory state rebuilt from storage.
- A§22: SP7 is closed as not needed; SP10 is answered.

## 10. Spike evidence

| Claim | Tests | Runs |
|---|---|---|
| Guard (a)–(d), the history's raw fixtures, an honest step 2 with R tombstones, and a 300-run fast-check that every comments item is R | Guard (a)–(d), the history's raw fixtures and the honest step 2: `packages/sync/test/harness/comments-docdo.test.ts` ('T4.1 gate 2b in the DocDO'). The 300-run fast-check: `packages/sync/test/harness/comments-guard.test.ts` | Historical spike evidence, from when the deterministic cases ran in `comments-guard.test.ts`. Red (stubs): [37221588284](https://github.com/brsbl/moss-multi/actions/runs/37221588284). Green: [37222799391](https://github.com/brsbl/moss-multi/actions/runs/37222799391) at `38e3ac2`, and the final head |
| Pending purge: a missing dependency closed 4420 before apply (4409 for guard violations), then a forced compaction and a restart leave nothing parked, and a release frame integrates nothing | `packages/sync/test/harness/comments-guard.test.ts` ('T4.0 pending purge'), against the DocDO harness | same |
| F1–F4 | `yjs-facts.test.ts` | same |
| Supported liveness: bold and unbold before, inside, across and after; Enter before and inside; a soft break; a Backspace join; a markdown shortcut beside it, and one wrapping it for each of `**`, `_`, `~~`, `` ` ``, `==` and a link, and one wrapping the first of two identical passages; delete then undo in separate frames, one frame and DURDU; block, cross-block and lifted undo; the two offline replays | `anchor-scenes.test.ts` (real @lexical/yjs V1 editors with Y.UndoManager) | same. Round 2, the wrapping shortcuts: red [37236080357](https://github.com/brsbl/moss-multi/actions/runs/37236080357), green [37237010575](https://github.com/brsbl/moss-multi/actions/runs/37237010575). Round 3, the first of two identical passages: red [37238240291](https://github.com/brsbl/moss-multi/actions/runs/37238240291), green [37238542630](https://github.com/brsbl/moss-multi/actions/runs/37238542630) |
| P2 #9, ambiguous text in a rewritten span: a link whose URL contains its label orphans the comment, and the same link with a URL that does not keeps it | `anchor-scenes.test.ts` (`link-label-in-url-orphans-the-comment`, `link-label-not-in-url-keeps-the-comment`); never-jump "a frame that keeps one of two identical passages" | Round 4: red [37239929915](https://github.com/brsbl/moss-multi/actions/runs/37239929915) at `ac3d7a6` (the scene written as a keep fails on "expected 'orphaned' to be 'anchored'", so the rule orphans it); green as an orphan, with the unambiguous link kept, in [37240230366](https://github.com/brsbl/moss-multi/actions/runs/37240230366) at `8c7ead5` |
| Lift into an empty restored block: a comment on a paragraph's whole text, or on part of it, after the text and then the empty paragraph are deleted and both undone; and a deletion that also took an uncommented neighbour | `anchor-scenes.test.ts` (`lift-empty-paragraph-undo-restores-comment` and the two "lift:" scenes) | Round 5: red [37261579001](https://github.com/brsbl/moss-multi/actions/runs/37261579001) at `e52a434` and [37263167727](https://github.com/brsbl/moss-multi/actions/runs/37263167727) at `dbd2f8d` ("expected 'orphaned' to be 'anchored'"); green [37263932639](https://github.com/brsbl/moss-multi/actions/runs/37263932639) at `7820261`, with the honest retype into the emptied paragraph still orphaned; the full lane runs on the final head |
| Offline lift: a text deletion and its paragraph's deletion replayed as one delete-only frame, then both undone, for a paragraph's whole text and for part of it | `anchor-scenes.test.ts` (`offline-lift-empty-paragraph-coalesced-deletes-undo-restores-comment`, `offline-lift-partial-text-coalesced-deletes-undo-restores-comment`) | Round 6: red [37268923121](https://github.com/brsbl/moss-multi/actions/runs/37268923121) at `62fb5e3` (both "expected 'orphaned' to be 'anchored'"); green [37269247551](https://github.com/brsbl/moss-multi/actions/runs/37269247551) at `a50f561`; the full lane runs on the final head |
| Never-jump and integrity | `anchor-integrity.test.ts` | same |
| Cost by counters | `anchor-cost.test.ts` | same |
| Kept pieces: one projection, binding minting, the create-time search | `tree-anchor.test.ts`, `group-pending.test.ts` | same |
| SP10 paint: zero-mutation highlights, overlap, underline, geometry, hit-test, and that a live Range collapses when Lexical replaces a text node | `e2e/selftest/highlight-paint.spec.ts` (kept from r1; green in Chromium and Linux WebKit in [37194962320](https://github.com/brsbl/moss-multi/actions/runs/37194962320)) | runs first in every e2e shard; round 4's full lane, both engines: [37240239525](https://github.com/brsbl/moss-multi/actions/runs/37240239525) at `8c7ead5` |

The workerd CPU budget, the DocDO wiring of the guard and engine, REST, paint and notifications belong to T4.1–T4.4.

## 11. Paint (SP10)

- **Highlights.** One `Highlight` per moss color, `moss-comment-0`, `-3` and `-4` (user, agent, external), plus `moss-comment-hover` and `moss-comment-active` for the underline states, styled in host CSS from the tokens in `MarkdownEditor.css:831–904`. A thread filtered out by `commentThreadFilterAtom` is not added.
- **Rebuilt, never kept.** A pass in the same task as each editor update that moves text (T4.3: a deferred pass left one frame painted on collapsed ranges), and a requestAnimationFrame pass after each comments-map change and filter change, resolves every anchor to Lexical points (`$getAnchorAndFocusForUserState`), then to DOM positions, and replaces the ranges. SP10 shows a live Range collapses when a text node's data is replaced, which is how Lexical writes text.
- **One registry per document.** `CSS.highlights` is global, so a module-level registry merges every pane's ranges into each named highlight.
- **Decorators** get `comment-highlight-active` and `comment-decorator-hover` on their `[data-block-decorator-key]` wrapper, a DOM class, not a tree write.
- **Hit-testing.** `commentsAtPoint(x, y)` takes the caret position under the pointer and asks each painted range `isPointInRange`.
- **Nothing reaches the doc.** No MarkNode and no `__commentIds` ever enter the synced tree; `__commentIds` joins `EXCLUDED_FIELDS` on both sides.

## 12. Moss's UI, identity and notifications

**The adapter.** Moss finds comments by walking the tree for `MarkNode`s or decorator `__commentIds` at 17 touch points, grouped into eight adapter functions in `apps/web/src/host/comments/adapter.ts`, reached through `@moss-multi/host/comments` seams (vendor paths under `desktop/src/renderer/`):

| Adapter function | Moss sites at the pin |
|---|---|
| `liveAnchorIds(noteId)` | `editor/plugins/CommentAnchorTrackerPlugin.tsx:47`, `:108–110`; read by `panels/CanvasAreaContent.tsx:286`, `prompt/CommandPaletteOverlay.tsx:284` |
| `targets(noteId)` | `editor/components/CommentGutter.tsx:40`, `:128` |
| `commentsAtPoint(x, y)` | `editor/components/CommentUIWrapper.tsx:76`, `:217`, `:484–493`; `editor/components/CommentPopover.tsx:964` |
| `anchorTarget(id)` | `CommentUIWrapper.tsx:264`, `:295` |
| `commentsOnDecorator(nodeKey)` | `CommentUIWrapper.tsx:439`, `:653` |
| `paint.setActive(id)` / `paint.setHover(id)` | `editor/plugins/CommentPlugin.tsx:137`, `:277–330`; `CommentUIWrapper.tsx:110`, `:154`; `editor/utils/comment-hover-state.ts:24, 41` |
| `create(payload)` | `CommentPlugin.tsx:203` `CREATE_COMMENT_COMMAND`; minted at `MarkdownEditor.tsx:2869`, posted at `:2998` |
| `mutate(op)` | `CommentUIWrapper.tsx:536–640` |

A per-pane observer projects `Y.Map('comments')` into moss's `noteCommentsMapAtom` (`shared/src/state/note-atoms.ts:114`); a short pending overlay keyed by the client-proposed id shows a new comment until the server's record arrives.

**REST** (under `/api/docs/:id/comments`, one access resolver, the shared 404): create, reply, edit and delete (author only; thread delete is the root author's), resolve, react (one grapheme, ≤ 20 distinct per comment), and `GET /api/docs/:id/people` (names for the owner and grant holders only). Anonymous callers get 401 "Sign in to comment".

**Identity.** `author` is always the server principal id. Records carry ids, never names or emails. Readers without a grant see other authors as "Collaborator".

**Mentions** use moss's encoding, with a `@person:Name U+2062 <principalId>` kind added in the same seam.

**Notifications (T4.4).** After a create or reply, the Worker writes rows for mentioned user principals who can open the doc and for the root's author on a reply, never for the actor and never for an agent (`notifications.userId` is a user FK). Recipients are re-checked against the live grant.

**Root delete** promotes the oldest reply in one writeComments call: it takes the root's anchor (`a:<id>` is re-keyed), `resolvedAt` and `resolvedBy`, loses its `parentId`, and the other replies are re-parented to it.

**Typed text under a changing thread (T9.61; DEVIATIONS row 44).** Moss clears a thread view's boxes whenever its root id changes, and a promotion changes it, so on a bound note the view hands its text back first. At every commit of an open thread view: if the records held the thread's first comment at the previous commit and do not hold that same record under that id now (the same id and author and, unless it was this window's own comment the server had not written yet, the same `seq` and `createdAt`; an edit, a reaction, a resolve, a reopen and a promotion keep these, a record written again under a deleted id does not), or the person could comment then and cannot now, the reply box's text and an edit's unsaved text move to this window's held store (`host/comments/held.ts`), and the boxes, edit mode and the delete confirmation are cleared, in that commit. The pane offers each held text back with one sentence, Copy and Dismiss until dismissed. The invariant: a typed text is in exactly one place, a box of a view whose first comment is still the record it was typed under, or the held store; text moves from a box to the store and never back, and reaches a box only through the person's keyboard. Nothing is stored or sent; the store is one window's memory.

## 13. Import and export

**Moss interchange import** (T4.1, reused by T7.4) runs as one serverWrite: moss's `$processCommentMarkers` produces MarkNodes; each id's ranges are recorded over the mark-transparent tree; the tree is cleaned (MarkNodes unwrapped, `__commentIds` cleared); then, right after the tree diff and in the same turn, positions are minted from the live doc and the records written through `writeComments`. A root with several marker pairs gets one anchor from its first pair's start to its last pair's end. Replies whose root has no anchor are dropped, as moss prunes them.

**Export** (default, CLI pull, Copy markdown) is clean by construction; as defense in depth, `exportDocMarkdown`'s mirror unwraps any MarkNode and clears any `__commentIds`. L1 asserts zero `%%m:` and zero `{%c:` across the corpus.

## 14. Owner decisions recorded (under delegation, for confirmation at the M4 hand-off)

1. Cmd+Z does not undo creating a comment; Delete in its popover removes it. PRODUCT says programmatic writes create no undo step.
2. Commenters cannot attach images to comments, because PRODUCT reserves uploads to editors.
3. Readers without a grant see other commenters as "Collaborator".
4. A deleted comment is orphaned and comes back only onto identical text in the identical place, as clarified in PRODUCT restart ruling 18 (2026-10-04).

## 15. Comments on part of a picture

A comment on a picture can cover part of it. It is the block comment a picture already takes (§4), plus one field on its root record, `area: {x, y, w, h, picture}`: the part, each from 0 to 1 of the picture from its top-left, and `picture`, a short key of the picture's source when the part was drawn (`packages/protocol/src/picture-area.ts`). Nothing new goes in the note body and the anchor (`a:`) is unchanged, so the anchor engine, version restore and an older client treat it as a whole-picture comment; the field rides on every copy of the record.

- **Writes.** Only the DocDO writes `area`, with the rest of the record, at create (`POST .../comments` with `area`) and when its author reshapes it (`PATCH .../comments/:id` with `{area}`, the author's alone like an edit). It is rounded to four decimals and clamped into the picture; anything else is `400 bad-area`, and a comment not on a picture `400 not-a-picture` (`409` on a reshape). A reply has no area. A promoted reply takes the root's `area` and `pictureLabel` with its anchor, even on a server that reads nothing else of them. A reshape to the same part is no change: it saves nothing and leaves "Picture changed". A tab sends the key of the picture it drew the part on (`area.picture`, taken when the drag or keyboard pick begins, or the edge drag starts); if that picture was replaced before the write lands, the write is `409 picture-changed`, so a part never lands on a picture its author did not see, and her words stay in the box to mark the part again.
- **The picture's name.** Every root on a picture records `pictureLabel`, the picture's alt text or else its file name when the comment was made (at most 200 characters; also on import). A detached thread shows it in moss's quote place ("Detached · “The pattern”"), as a picture has no words to quote.
- **Agents.** The comment list adds `picture {src, alt}` to a root on a picture, with `copy` and `copies` when the note holds several pictures with that source (the copy's place among them in reading order; the CLI prints `(2 of 3)`), `area` and `pictureChanged` to one with a part, and `pictureLabel` to every root on a picture, so a detached one still says which picture and which part (`moss-multi comments` prints `was on picture "<name>" area x,y,w,h`). A create may name the picture by its source instead of positions, `anchor: {kind: 'block', picture}`, the one search a block comment has (an empty source names the note's only picture; `409 picture-not-found` or `picture-ambiguous` otherwise). `moss-multi comment <doc> <text> --picture <src> --area x,y,w,h`.
- **A replaced picture.** The comment stays on the picture block; when the block's source no longer matches the key it was drawn on, it is listed `pictureChanged` and its card says "Picture changed". Reshaping it draws it on the picture as it is now.
- **Agent edits.** A picture whose file is found once in the note before an edit and once after it is the same picture, whatever changed around it: it is matched by its file first, before any rule about place or alt text, so it keeps its item and its comments through a new alt text, a caption added beside it or words rewritten around it (`sameFiles` in `packages/core/src/reconcile.ts`). When keeping its item would keep a block it moved past, such as a caption, from keeping its own, the picture is made anew instead and its comments follow its file, so what someone is typing in that block stays. Moved to another parent, such as another table cell or out of a table, it is made anew, and the comments on the old one follow it to the new one in the same write (`#followPictures` in `packages/core/src/anchor-frame.ts`). Otherwise, a push or reconcile that changes a picture's alt text or its source, but not both, updates the same picture in place when it is the only changed picture and stands in the same place, between the same neighbours or alone in the same table cell, so its comments stay (marked "Picture changed" when the source changed). A new source the note already held, or an old one it still holds, is never such a rename: that file's picture is elsewhere, so two pictures swapped between the same words keep their own comments. Anything less clear is replaced as before and its comments detach: a comment never moves to another picture (`renamedPicture` in `packages/core/src/reconcile.ts`). Copies are counted by file over the whole note. Copies of one picture whose number an edit changes cannot be told apart, so none of them keeps its place and their comments detach, named by their picture (`unsureCopies`); a row or paragraph holding one keeps its own items, so a row copied with its picture keeps the words in the original row. A comment on a picture the edit deleted never moves by place onto a picture made beside it: it follows its file, or detaches. Copies whose number stays the same are matched whole, as words are, so a copy moved past an edited caption makes that caption anew and what someone was typing in it is lost (a known limit, rare).
- **Import and files.** A `comments.json` entry's `area` (and `picture` key, when it has one) and `pictureLabel` are kept on import, as every other field (a label is taken from the picture only when the entry has none), and a file-backed note keeps them through moss's read and save of its `comments.json` (seams in `markdown-layers.ts`, `comment-import.ts` and `comment-export.ts`), and through a deleted root's promotion of its oldest reply (`note-atoms.ts`). No write but a reshape changes a part: an edit, a reply, a resolve or a reopen keeps it.
- **Client.** Add comment on a picture's bar waits for a click (the whole picture, as before) or a drag (a part); the keyboard picks one with the arrows and Shift+arrows, and Escape or a press elsewhere stops. The part shows moss's comment highlight token in a multiply blend over the picture at rest, and moss's block lines (`.comment-decorator-hover`, `.comment-highlight-active`) on its top and bottom edges on hover and open; dark mode keeps the light token's values, as the dark ones would tint the picture. The gutter icon stands at the part's top. The author gets the part's edges while it is open (`apps/web/src/host/comments/PictureAreas.tsx`); a drag saves only when it finished and changed the part, and a cancelled one puts it back. Under a finger an edge takes a drag only after a tap has chosen it (it then shows a bar), so a scroll that starts on an edge scrolls. A keyboard nudge saves half a second after the last key, or at once when the box or the page goes. A part's lines light only for its own comment. moss keeps a closed box's unsent words per block, so on a picture they are set aside with the part they were written on and come back on it: the next keyboard pick starts there. A gutter icon's card that would cover the part opens just below it when there is room, as in a narrow pane or on a phone; otherwise where moss puts it. On a phone a tap opens moss's full view, whose Comment closes it and starts the pick on the picture in the note: on the block each picture in the view came from, kept through swipes and arrivals, never one found by its address, and only while that block still holds the picture and it is the one on screen (a reader gets none); a long press shows the picture's bar with Add comment (`apps/web/src/host/media/lightbox-actions.tsx`, `picture-touch.tsx`).
- **For readers of the files.** The server's `comments.json` (a push's answer and `GET .../moss`) gives every root on a picture `picture {src, alt, copy?, copies?}` (the picture as the note writes it, and which copy when it holds several), `area` when it is on a part, and `pictureLabel`, so an agent reading the note's files knows which photo and which part, also in a table cell, where no marker can go. Moss ignores them; a pushed `comments.json` without them, or with older ones, changes nothing and does not count as a changed comment.
- **Switch.** Drawing and showing parts is the `picture-areas` experiment (`packages/protocol/src/experiments.ts`), read only by the paint and Add comment (`apps/web/src/host/comments/areas-switch.ts`). Off, a comment on part of a picture paints, stands in the gutter and opens as a comment on the whole picture, Add comment opens moss's box at once, and the server keeps the part, which shows again when the switch is on. The server, the list and the CLI never read the switch. `apps/web/src/host/comments/picture-areas-way-back.test.ts`, the switch's way-back test, checks that comments on parts stay readable and unchanged with the switch off and show their parts again when it is on; `packages/sync/src/picture-areas-way-back.test.ts` checks a board edited with the switch off and on the build before it.
- **A moved picture.** Cutting a picture, or any edit that removes one, detaches its comments as for words, and the DocDO remembers, in memory, who removed it (the person and their sign-in session), which picture it was (as the comment's anchor named it) and its source, while the comment stays detached, however often a later edit detaches it again; attached anywhere, or its thread deleted, it forgets. The tab that cut it keeps that cut: an id of its own it puts on the clipboard beside the editor's copy, and the pictures it took with their comments (`apps/web/src/host/comments/picture-cut.ts`, `model.ts`); a cut she undoes is dropped. The first paste of that clipboard, its id on it, into the same note ties each picture it put in to the one the cut took, by their order and source; a copy, another clipboard, another note, a second paste, or a paste that puts in other pictures ties nothing. Pasted back so, a picture keeps its source as it was: a web picture is not uploaded again. Once every write is acknowledged, the tab sends `FOLLOW_MESSAGE` with each comment, its new picture and the one its cut took, in frames of `FOLLOW_MAX`, and again on a new socket until the comments are moved. The DocDO counts each frame in the socket's write rate and moves them in one write, each once, only for who removed it and only for that removal, only while it is still detached and not deleted, and only onto a live picture with the very same source that this person put in; the area and the name come with it. Anything else stays detached, named by its picture. Undo still reattaches in place: a comment moved so keeps the place the cut lost it from, so that undoing the paste and then the cut puts it back on the picture where it was. A picture moved within one edit whose file is found once in the note before it and once after it needs no paste: its comments follow it in that edit (Agent edits above), from any writer.
- **Limits.** A picture moved into another note leaves its comments detached in the first, named by the picture they were on; so does a cut whose DocDO restarted before the paste was asked about. Undo brings them back with their parts. Restoring a version that brings back a deleted picture re-mints its detached comments on it as it does for words (limitation 6 in §7: only on what reads exactly as the version recorded it), and each keeps its part, which stays on its record. A whole-picture comment records no picture key, so it is never marked "Picture changed". The label is the picture's name when commented on; a later rename does not change it.

## 16. Comment words kept on the device

Words typed in a comment box, reply box or edit are kept on the device as they are typed, sealed, in the comment journal: a second instance of the journal unsent note text uses (`apps/web/src/host/collab/unsent/journal.ts`, its own key prefix and at most 64 KB a page), written in the same moment as the keystroke, each record over its own copy (`apps/web/src/host/comments/kept.ts`). A record is one opening of one box on one page: closed and opened again, a box starts a new record, and the earlier one stays to be offered. Each change counts a revision. A send is a record of its own, under the id it proposed, naming the opening and revision it took, until the server confirms it.

- **Offered, never restored.** When she opens a note, what pages that are gone left of it, this page's openings of it from before the note opened, and this page's refused sends are offered back in the note's held card (`held.ts`, cause `kept`, with the kind of box and when she wrote them) to copy, until she dismisses it. Nothing is put back in a box and nothing is sent by itself, so nothing posts twice or in the wrong place. A send that did land while its answer was lost is not offered: the note holds a comment of hers under its id (for an edit, her comment holds its words). An opening's words that a send took unchanged are offered once, as the send. A live page's records are its own: a page holds a lock while it lives, and only a gone page's records are taken, once.
- **When a record goes.** The server confirms the send (and its opening's record goes with it if unchanged since that revision; sends are matched by page, opening and revision, never by their words), she empties the box or cancels the edit (and the box's refused sends on this page go with it), she dismisses the card, or a sign-out succeeds. An edit typed back to its stored words while an earlier save is in flight still needs a save, and is kept. Never on a thread closed or switched, a note closed, or a send refused.
- **Sign-out.** Kept words make it ask first, with the line it has for unsent edits. The comment journal is looked at on its own, so a page still starting, or a store that cannot say what it keeps, still asks. What the device keeps, note text and comment words in every tab, goes only once the server has ended the session (`sign-out-guard.ts` `signedOutHere`); a sign-out that fails keeps everything.
- **Storage.** Note text comes first: when storage refuses a note copy, this page's comment copies give way and the note copy is tried again; their words stay in the page's boxes and cards. A write that storage refuses, or one over the page's share, keeps the copy written before it. Words offered back that cannot be written again keep the copy they came from. Either way the card's words are then in this page alone, and a reload or a closed tab asks first.
- **Limits.** A box's words are offered by themselves, not with what they were on: she pastes them where she chooses. Words typed in the first moments of a page, before its key is ready, are written once it is. A note open in two panes of one page offers the other pane's open box when the second opens. The 64 KB share is a page's own: other tabs' comment copies are not capped together, so many open tabs can fill storage between them, and only the page writing note text gives way. With storage full, a closed box's words wait in its page for the note to open again, and a reload then does not ask first.
