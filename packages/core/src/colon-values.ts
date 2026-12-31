// The one repair rule for a frontmatter line that is not YAML only because its plain value holds ": " (deviation 49),
// for the server's properties (frontmatter.ts) and moss's split of a note's file (markdown-layers.ts's colon-values seam).
import jsYaml from 'js-yaml';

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
 * this way, it is the text it says. markdown-layers.ts's splitFrontmatter seam reads a block with it too.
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

