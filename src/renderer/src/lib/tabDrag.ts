import { useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { reorderTabs } from './sessions';

/**
 * Drag-to-arrange for the session tab strip.
 *
 * A press only becomes a drag after 4px of travel, so a tab keeps behaving like
 * the button it is: a click activates it, a double click renames it, and the two
 * actions in its corner still own their own presses.
 *
 * The carried tab is the real element. Its slot stays open behind it — that is
 * what keeps every measurement honest — and the tabs it passes slide into the
 * gap on the stylesheet's own transform transition. Nothing is committed until
 * the glide has landed, so the strip paints once, already in the new order, and
 * the numbers (positions, see `tabNumber`) are renumbered by that same commit.
 */

/** Travel before a press counts as a drag. Below this, it is still a click. */
const START_THRESHOLD = 4;
/**
 * Wait before handing the new order over. Slightly longer than the 140ms
 * transform transition on `.tab`, so the carried tab has already landed when its
 * offset is cleared and the strip re-renders in the same tick.
 */
const SETTLE_MS = 160;
/** Distance from the strip's edge where a carried tab starts pulling it along. */
const EDGE = 28;
/** Pixels scrolled per pointer event inside that band. */
const EDGE_STEP = 9;
/** Step used when the strip has a single tab to measure. */
const FALLBACK_GAP = 4;

/**
 * How long a release waits before the order is handed over. Without motion there
 * is no glide to wait for, so the commit follows at once.
 */
function settleDelay(): number {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : SETTLE_MS;
}

const TAB_SELECTOR = '[data-tab-id]';

interface TabBox {
  id: string;
  element: HTMLElement;
  /** Left edge in the strip's content coordinates, so scrolling cannot stale it. */
  left: number;
  width: number;
}

interface TabDrag {
  pointerId: number;
  startX: number;
  key: string;
  boxes: TabBox[];
  /** Index the carried tab came from. */
  from: number;
  /** Where it would land: an index into the list without it. */
  target: number;
  /** Left edge of the strip's content, which is where a first tab starts. */
  origin: number;
  gap: number;
  strip: HTMLElement;
  /** The click that closes the gesture, installed while the hand holds it. */
  swallow: ((click: MouseEvent) => void) | null;
  dragging: boolean;
  settleTimer: number | null;
}

export interface TabReorderOptions {
  /** Tab ids in render order. */
  ids: string[];
  /** The scroller the tabs are laid out in. */
  stripRef: { readonly current: HTMLElement | null };
  /** Receives the new order once a released tab has landed. */
  onReorder: (order: string[]) => void;
}

export interface TabReorder {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
}

export function useTabReorder({ ids, stripRef, onReorder }: TabReorderOptions): TabReorder {
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const idsRef = useRef(ids);
  idsRef.current = ids;

  const drag = useRef<TabDrag | null>(null);
  const listeners = useRef<Array<() => void>>([]);

  const detach = useCallback(() => {
    for (const off of listeners.current) off();
    listeners.current = [];
  }, []);

  /** Takes back every mark the gesture put on the DOM. Transitions stay put. */
  const clear = useCallback((current: TabDrag) => {
    if (current.settleTimer !== null) window.clearTimeout(current.settleTimer);
    if (current.swallow) window.removeEventListener('click', current.swallow, true);
    delete document.body.dataset.rowDragging;
    for (const box of current.boxes) {
      delete box.element.dataset.dragging;
      box.element.style.transform = '';
    }
  }, []);

  const cancel = useCallback(() => {
    const current = drag.current;
    drag.current = null;
    detach();
    if (!current) return;
    // The carried tab is still where the hand left it: handing it back to the
    // stylesheet's transition is what lets it glide home instead of snapping.
    for (const box of current.boxes) box.element.style.transition = '';
    clear(current);
  }, [clear, detach]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || drag.current) return;
      const strip = stripRef.current;
      const target = event.target;
      if (!strip || !(target instanceof HTMLElement)) return;
      // The corner actions and the rename field own their own presses.
      if (target.closest('button, input, textarea, select')) return;
      const element = target.closest<HTMLElement>(TAB_SELECTOR);
      const key = element?.dataset.tabId;
      if (!element || !key || !strip.contains(element)) return;

      const frame = strip.getBoundingClientRect();
      const boxes: TabBox[] = [];
      for (const node of strip.querySelectorAll<HTMLElement>(TAB_SELECTOR)) {
        const id = node.dataset.tabId;
        if (!id) continue;
        const rect = node.getBoundingClientRect();
        boxes.push({
          id,
          element: node,
          left: rect.left - frame.left + strip.scrollLeft,
          width: rect.width,
        });
      }
      const first = boxes.at(0);
      const second = boxes.at(1);
      const from = boxes.findIndex((box) => box.id === key);
      if (!first || from < 0) return;

      const current: TabDrag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        key,
        boxes,
        from,
        target: from,
        origin: first.left,
        gap: second ? Math.max(second.left - first.left - first.width, 0) : FALLBACK_GAP,
        strip,
        swallow: null,
        dragging: false,
        settleTimer: null,
      };
      drag.current = current;

      /** The left edge every tab would have if the carried one landed at `target`. */
      const positionsOf = (landedAt: number): Map<string, number> => {
        const byId = new Map(boxes.map((box) => [box.id, box]));
        const positions = new Map<string, number>();
        let x = current.origin;
        for (const id of reorderTabs(
          boxes.map((box) => box.id),
          key,
          landedAt,
        )) {
          const box = byId.get(id);
          if (!box) continue;
          positions.set(id, x);
          x += box.width + current.gap;
        }
        return positions;
      };

      /** Slides every tab but the carried one to the slot the drop would give it. */
      const slide = (landedAt: number) => {
        const positions = positionsOf(landedAt);
        for (const box of boxes) {
          if (box.id === key) continue;
          const landing = positions.get(box.id);
          const delta = landing === undefined ? 0 : Math.round(landing - box.left);
          box.element.style.transform = delta === 0 ? '' : `translateX(${delta}px)`;
        }
      };

      /** Where the pointer would insert the carried tab, counted without it. */
      const resolveTarget = (clientX: number): number => {
        const box = strip.getBoundingClientRect();
        const x = clientX - box.left + strip.scrollLeft;
        let index = 0;
        for (const item of boxes) {
          if (item.id === key) continue;
          if (x > item.left + item.width / 2) index += 1;
        }
        return Math.min(index, boxes.length - 1);
      };

      const onMove = (move: PointerEvent) => {
        if (drag.current !== current || move.pointerId !== current.pointerId) return;
        const carried = boxes.find((box) => box.id === key);
        if (!carried) return;
        const dx = move.clientX - current.startX;
        if (!current.dragging) {
          if (Math.abs(dx) < START_THRESHOLD) return;
          current.dragging = true;
          // 1:1 with the hand while carried. The release hands the element back
          // to the stylesheet's transition, which is what glides it into place.
          carried.element.style.transition = 'none';
          carried.element.dataset.dragging = 'true';
          // The hand keeps the tab even outside the window, so a release over
          // another app still ends the gesture instead of stranding it.
          try {
            carried.element.setPointerCapture(move.pointerId);
          } catch {
            // The pointer is already gone; the window listeners still see the end.
          }
          document.body.dataset.rowDragging = 'true';
          // The click that closes this gesture must not also activate the tab:
          // tidying the strip should not swap the terminal behind it. It stays
          // out of `listeners` because the release detaches those before the
          // click is delivered.
          const swallow = (click: MouseEvent) => {
            click.stopPropagation();
            click.preventDefault();
            window.removeEventListener('click', swallow, true);
          };
          window.addEventListener('click', swallow, true);
          current.swallow = swallow;
        }
        carried.element.style.transform = `translateX(${dx}px)`;

        const next = resolveTarget(move.clientX);
        if (next !== current.target) {
          current.target = next;
          slide(next);
        }

        // A strip too full to show one more tab scrolls under the hand instead.
        const frame = strip.getBoundingClientRect();
        if (move.clientX < frame.left + EDGE) {
          strip.scrollLeft -= Math.min(EDGE_STEP, frame.left + EDGE - move.clientX);
        } else if (move.clientX > frame.right - EDGE) {
          strip.scrollLeft += Math.min(EDGE_STEP, move.clientX - (frame.right - EDGE));
        }
      };

      const onUp = (up: PointerEvent) => {
        if (drag.current !== current || up.pointerId !== current.pointerId) return;
        const carried = boxes.find((box) => box.id === key);
        if (!current.dragging || !carried) {
          cancel();
          return;
        }
        detach();
        // A release can arrive before the last pointermove is delivered, so the
        // drop is resolved from the release point itself.
        current.target = resolveTarget(up.clientX);
        const positions = positionsOf(current.target);
        slide(current.target);
        carried.element.style.transition = '';
        const landing = positions.get(key);
        carried.element.style.transform =
          landing === undefined ? '' : `translateX(${Math.round(landing - carried.left)}px)`;

        const order = reorderTabs(idsRef.current, key, current.target);
        const changed = order.some((id, index) => id !== idsRef.current[index]);

        current.settleTimer = window.setTimeout(() => {
          current.settleTimer = null;
          if (drag.current !== current) return;
          drag.current = null;

          /*
           * Freeze first: the offsets below are cleared in the same tick the
           * order changes, and a live transition would animate every tab out of
           * the slot it has already landed in.
           */
          for (const box of boxes) box.element.style.transition = 'none';
          clear(current);
          if (changed) flushSync(() => onReorderRef.current(order));
          // The commit has painted in the new order: the freeze has nothing left
          // to hide. Elements that did not survive the commit are ignored.
          for (const box of boxes) {
            if (box.element.isConnected) box.element.style.transition = '';
          }
        }, settleDelay());
      };

      const onKeyDown = (keyboard: KeyboardEvent) => {
        if (drag.current !== current || keyboard.key !== 'Escape') return;
        // Escape backs out of the drag first, ahead of any panel it would close.
        if (current.dragging) {
          keyboard.preventDefault();
          keyboard.stopPropagation();
        }
        cancel();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('keydown', onKeyDown, true);
      listeners.current.push(
        () => window.removeEventListener('pointermove', onMove),
        () => window.removeEventListener('pointerup', onUp),
        () => window.removeEventListener('pointercancel', onUp),
        () => window.removeEventListener('keydown', onKeyDown, true),
      );
    },
    [cancel, clear, detach, stripRef],
  );

  // A strip that changes shape mid-drag (a tab opened or closed) makes the
  // measurements meaningless: drop the gesture instead of guessing.
  const signature = ids.join('\u0000');
  useEffect(() => {
    if (drag.current) cancel();
  }, [cancel, signature]);

  useEffect(() => cancel, [cancel]);

  return { onPointerDown };
}
