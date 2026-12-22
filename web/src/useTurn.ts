import { useCallback, useEffect, useState } from "react";
import { leadCard, waiting } from "./status";
import type { RunStatusInfo } from "./types";

/**
 * How long a wait may be gone before its page closes. A run says it works again for the frame in which it reads no
 * screen, which your own taps cause: closing at once would drop what you were typing.
 */
export const LINGER_MS = 3000;

/** A wait of the shown run. */
interface Wait {
  run: string | null;
  /** What makes it another wait: the run, its question, its words. */
  key: string;
  /** What you need off its picture (the number to tap); "" when the host could not read it, or there is none. */
  caption: string;
  info: RunStatusInfo;
}

function waitOf(run: string | null, info: RunStatusInfo): Wait {
  const card = leadCard(info);
  return {
    run,
    key: JSON.stringify([run, info.ask?.id ?? null, card?.waits ? card.headline : null]),
    caption: card?.picture?.caption ?? "",
    info,
  };
}

/** Whether you left the page of `wait`: a number sent again under the same words is worth opening it for. */
function isLeft(wait: Wait, left: Wait | null): boolean {
  return left !== null && left.key === wait.key
    && (wait.caption === "" || left.caption === "" || wait.caption === left.caption);
}

export interface Turn {
  /** Names this wait; null when the shown run waits on nobody. */
  key: string | null;
  info: RunStatusInfo | null;
  /** Whether its page is open: at once for each new wait, until you leave it. */
  open: boolean;
  leave: () => void;
  reopen: () => void;
}

/**
 * What the shown run waits on you for, and whether its page is open. It stays through a lost connection, as the
 * statuses do: you leave the app to look a code up, and come back to what you had typed.
 */
export function useTurn(run: string | null, info: RunStatusInfo | undefined): Turn {
  const [held, setHeld] = useState<Wait | null>(null);
  const [left, setLeft] = useState<Wait | null>(null);
  const now = info && waiting(info) ? waitOf(run, info) : null;

  useEffect(() => {
    if (now) {
      setHeld(now);
      return;
    }
    const timer = window.setTimeout(() => {
      setHeld(null);
      setLeft(null);
    }, LINGER_MS);
    return () => window.clearTimeout(timer);
    // `now` is made anew at each render, so its parts say whether it changed; a status told while nothing waits is
    // none of them, or a busy run would keep the page open.
  }, [now?.key, now?.info]);

  // A question that is gone was answered, here or on the PC: only a wait on the screen lingers.
  const shown = now ?? (held?.run === run && held.info.ask === null ? held : null);
  return {
    key: shown?.key ?? null,
    info: shown?.info ?? null,
    open: shown !== null && !isLeft(shown, left),
    leave: () => setLeft(shown),
    reopen: useCallback(() => setLeft(null), []),
  };
}
