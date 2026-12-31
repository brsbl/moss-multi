// Settings' Experiments section: one switch per entry of the experiments registry, each off until the person turns it
// on, with what its content looks like when it is off. Moss's Settings vocabulary (a micro label over a bordered card)
// and Note Intelligence's switch. Shown only when this build has an experiment and someone is signed in: a guest has no
// switches to set.
import { EXPERIMENTS, type Experiment } from '@moss-multi/protocol/experiments';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { experiments as store, type Experiments } from '../experiments.ts';

export function ExperimentsSection({ registry = EXPERIMENTS, experiments = store }: { registry?: readonly Experiment[]; experiments?: Experiments }): ReactNode {
  const { user } = useSyncExternalStore(experiments.subscribe, experiments.get, experiments.get);
  const [error, setError] = useState<string | null>(null);
  if (registry.length === 0 || user === null) return null;

  async function toggle(entry: Experiment): Promise<void> {
    setError(null);
    const outcome = await experiments.set(entry.id, !experiments.on(entry.id));
    // The last answer speaks: a later switch that went through clears an earlier one's error.
    setError(outcome.ok ? null : outcome.message);
  }

  return (
    <div data-collab-chrome="" className="space-y-2">
      <span className="text-micro font-medium uppercase tracking-wider text-ink-faint">Experiments</span>
      <div className="rounded-lg border border-border-subtle bg-surface-raised-card p-3">
        <ul className="space-y-3">
          {registry.map((entry) => {
            const on = experiments.on(entry.id);
            const label = `experiment-${entry.id}`;
            return (
              <li key={entry.id} className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p id={label} className="text-xs font-medium text-ink-default">{entry.name}</p>
                  <p id={`${label}-off`} className="text-xs text-ink-faint">Off: {entry.off}</p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-labelledby={label}
                  aria-describedby={`${label}-off`}
                  onClick={() => void toggle(entry)}
                  className="inline-flex h-6 w-7 shrink-0 cursor-pointer items-center rounded-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ink-default/15"
                >
                  <span
                    className={`pointer-events-none inline-flex h-4 w-7 items-center rounded-full border p-px shadow-inner transition-colors ${on ? 'border-accent-brand/50 bg-accent-brand' : 'border-surface-glass-border bg-surface-panel/70'}`}
                  >
                    <span
                      className={`block h-3 w-3 rounded-full bg-ink-inverse shadow-floating ring-1 ring-border-strong/30 transition-transform ${on ? 'translate-x-3' : 'translate-x-0'}`}
                    />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {error !== null && (
          <p role="alert" className="mt-2 text-xs text-ink-default">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
