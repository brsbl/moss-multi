// Experiments: each new feature ships behind a switch a person turns on in Settings, off by default.
// One registry, read by every app and by CI. The rule every entry keeps:
//   1. Its content is ordinary Moss content plus fields older code ignores.
//   2. Off, or in an app without the switch, the content shows in its off view and stays editable.
//   3. Editing it there keeps the experiment's data, and turning the switch back on restores the full view.
//   4. Its way-back test makes content with the switch on, edits it with the switch off, turns it back on and checks
//      that no words, pictures, comments or data are lost.
// Only entry points and special presentation read a switch (a menu item, a slash command, a layout). The server
// stores each person's switches and never reads one; packages/sync, the converter and the CLI never import this file.

export interface Experiment {
  /** Stable: stored per person on the server. Lowercase words joined by hyphens. */
  id: string;
  /** The switch's label in Settings. */
  name: string;
  /** The Moss v2 milestone it belongs to. */
  milestone: number;
  /** One sentence: what its content looks like with the switch off. Shown under the switch. */
  off: string;
  /** The repo path of its way-back test. */
  wayBack: string;
}

export const EXPERIMENTS: readonly Experiment[] = [
  {
    id: 'sheet-page',
    name: 'Sheet pages',
    milestone: 1,
    off: 'A Sheet opens as an ordinary note with a table, and several pictures dropped at once go into one cell.',
    wayBack: 'packages/sync/src/sheet-way-back.test.ts',
  },
  {
    id: 'picture-areas',
    name: 'Comments on part of a picture',
    milestone: 1,
    off: 'A comment on part of a picture shows on the whole picture, and its part is kept.',
    wayBack: 'apps/web/src/host/comments/picture-areas-way-back.test.ts',
  },
];

export const EXPERIMENT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const EXPERIMENT_ID_MAX = 40;
/** How many switches the server keeps for one person, known or not (a newer build's are kept too). */
export const EXPERIMENTS_MAX = 64;

export const isExperimentId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= EXPERIMENT_ID_MAX && EXPERIMENT_ID.test(value);

/** The switches a person has set, from the server's answer: well-formed ids with a boolean, nothing else. */
export function parseExperiments(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, on] of Object.entries(value)) if (isExperimentId(id) && typeof on === 'boolean') out[id] = on;
  return out;
}
