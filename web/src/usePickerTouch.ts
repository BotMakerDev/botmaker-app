import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { NO_ZOOM, distance, midpoint, pinch, type Pt, type Zoom } from "./zoom";

/** Below this much movement (CSS px) a touch is a tap, sent where the finger landed. */
const SLOP_PX = 6;

/** How often a drag tells the PC where the finger is: it draws no faster than about this. */
const MOVE_MS = 50;

type CanvasPointer = React.PointerEvent<HTMLCanvasElement>;

interface Options {
  /** The size of the page the picture is of, in its own points. */
  width: number;
  height: number;
  /** Whether the PC hears the finger. Zooming works without. */
  live: boolean;
  /** Whether there is a canvas: none while the picture is hidden. */
  drawn: boolean;
  finger: (move: "down" | "move" | "up" | "cancel", x: number, y: number) => void;
  /** Told of each tap, after the PC, in the page's points. */
  onTap: (at: Pt) => void;
}

/**
 * The fingers on a picker's picture: one is the PC's, two zoom the picture. The first goes down on the PC at once, as a
 * finger held still opens a menu there, so a second one takes it back. The zoom is a transform of the canvas itself: a
 * point of the page is found from where the canvas is on the screen, whatever shrank, moved or zoomed it.
 */
export function usePickerTouch({ width, height, live, drawn, finger, onTap }: Options) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const zoom = useRef<Zoom>(NO_ZOOM);
  const pointers = useRef(new Map<number, Pt>());
  const pinched = useRef<{ zoom: Zoom; m0: Pt; d0: number } | null>(null);
  /** Set from a second finger until all are lifted: what is left of a pinch touches nothing. */
  const settling = useRef(false);
  /** The one finger: where it landed on the glass and on the page, and where it was last, on the page. */
  const touch = useRef<{ landed: Pt; from: Pt; at: Pt; moved: boolean; told: boolean } | null>(null);
  /** Put off until the last move told is {@link MOVE_MS} old. */
  const later = useRef<number | undefined>(undefined);
  const lastMove = useRef(0);

  const forget = useCallback(() => {
    window.clearTimeout(later.current);
    later.current = undefined;
    touch.current = null;
  }, []);

  // A line that dropped, or a box over the picture: the PC lets go of the finger by itself.
  useEffect(() => forget, [live, forget]);

  const setZoom = useCallback((to: Zoom) => {
    zoom.current = to;
    if (canvasRef.current) canvasRef.current.style.transform = `translate(${to.tx}px, ${to.ty}px) scale(${to.k})`;
  }, []);

  const onPage = (e: CanvasPointer): Pt => {
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(((e.clientX - box.left) / box.width) * width),
      y: Math.round(((e.clientY - box.top) / box.height) * height),
    };
  };

  /** Where a finger is in the unzoomed picture's box, the space the zoom is kept in. */
  const inBox = (e: CanvasPointer): Pt => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - box.left + zoom.current.tx, y: e.clientY - box.top + zoom.current.ty };
  };

  const tellMove = () => {
    const held = touch.current;
    later.current = undefined;
    if (!held) return;
    lastMove.current = Date.now();
    finger("move", held.at.x, held.at.y);
  };

  const takeBack = () => {
    const held = touch.current;
    forget();
    if (held?.told) finger("cancel", held.at.x, held.at.y);
  };

  // A canvas that goes takes its fingers along, whose lifting nobody hears; a new one has no zoom.
  useLayoutEffect(() => {
    pointers.current.clear();
    pinched.current = null;
    settling.current = false;
    takeBack();
    setZoom(NO_ZOOM);
  }, [drawn, setZoom]);

  const onPointerDown = (e: CanvasPointer) => {
    pointers.current.set(e.pointerId, inBox(e));
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (pointers.current.size === 2) {
      takeBack();
      settling.current = true;
      const [a, b] = [...pointers.current.values()];
      pinched.current = { zoom: zoom.current, m0: midpoint(a, b), d0: distance(a, b) };
      return;
    }
    if (pointers.current.size > 2 || settling.current) return;
    const at = onPage(e);
    touch.current = { landed: { x: e.clientX, y: e.clientY }, from: at, at, moved: false, told: live };
    lastMove.current = 0;
    if (live) finger("down", at.x, at.y);
  };

  const onPointerMove = (e: CanvasPointer) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, inBox(e));
    const start = pinched.current;
    if (start) {
      if (pointers.current.size < 2) return;
      const [a, b] = [...pointers.current.values()];
      const { offsetWidth, offsetHeight } = e.currentTarget;
      setZoom(pinch(start.zoom, start.m0, start.d0, midpoint(a, b), distance(a, b), offsetWidth, offsetHeight));
      return;
    }
    const held = touch.current;
    if (!held) return;
    if (!held.moved && Math.hypot(e.clientX - held.landed.x, e.clientY - held.landed.y) < SLOP_PX) return;
    held.moved = true;
    held.at = onPage(e);
    if (!held.told || later.current !== undefined) return;
    const since = Date.now() - lastMove.current;
    if (since >= MOVE_MS) tellMove();
    else later.current = window.setTimeout(tellMove, MOVE_MS - since);
  };

  const onPointerUp = (e: CanvasPointer) => {
    if (!pointers.current.delete(e.pointerId)) return;
    pinched.current = null;
    if (settling.current) {
      settling.current = pointers.current.size > 0;
      return;
    }
    const held = touch.current;
    if (!held) return;
    forget();
    const at = held.moved ? onPage(e) : held.from;
    if (held.told) finger("up", at.x, at.y);
    if (!held.moved) onTap(at);
  };

  /** The phone took the finger (a back swipe, a notification): never a tap. */
  const onPointerCancel = (e: CanvasPointer) => {
    if (!pointers.current.delete(e.pointerId)) return;
    pinched.current = null;
    settling.current = pointers.current.size > 0;
    takeBack();
  };

  /** A browser follows a tap with a mouse press, which would take the keyboard from the box the tap just opened. */
  const onMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => e.preventDefault();

  return { canvasRef, setZoom, handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onMouseDown } };
}
