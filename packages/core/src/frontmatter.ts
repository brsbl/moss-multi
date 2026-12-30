// Properties are independent map entries; YAML exists only at the file boundary (A§10.4).
import jsYaml from 'js-yaml';
import * as Y from 'yjs';

const DUMP = { lineWidth: -1, noRefs: true, sortKeys: false, quotingType: '"' } as const;
export type Frontmatter = Record<string, unknown> | null;

/** Preserve moss's date strings, including dates nested in lists and mappings. */
function normalizeDates(value: unknown): unknown {
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  if (Array.isArray(value)) return value.map(normalizeDates);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalizeDates(entry)]));
  return value;
}

const EXPANSION_ERROR = 'Frontmatter expands past its budget';

/** Spends 1 a node and a string's or key's length from `budget`, throwing once it is gone (or on a cycle, if asked). */
function spendExpansion(value: unknown, budget: { left: number }, refuseCycles: boolean): void {
  const path = new Set<object>();
  const stack: { value: unknown; leave?: boolean }[] = [{ value }];
  while (stack.length > 0) {
    const { value: next, leave } = stack.pop()!;
    if (leave) {
      path.delete(next as object);
      continue;
    }
    budget.left -= typeof next === 'string' ? 1 + next.length : 1;
    if (budget.left < 0) throw new Error(EXPANSION_ERROR);
    if (!next || typeof next !== 'object' || next instanceof Date) continue;
    if (path.has(next)) {
      if (refuseCycles) throw new Error(EXPANSION_ERROR);
      continue;
    }
    path.add(next);
    stack.push({ value: next, leave: true });
    for (const [key, entry] of Object.entries(next)) {
      budget.left -= key.length;
      stack.push({ value: entry });
    }
  }
}

/**
 * jsYaml.load, refusing YAML whose aliases name more than 65,536 plus 4 per character of it (each node 1, each string
 * or key its length) or a cycle. Aliases share one parsed node, so a few bytes can name an exponential tree or many
 * copies of one long string, and js-yaml joins aliases into a string inside load when a flow sequence is a key: the
 * load counts what each alias names as it reads it, then the result is walked once more (as markdown-layers.ts's
 * split does).
 */
function loadWithinBudget(yaml: string): unknown {
  const aliases = { left: 65_536 + 4 * yaml.length };
  const parsed: unknown = jsYaml.load(yaml, {
    json: true,
    // An alias closes with no kind of its own and the node it names as its result.
    listener: (event, state) => {
      if (event === 'close' && (state.kind as string | null) === null && state.result !== null) spendExpansion(state.result, aliases, false);
    },
  });
  spendExpansion(parsed, { left: 65_536 + 4 * yaml.length }, true);
  return parsed;
}

/** A key YAML reads plainly, at the start of a line. */
const PLAIN_KEY = /^[A-Za-z0-9_][\w .-]*$/;
/** The first characters of a value that is plain text, not a quote, a collection, a block, an alias or a tag. */
const PLAIN_START = /^[^"'[{|>&*!%@`#]/;

/** Whether one `key: value` line is YAML by itself. */
function loadsAlone(line: string): boolean {
  try {
    jsYaml.load(line);
    return true;
  } catch {
    return false;
  }
}

/**
 * `yaml` with each `key: value` line whose plain value holds ": " and that is not YAML by itself written as one quoted
 * string, or null when it has none; every other line keeps its YAML. Such a line is not valid YAML ("description: How it's made: specs first"), though agents write it often; read
 * this way, it is the text it says. Must match markdown-layers.ts's splitFrontmatter seam.
 */
export function quoteColonValues(yaml: string): string | null {
  let changed = false;
  const lines = yaml.split('\n').map((line) => {
    const cr = line.endsWith('\r') ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    const colon = body.indexOf(': ');
    if (colon <= 0 || !PLAIN_KEY.test(body.slice(0, colon))) return line;
    const value = body.slice(colon + 2).trim();
    // Only a line that is broken on its own: "published: false # old: true" is YAML as it stands.
    if (!value.includes(': ') || !PLAIN_START.test(value) || loadsAlone(body)) return line;
    changed = true;
    return `${body.slice(0, colon)}: ${JSON.stringify(value)}${cr}`;
  });
  return changed ? lines.join('\n') : null;
}

/** The YAML inside a fenced block, or `yaml` itself. */
function innerYaml(yaml: string): string {
  const fenced = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/.exec(yaml);
  return fenced ? fenced[1] ?? '' : yaml;
}

/** `yaml` loaded; YAML that does not load is read again with its colon values quoted (quoteColonValues). */
function loadLenient(yaml: string): { parsed: unknown; repaired: boolean } {
  try {
    return { parsed: loadWithinBudget(yaml), repaired: false };
  } catch (error) {
    const quoted = error instanceof jsYaml.YAMLException ? quoteColonValues(yaml) : null;
    if (quoted === null) throw error;
    return { parsed: loadWithinBudget(quoted), repaired: true };
  }
}

/** Accept both the old fenced storage format and YAML from a file's frontmatter block. */
function loadFrontmatter(yaml: string): Frontmatter {
  const { parsed } = loadLenient(innerYaml(yaml));
  if (parsed == null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Frontmatter must be a YAML mapping');
  return normalizeDates(parsed) as Frontmatter;
}

/** A Sheet (docs/design/sheet-page.md) is a note whose frontmatter says `page: sheet`. */
export const isSheetPage = (data: Frontmatter): boolean => data?.page === 'sheet';

export function parseFrontmatter(yaml: string): Frontmatter {
  try { return loadFrontmatter(yaml); } catch { return null; }
}

/** Order-insensitive equality for nested values; top-level order is tracked separately. */
const stable = (value: unknown): string => {
  // JSON writes NaN, ±Infinity and null all as null; tag the numbers it cannot encode.
  if (typeof value === 'number' && !Number.isFinite(value)) return `#${String(value)}`;
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
};

/** Duplicate order entries from concurrent additions are displayed once; missing keys have a stable fallback. */
export function frontmatterKeys(doc: Y.Doc): string[] {
  const map = doc.getMap('frontmatter');
  const order = doc.getArray<string>('frontmatterOrder').toArray();
  return [...new Set([...order, ...[...map.keys()].sort()])].filter((key) => map.has(key));
}

export function readFrontmatter(doc: Y.Doc): Frontmatter {
  const map = doc.getMap('frontmatter');
  const keys = frontmatterKeys(doc);
  return keys.length ? Object.fromEntries(keys.map((key) => [key, map.get(key)])) : null;
}

/**
 * A block only the colon-quoting read accepts, as the file wrote it (`yaml`), kept so the note's file gets it back
 * as written until a property changes. Only a file import writes it.
 */
const AS_WRITTEN = 'frontmatterAsWritten';

export function frontmatterYaml(doc: Y.Doc): string {
  const data = readFrontmatter(doc);
  if (!data) return '';
  const written = doc.getMap<string>(AS_WRITTEN).get('yaml');
  if (written !== undefined) {
    try {
      const kept = loadFrontmatter(written);
      if (kept && JSON.stringify(Object.keys(kept)) === JSON.stringify(Object.keys(data)) && stable(kept) === stable(data)) {
        return written.endsWith('\n') ? written : `${written}\n`;
      }
    } catch {
      // Not readable after all: the properties are written out.
    }
  }
  return jsYaml.dump(data, DUMP);
}

/** Apply only the values changed by this edit, in one transaction with its ordering intent. */
export function updateFrontmatter(doc: Y.Doc, before: Frontmatter, after: Frontmatter, origin: unknown): boolean {
  const map = doc.getMap('frontmatter');
  const order = doc.getArray<string>('frontmatterOrder');
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changed = keys.filter((key) => stable(before?.[key]) !== stable(after?.[key]));
  const desired = Object.keys(after ?? {}).filter((key) => after?.[key] !== undefined);
  const wanted = new Set(desired);
  const retained = new Set(Object.keys(before ?? {}).filter((key) => wanted.has(key)));
  const reordered = JSON.stringify(Object.keys(before ?? {}).filter((key) => retained.has(key))) !==
    JSON.stringify(desired.filter((key) => retained.has(key)));
  if (!changed.length && !reordered) return false;
  doc.transact(() => {
    const ordered = new Set(order.toArray());
    const appended: string[] = [];
    for (const key of changed) {
      const value = after?.[key];
      if (value === undefined) map.delete(key);
      else {
        map.set(key, value);
        if (!ordered.has(key)) {
          ordered.add(key);
          appended.push(key);
        }
      }
    }
    if (appended.length) order.push(appended);
    if (reordered) {
      // Ordering conflicts cannot delete values. Concurrent order inserts are deduplicated on read.
      const others = frontmatterKeys(doc).filter((key) => !wanted.has(key));
      order.delete(0, order.length);
      order.push([...desired, ...others]);
    }
  }, origin);
  return true;
}

export function writeFrontmatterKey(doc: Y.Doc, key: string, value: unknown, origin: unknown): boolean {
  const before = readFrontmatter(doc);
  return updateFrontmatter(doc, before, { ...before, [key]: value }, origin);
}

/** File import replaces the properties together; interactive edits use updateFrontmatter's baseline. */
export function importFrontmatter(doc: Y.Doc, yaml: string, origin: unknown): boolean {
  const inner = innerYaml(yaml);
  const { repaired } = loadLenient(inner);
  const data = loadFrontmatter(yaml);
  let changed = false;
  doc.transact(() => {
    changed = updateFrontmatter(doc, readFrontmatter(doc), data, origin);
    const written = doc.getMap<string>(AS_WRITTEN);
    if (repaired && written.get('yaml') !== inner) {
      written.set('yaml', inner);
      changed = true;
    } else if (!repaired && written.has('yaml')) {
      written.delete('yaml');
      changed = true;
    }
  }, origin);
  return changed;
}

export function observeFrontmatter(doc: Y.Doc, listener: (data: Frontmatter, origin: unknown) => void): () => void {
  const map = doc.getMap('frontmatter');
  const order = doc.getArray<string>('frontmatterOrder');
  const changed = (transaction: Y.Transaction) => {
    const types: ReadonlyMap<unknown, unknown> = transaction.changed;
    if (types.has(map) || types.has(order)) listener(readFrontmatter(doc), transaction.origin);
  };
  doc.on('afterTransaction', changed);
  return () => doc.off('afterTransaction', changed);
}

/** Upgrade a replayed legacy snapshot before any caller declares its frontmatter root type. */
export function migrateFrontmatter(doc: Y.Doc, origin: unknown): void {
  if (!doc.share.has('frontmatter') || doc.getMap('frontmatterMigration').get('structured') === true) return;
  const legacy = new Y.Doc();
  let yaml: string;
  try {
    // Root constructors are local views, absent from the wire. Read the old sequence in a separate view.
    Y.applyUpdate(legacy, Y.encodeStateAsUpdate(doc));
    yaml = legacy.getText('frontmatter').toString();
  } finally { legacy.destroy(); }
  if (!yaml.trim()) return;
  const data = loadFrontmatter(yaml) ?? {};
  doc.transact(() => {
    const map = doc.getMap('frontmatter');
    for (const [key, value] of Object.entries(data)) if (!map.has(key)) map.set(key, value);
    const order = doc.getArray<string>('frontmatterOrder');
    const known = new Set(order.toArray());
    order.push(Object.keys(data).filter((key) => !known.has(key)));
    // Retain old wire items and mark the upgrade so a deleted map key never reappears on reload.
    doc.getMap('frontmatterMigration').set('structured', true);
  }, origin);
}

export function composeFrontmatter(yaml: string, body: string): string {
  if (!yaml.trim()) return body;
  return `---\n${yaml.endsWith('\n') ? yaml : `${yaml}\n`}---\n${body}`;
}
