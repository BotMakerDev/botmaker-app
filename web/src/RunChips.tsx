import { useEffect, useRef } from "react";
import type { RunEntry, RunStatusInfo } from "./types";
import { chipName } from "./runs";
import { waiting } from "./status";

interface Props {
  runs: RunEntry[];
  shownRun: string | null;
  statuses: Record<string, RunStatusInfo>;
  onPick: (run: string) => void;
  /** Shows every run at once; null with nothing to choose between. */
  onOverview: (() => void) | null;
  /** Opens the PC's bots, to start one; null from a host that offers none. */
  onAdd: (() => void) | null;
}

/** One chip per run of the PC, amber while it waits on you, then the way to start another. */
export function RunChips({ runs, shownRun, statuses, onPick, onOverview, onAdd }: Props) {
  const shown = useRef<HTMLButtonElement>(null);
  // Picked in the overview, by a swipe or by the host, the shown run's chip may be off the row.
  useEffect(() => shown.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" }), [shownRun]);

  if (runs.length === 0) return null;   // the page itself offers to start one
  return (
    <div className="chips" role="group" aria-label="Runs">
      {onOverview && <button aria-label="All runs" onClick={onOverview}>▦</button>}
      {runs.map((run) => {
        const here = run.id === shownRun;
        const waits = waiting(statuses[run.id]);
        return (
          <button
            key={run.id}
            ref={here ? shown : undefined}
            className={waits ? "chip waits" : "chip"}
            aria-current={here || undefined}
            aria-label={waits ? `${chipName(runs, run)}, waits for you` : undefined}
            onClick={() => !here && onPick(run.id)}
          >
            <span className={`dot ${run.state}`} />
            <span className="chip-name">{chipName(runs, run)}</span>
          </button>
        );
      })}
      {onAdd && <button aria-label="Start a bot" onClick={onAdd}>+</button>}
    </div>
  );
}
