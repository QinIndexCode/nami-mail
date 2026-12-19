import { useEffect, type RefObject } from "react";
import { autoUpdate, computePosition, flip, offset, platform, shift, size, type Placement } from "@floating-ui/dom";
import { registerDialogPortal } from "./useDialogFocus";

/**
 * The dialog whose focus trap owns a portaled panel, if any. A ref is accepted
 * because callers usually hold the dialog element in one; it is dereferenced
 * inside effects, which always run after the dialog element is attached.
 */
export type PanelHost = HTMLElement | RefObject<HTMLElement | null> | null | undefined;

export function resolvePanelHost(host: PanelHost): HTMLElement | null {
  if (!host) return null;
  return "current" in host ? host.current : host;
}

type FloatingPanelOptions = {
  /** Whether the panel is present and should track its trigger. */
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLElement | null>;
  /** Element that owns the panel's focus scope when the panel is portaled out of a dialog. */
  panelHost?: PanelHost;
  /** Preferred side; `flip()` still picks the other one when this side has no room. */
  placement?: Placement;
  /** Gap between trigger and panel, in px. */
  offsetPx?: number;
  /**
   * Stretch the panel to at least its trigger's width and cap it to the width
   * the viewport offers. Select dropdowns want this; panels with their own
   * intrinsic width (the date picker) do not.
   */
  matchTriggerWidth?: boolean;
};

/**
 * Places a popup panel that lives outside its trigger's DOM subtree.
 *
 * Panels are portaled outside clipping containers, usually to `document.body`.
 * Dialog cards clip their overflow, and two of them are scroll containers, so an in-dialog
 * `position: absolute` panel is both cut off and pushed along with the content.
 * Floating-UI owns placement once the panel is out there: `flip` picks the side
 * with room, `shift` keeps it inside the viewport, `autoUpdate` repositions it
 * across scrolling (the settings dialog body is its own scroller) and resizing,
 * and `size` publishes the space the viewport actually offers through
 * `--floating-panel-max-height` so the stylesheet keeps its design cap:
 *
 *   max-height: min(280px, 44dvh, var(--floating-panel-max-height, 100dvh));
 *
 * `fixed` uses the viewport as the containing block. Keep the portal's host
 * clear of transforms and other properties that establish a fixed containing block.
 *
 * `panelHost` only matters for panels that take focus (the date picker's grid
 * buttons do; a select's options stay at tabIndex -1). Portaling puts them
 * beyond `dialog.contains(...)`, which is the test the focus trap makes, so the
 * host dialog must be told the panel belongs to it — otherwise the trap yanks
 * focus straight back out. See registerDialogPortal.
 */
export function useFloatingPanel({
  open,
  triggerRef,
  panelRef,
  panelHost,
  placement = "bottom-start",
  offsetPx = 6,
  matchTriggerWidth = false,
}: FloatingPanelOptions): void {
  const hostElement = resolvePanelHost(panelHost);

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !hostElement || !panel) return undefined;
    return registerDialogPortal(hostElement, panel);
  }, [open, hostElement, panelRef]);

  useEffect(() => {
    if (!open) return undefined;
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return undefined;
    let cancelled = false;
    let seq = 0;
    const update = () => {
      const requestSeq = ++seq;
      void computePosition(trigger, panel, {
        strategy: "fixed",
        placement,
        platform: {
          ...platform,
          async getElementRects(data) {
            // Measure the panel's intrinsic (unclamped) size before flip/shift/size
            // run; otherwise a previously applied --floating-panel-max-height would
            // make flip() think a compressed panel still "fits" and trap it there.
            const prevMaxHeight = panel.style.getPropertyValue("--floating-panel-max-height");
            if (prevMaxHeight) panel.style.removeProperty("--floating-panel-max-height");
            try {
              return await platform.getElementRects(data);
            } finally {
              if (prevMaxHeight) panel.style.setProperty("--floating-panel-max-height", prevMaxHeight);
            }
          },
        },
        middleware: [
          offset(offsetPx),
          flip({ fallbackStrategy: "bestFit" }),
          // Allow vertical cross-axis shift when neither top nor bottom alone fits
          // the panel's full height, so it uses the full viewport before shrinking.
          shift({ padding: 8, crossAxis: true }),
          // Cap the panel at the viewport space remaining after flip/shift. size()
          // publishes the height budget rather than writing max-height directly, so
          // stylesheets keep their own design cap (e.g. 280px / 44dvh) as a ceiling.
          size({
            padding: 8,
            apply({ availableHeight, availableWidth, elements, rects }) {
              if (cancelled || requestSeq !== seq) return;
              elements.floating.style.setProperty(
                "--floating-panel-max-height",
                `${Math.max(0, availableHeight)}px`,
              );
              if (!matchTriggerWidth) return;
              // The trigger's width is the floor (a 96px filter-value select
              // keeps its menu readable), the content's max-content width is
              // the natural size, and the viewport is the ceiling.
              elements.floating.style.minWidth = `${rects.reference.width}px`;
              elements.floating.style.maxWidth = `${Math.max(availableWidth, rects.reference.width)}px`;
            },
          }),
        ],
      }).then(({ x, y }) => {
        if (cancelled || requestSeq !== seq) return;
        panel.style.left = `${x}px`;
        panel.style.top = `${y}px`;
      });
    };
    update();
    const stopAutoUpdate = autoUpdate(trigger, panel, update);
    return () => {
      cancelled = true;
      stopAutoUpdate();
    };
  }, [open, placement, offsetPx, matchTriggerWidth, triggerRef, panelRef]);
}
