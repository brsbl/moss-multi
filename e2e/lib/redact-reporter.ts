// Guards the public job log: a failed Playwright API request's error carries a "Call log" that lists every request
// header, its session cookie included, and the list, github, html and json reporters print or store that text. Rule:
// before any reporter reads a test's errors, this one rewrites them, so a call-log header line named `cookie` or
// `set-cookie` (any case) keeps its name and loses its value; every other character is unchanged. Playwright calls
// reporters in config order on the same result, so this must stay first in the reporter list.
import type { Reporter, TestCase, TestError, TestResult, TestStep } from '@playwright/test/reporter';

const ESC = '\x1b';
const REMOVED = ' <removed>';
const NAMES = ['cookie:', 'set-cookie:'];

const isSgrParam = (char: string | undefined): boolean => char === ';' || (char !== undefined && char >= '0' && char <= '9');

/** The index just past the ANSI SGR sequences (`ESC [` digits and `;` `m`) that start at `from`. */
function skipLeadingSgr(line: string, from: number): number {
  let at = from;
  while (line.startsWith(`${ESC}[`, at)) {
    let end = at + 2;
    while (isSgrParam(line[end])) end++;
    if (line[end] !== 'm') break;
    at = end + 1;
  }
  return at;
}

/** The index where the run of ANSI SGR sequences that ends `line` starts, never before `floor`. */
function trailingSgrStart(line: string, floor: number): number {
  let end = line.length;
  while (end > floor && line[end - 1] === 'm') {
    let at = end - 2;
    while (at >= floor && isSgrParam(line[at])) at--;
    if (at - 1 < floor || line[at] !== '[' || line[at - 1] !== ESC) break;
    end = at - 1;
  }
  return end;
}

function withoutCookieValue(line: string): string {
  let at = skipLeadingSgr(line, 0);
  while (line[at] === ' ' || line[at] === '\t') at++;
  if (!line.startsWith('- ', at)) return line;
  at += 2;
  const lower = line.slice(at).toLowerCase();
  const name = NAMES.find((candidate) => lower.startsWith(candidate));
  if (!name) return line;
  const kept = at + name.length;
  return line.slice(0, kept) + REMOVED + line.slice(trailingSgrStart(line, kept));
}

/** `text` with the value of every call-log `cookie` or `set-cookie` header line replaced by `<removed>`. */
export function withoutCookieValues(text: string): string {
  if (!text.toLowerCase().includes('cookie:')) return text;
  return text
    .split('\n')
    .map((line) => (line.endsWith('\r') ? `${withoutCookieValue(line.slice(0, -1))}\r` : withoutCookieValue(line)))
    .join('\n');
}

function scrub(error: TestError | undefined): void {
  if (!error) return;
  if (typeof error.message === 'string') error.message = withoutCookieValues(error.message);
  if (typeof error.stack === 'string') error.stack = withoutCookieValues(error.stack);
  if (typeof error.value === 'string') error.value = withoutCookieValues(error.value);
  scrub(error.cause);
}

function scrubSteps(steps: TestStep[]): void {
  for (const step of steps) {
    scrub(step.error);
    scrubSteps(step.steps);
  }
}

export default class RedactReporter implements Reporter {
  printsToStdio(): boolean {
    return false;
  }

  onTestEnd(_test: TestCase, result: TestResult): void {
    for (const error of result.errors) scrub(error);
    scrub(result.error);
    scrubSteps(result.steps);
  }

  onError(error: TestError): void {
    scrub(error);
  }
}
