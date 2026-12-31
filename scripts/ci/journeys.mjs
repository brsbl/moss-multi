// Journey groups (A§20): the e2e job runs one shard per engine and group, each on its own stack. A journey
// belongs to the group whose id prefix matches the longest whole segment of its file name; plan.mjs refuses a
// journey in no group, so a new journey is never silently left out of CI. Dependency-free: plan.mjs and
// e2e/playwright.config.ts both import it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const JOURNEY_DIR = fileURLToPath(new URL('../../e2e/journeys', import.meta.url));

/** The whole-suite shard of a grep dispatch (no group filter). */
export const ALL = 'all';

/** @type {Record<string, string[]>} */
// Every group's estimate must fit the shard budget below (`plan.mjs budget`); split a group when it does not.
// Every group also needs a leg that every lane runs: a lane without @slow legs still plans a shard for each group,
// and a group of @slow legs alone plans no test there, which fails its shard (e2e/lib/reporter.ts).
export const GROUPS = {
  // Chrome, auth and invites.
  shell: ['j00-shell', 'j07', 'j10', 'j19'],
  // The owner's own note loop by touch on a phone, a phone's pictures, and Moss in a narrow desktop panel (shell's
  // WebKit shard is full).
  phoneLoop: ['j10-phone-loop', 'j10-narrow-panel', 'j10-phone-pictures'],
  // Sharing.
  share: ['j08'],
  // A share link to a note opened by someone with notes of their own (T9.54).
  linkNotes: ['j08-link-notes'],
  // Live access changes: demotion, removal, link revocation, sign-out.
  access: ['j09'],
  // Server import against UI paste, and the protocol round trip.
  import: ['j00-import', 'j00-roundtrip'],
  // Persistence and co-editing; also any new j01 journey until it is placed.
  editing: ['j00-persist', 'j01'],
  // Sharing a note, presence and undo between peers.
  coedit: ['j01-coedit', 'j01-presence', 'j01-undo'],
  // A peer's Enter or block change under a waiting caret (T9.47): idle and ranges; keys in flight; what must not change.
  caret: ['j01-caret'],
  caretFlight: ['j01-caret-flight'],
  caretKeep: ['j01-caret-keep'],
  // A block removed while a co-editor's words in it are unseen keeps them: the loss cases, nobody else typing, a tab on
  // the previous protocol; Cmd+Z after a kept line and removed tables, callouts and tab panels; every other block removal.
  keep: ['j01-keep'],
  keepUndo: ['j01-keep-undo', 'j01-keep-tables'],
  keepBlocks: ['j01-keep-blocks'],
  // Code, HTML and formula fields across joins, moves and removals; auto-linking on long words.
  registers: ['j01-registers', 'j01-autolink'],
  // Typing in a 40,000-line note against a small control (T3.B13); comments on blocks and what a comment composer
  // keeps (the meaning and media WebKit shards are full).
  large: ['j01-large'],
  // Comments on blocks and what a comment composer keeps (large was full).
  commentDrafts: ['j15-comments-drafts'],
  // Comment words kept on the device and offered back (meaning's WebKit shard was full).
  commentsKept: ['j15-comments-kept'],
  // Comments on part of a picture: drag, click, keyboard and touch; at rest, open and reshaped.
  pictureAreas: ['j15-picture-areas'],
  // Large markdown pastes, up to 2 MB, each landing whole for a peer.
  paste: ['j01-paste'],
  // Pastes of very many short blocks, into an empty note and between two paragraphs.
  pasteblocks: ['j01-paste-blocks'],
  // One large list or nested list pasted: about 10 MB of state in one block, in batches and frames under the cap.
  pastelist: ['j01-paste-list'],
  // One 5,000-row table pasted.
  pastetable: ['j01-paste-table'],
  // Pastes just past the size cap, with and without payloads, refused whole.
  pastecap: ['j01-paste-cap'],
  // A paste past the cap only with the deleted blocks' payloads the server still counts, refused whole.
  pasteheld: ['j01-paste-held'],
  // A paste cut short near the cap by another writer, rolled back: the notice, convergence, undo and a resumed rollback.
  pastetail: ['j01-paste-tail'],
  // A peer's edits while a large paste is checked, its redo after a peer's new block, and a check list's order.
  pasterace: ['j01-paste-race', 'j01-paste-check'],
  // Typing, pastes, compositions and code, HTML and formula fields at a note's text limit, refused in the window (T9.63).
  limittyping: ['j01-limit-typing'],
  // Keys at a note's structure limit, refused in the window; a Backspace there still lands (T9.63).
  limitstructure: ['j01-limit-structure'],
  // Titles and properties.
  title: ['j02'],
  // A doc's connection: drops, stalls, limits.
  session: ['j03'],
  // Unsent edits kept on the device: sent once when Moss opens again, after a closed, reloaded or killed tab.
  unsent: ['j03-unsent'],
  // Kept edits that cannot be sent, offered back: access, Trash, the size limit, the protocol, another account.
  unsentRefused: ['j03-unsent-refused'],
  // Hibernation and wake, including the staging canary's owner-route leg (T8.D).
  hibernation: ['j04'],
  // The app framed by another site: a listed one signed in, an unlisted one refused (the shell shard was full).
  frame: ['j07-frame'],
  // Trash, folders, vaults, export.
  workspace: ['j05', 'j06', 'j13', 'export'],
  // The notes panel's Shared section (T9.97).
  sharedSection: ['j13-shared-section'],
  // A note restored from Trash while the Trash view's read of it is on its way, and a row pressed again after a failed read.
  trashRestore: ['j05-restore'],
  // Media, embeds and the demo note.
  media: ['j11', 'j14'],
  // Sheets: one picture per cell, shared widths, column moves under a typist, stacked rows (media's shards are full).
  sheet: ['j23'],
  // A Sheet's rows stacked in narrow panes (sheet's WebKit shard is full).
  sheetStacked: ['j23-sheet-stacked'],
  // Comments and agents.
  meaning: ['j15', 'j18'],
  // The built CLI against the stack.
  cli: ['j18-cli'],
  // The CLI's pushes into notes being typed in (cli's WebKit shard is full).
  agents: ['j18-agents'],
  // The folder-watch daemon and sync against the stack.
  sync: ['j18-sync'],
  // The pilot's Mac and Linux replicas, with the Mac offline (T7.P3).
  replica: ['j18-replica'],
  // Version history: the History view, restore under a peer.
  history: ['j17'],
  // Deletions in Version history: who deleted what, the dot, and Restore (history's shard is full).
  deletions: ['j17-deletions'],
  // The quiet note shell: its cues, More actions entries and the footer's app menu (shell's WebKit shard is full).
  quietShell: ['j21'],
  // The quiet shell's composed states (quietShell's WebKit shard is full).
  quietComposed: ['j21-composed'],
  // Vault navigation through the app menu and Settings, where the vault is named, and search (quietShell's and
  // workspace's WebKit shards are full).
  vaultNav: ['j13-vault-nav', 'j12'],
  // Reactions, mentions, edit and delete, and the comment bell; sharing with an agent; the comments guard's raw
  // frames and offline comments (meaning's WebKit shard is full).
  social: ['j15-social', 'j08-agents', 'j15-comments-guard', 'j15-comments-offline'],
  // Text typed in a comment thread that the thread could not keep, offered back to its typist.
  heldText: ['j15-held-text'],
  // Suggest mode and the suggestions server.
  suggest: ['j16'],
  // A suggester's connection dropping and returning: what is refused, the cooldown, and where the text is afterwards;
  // one window's cuts, more windows, windows returning, fresh pages, and the cooldown's net (all @slow, so it shares
  // a shard with legs every lane runs).
  suggestDropCuts: ['j16-suggest-drop-cuts'],
  suggestDropTabs: ['j16-suggest-drop-tabs'],
  // A press on a refused Suggest window's notice that leaves an open comment thread alone (suggestDropTabs is full).
  suggestDropReply: ['j16-suggest-drop-reply'],
  suggestDropReturn: ['j16-suggest-drop-return'],
  // Fresh pages, the cooldown's net, and a reset in the middle of a heavy step: the server's check of a suggestion, an
  // automatic version, a push (T9.96). The cooldown and the reset are all @slow, so they share the fresh-page shard.
  suggestDropFresh: ['j16-suggest-drop-fresh', 'j16-suggest-drop-cooldown', 'j22-heavy-steps'],
  // Large pastes in Suggest mode: admitted whole or refused whole, one frame, one undo step.
  suggestPaste: ['j16-paste'],
  // Suggest-mode pastes over table cells, refused whole or struck; an undone split that reads as the body; a Review
  // window left open across an accept that keeps the originals (review's WebKit shard is full).
  suggestPasteCells: ['j16-paste-cells', 'j16-paste-undo', 'j16-review-kept'],
  // Reviewing suggestions: the panel, accept, reject and withdraw.
  review: ['j16-review'],
  // Strikes, joins, pastes and highlights made while suggesting, through the card and accept.
  reviewStrikes: ['j16-review-strikes'],
  // A review racing its card's preview (T8.2), apart so the review shard fits its budget.
  reviewRace: ['j16-review-race'],
  // Edit-mode wedges over the gap cursor and their previews; formulas committed while suggesting; the Suggest pane's
  // readouts when it settles; the card that offers back what a closed suggestion could not keep (suggest's WebKit
  // shard is full).
  suggestMarks: ['j16-marks', 'j16-readouts', 'j16-suggest-unsaved'],
  // The strike census: every block kind on each side of a boundary, every edge key and strike position.
  censusBlocks: ['j16-census-blocks'],
  censusNested: ['j16-census-nested'],
  censusEdges: ['j16-census-edges'],
};

/**
 * @param {string} file
 * @returns {string}
 */
const journeyId = (file) => (file.split('/').pop() ?? file).replace(/\.spec\.[cm]?[jt]s$/, '');

/**
 * The group of a journey file, or null when no prefix matches a whole segment of its id.
 * @param {string} file
 * @param {Record<string, string[]>} [groups]
 * @returns {string | null}
 */
export function groupOf(file, groups = GROUPS) {
  const id = journeyId(file);
  let best = null;
  let bestLength = -1;
  for (const [group, prefixes] of Object.entries(groups)) {
    for (const prefix of prefixes) {
      const whole = id === prefix || id.startsWith(`${prefix}-`);
      if (whole && prefix.length > bestLength) {
        best = group;
        bestLength = prefix.length;
      }
    }
  }
  return best;
}

/**
 * @typedef {{ file: string, group: string | null, slow: boolean, legs?: number }} Journey
 */

/**
 * Leg declarations in a spec's source: `test(` or `test.only|fixme|fail|slow(` with a literal title. A leg declared in
 * a loop counts once, so the count tracks added declarations, not runtime legs. A spec whose legs are made in loops
 * states the legs it runs in a line `// journey-legs: N`, and that number is its count.
 * @param {string} text
 * @returns {number}
 */
export const countLegs = (text) => {
  const stated = /^\/\/ journey-legs: (\d+)\b/m.exec(text);
  if (stated) return Number(stated[1]);
  return (text.match(/^[^\S\n\r\u2028\u2029]*test(?:\.(?:only|fixme|fail|slow))?\(\s*[`'"]/gm) ?? []).length;
};

/**
 * The journey spec files in `dir`, each with its group, whether any leg is tagged @slow, and its leg declarations.
 * @param {string} [dir]
 * @returns {Journey[]}
 */
export function readJourneys(dir = JOURNEY_DIR) {
  return readdirSync(dir)
    .filter((file) => /\.spec\.[cm]?[jt]s$/.test(file) && statSync(join(dir, file)).isFile())
    .sort()
    .map((file) => {
      const text = readFileSync(join(dir, file), 'utf8');
      return { file, group: groupOf(file), slow: /@slow\b/.test(text), legs: countLegs(text) };
    });
}

// Shard budget (T0.9d): a ready-PR shard's p95 must stay within 9 of its 13 minutes (30% headroom). The recorded
// minutes (scripts/ci/journey-minutes.json, written by scripts/ci/durations.mjs from recent full lanes) hold each
// journey file's p95 per engine, the shard's fixed cost (setup, stack boot, selftests) and a per-leg rate for files not
// measured yet. A group's estimate is the setup plus its files' minutes, each scaled up by legs declared since it was
// measured; `plan.mjs budget` (a checks step) fails CI when any group's estimate exceeds the budget.
export const SHARD_BUDGET_MINUTES = 9;
export const ENGINES = ['chromium', 'webkit'];
export const MINUTES_FILE = fileURLToPath(new URL('./journey-minutes.json', import.meta.url));

/**
 * @typedef {Record<string, number>} FileMinutes `legs` declared when measured, and p95 minutes per engine
 * @typedef {{ setup: Record<string, number>, perLeg: Record<string, number>, journeys: Record<string, FileMinutes> }} Minutes
 */

/** @returns {Minutes} */
export const readMinutes = (path = MINUTES_FILE) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * One journey file's estimated minutes in `engine`: its recorded p95 scaled by legs declared since, or the per-leg
 * rate when it has no record.
 * @param {Journey} journey
 * @param {string} engine
 * @param {Minutes} minutes
 */
export function fileMinutes(journey, engine, minutes) {
  const recorded = minutes.journeys[journey.file];
  if (!recorded) return minutes.perLeg[engine] * Math.max(1, journey.legs ?? 1);
  const growth = recorded.legs > 0 && journey.legs ? Math.max(1, journey.legs / recorded.legs) : 1;
  return recorded[engine] * growth;
}

/**
 * Each present group's estimated shard minutes per engine.
 * @param {Journey[]} journeys
 * @param {Minutes} minutes
 * @returns {{ group: string, engine: string, minutes: number, files: string[] }[]}
 */
export function shardEstimates(journeys, minutes) {
  const shards = [];
  for (const group of Object.keys(GROUPS)) {
    const files = journeys.filter((journey) => journey.group === group);
    if (files.length === 0) continue;
    for (const engine of ENGINES) {
      const total = files.reduce((sum, journey) => sum + fileMinutes(journey, engine, minutes), minutes.setup[engine]);
      shards.push({ group, engine, minutes: Math.round(total * 100) / 100, files: files.map((journey) => journey.file) });
    }
  }
  return shards;
}

/**
 * Why the estimates do not fit the budget; empty when every group fits.
 * @param {Journey[]} journeys
 * @param {Minutes} minutes
 * @param {number} [budget]
 * @returns {string[]}
 */
export function budgetProblems(journeys, minutes, budget = SHARD_BUDGET_MINUTES) {
  // A null in the record would count as zero minutes and pass any budget.
  /** @param {{ engine: string, files: string[] }} shard */
  const recorded = (shard) => Number.isFinite(minutes.setup?.[shard.engine]) && shard.files.every((/** @type {string} */ file) => {
    const entry = minutes.journeys?.[file];
    return entry ? Number.isFinite(entry[shard.engine]) : Number.isFinite(minutes.perLeg?.[shard.engine]);
  });
  return shardEstimates(journeys, minutes).flatMap((shard) => {
    if (!recorded(shard)) return [`${shard.engine}/${shard.group} has no recorded minutes: refresh scripts/ci/journey-minutes.json with scripts/ci/durations.mjs --write`];
    if (shard.minutes > budget) return [`${shard.engine}/${shard.group} is estimated at ${shard.minutes} min, over its ${budget}: split ${shard.files.join(', ')} across groups in scripts/ci/journeys.mjs`];
    return [];
  });
}

/**
 * Playwright `testMatch` for one group's shard: exactly its journey files, so no file can match two shards.
 * @param {string} group
 * @param {string} [dir]
 * @returns {RegExp[]}
 */
export function journeyMatch(group, dir = JOURNEY_DIR) {
  if (!Object.hasOwn(GROUPS, group)) throw new Error(`unknown journey group "${group}" (scripts/ci/journeys.mjs has ${Object.keys(GROUPS).join(', ')})`);
  const files = readJourneys(dir).filter((journey) => journey.group === group).map((journey) => journey.file);
  if (files.length === 0) throw new Error(`journey group "${group}" has no journeys in ${dir}`);
  return files.map((file) => new RegExp(`(?:^|[\\\\/])${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
}
