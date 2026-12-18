// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { useFloatingPanel } from "./useFloatingPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ open }: { open: boolean }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useFloatingPanel({ open, triggerRef, panelRef });
  return (
    <div>
      <button ref={triggerRef} type="button">Trigger</button>
      {open && <div ref={panelRef} data-testid="panel">Panel</div>}
    </div>
  );
}

describe("useFloatingPanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  let origInnerHeight: number;
  let origInnerWidth: number;
  let origClientHeight: PropertyDescriptor | undefined;
  let origClientWidth: PropertyDescriptor | undefined;

  beforeEach(() => {
    origInnerHeight = window.innerHeight;
    origInnerWidth = window.innerWidth;
    origClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
    origClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    Object.defineProperty(window, "innerHeight", { value: origInnerHeight, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: origInnerWidth, configurable: true });
    if (origClientHeight) Object.defineProperty(document.documentElement, "clientHeight", origClientHeight);
    if (origClientWidth) Object.defineProperty(document.documentElement, "clientWidth", origClientWidth);
    vi.restoreAllMocks();
  });

  function setViewport(width: number, height: number) {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
    Object.defineProperty(document.documentElement, "clientWidth", { value: width, configurable: true });
    Object.defineProperty(document.documentElement, "clientHeight", { value: height, configurable: true });
  }

  function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
    const currentHeight = () => {
      const rawCap = el.style.getPropertyValue("--floating-panel-max-height");
      const cap = rawCap.endsWith("px") ? parseFloat(rawCap) : Number.POSITIVE_INFINITY;
      return Math.min(rect.height, cap);
    };
    Object.defineProperty(el, "offsetWidth", { get: () => rect.width, configurable: true });
    Object.defineProperty(el, "offsetHeight", { get: currentHeight, configurable: true });
    vi.spyOn(el, "getBoundingClientRect").mockImplementation(() => {
      const height = currentHeight();
      return {
        x: rect.left,
        y: rect.top,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height,
        right: rect.left + rect.width,
        bottom: rect.top + height,
        toJSON: () => ({}),
      } as DOMRect;
    });
  }

  it("flips upward instead of staying trapped compressed when space below shrinks", async () => {
    setViewport(1000, 700);
    await act(async () => {
      root.render(<Harness open={false} />);
    });
    const trigger = container.querySelector("button")!;
    // Trigger sits near bottom: 500px above, only 160px below
    mockRect(trigger, { left: 100, top: 500, width: 120, height: 40 });

    await act(async () => {
      root.render(<Harness open={true} />);
    });
    const panel = container.querySelector<HTMLDivElement>('[data-testid="panel"]')!;
    // Pretend panel was previously capped to 150px before re-evaluating
    panel.style.setProperty("--floating-panel-max-height", "150px");
    mockRect(panel, { left: 0, top: 0, width: 264, height: 320 });

    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Should flip above trigger (top = 500 - 6 - 320 = 174) with >= 320px available height
    expect(parseFloat(panel.style.top)).toBeLessThan(500);
    expect(parseFloat(panel.style.getPropertyValue("--floating-panel-max-height"))).toBeGreaterThanOrEqual(320);
  });

  it("shifts along cross-axis instead of compressing when neither side alone fits", async () => {
    // 520px viewport; trigger at y=240..280 -> 240px above, 240px below (neither fits 320px alone)
    setViewport(1000, 520);
    await act(async () => {
      root.render(<Harness open={false} />);
    });
    const trigger = container.querySelector("button")!;
    mockRect(trigger, { left: 100, top: 240, width: 120, height: 40 });

    await act(async () => {
      root.render(<Harness open={true} />);
    });
    const panel = container.querySelector<HTMLDivElement>('[data-testid="panel"]')!;
    mockRect(panel, { left: 0, top: 0, width: 264, height: 320 });

    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await Promise.resolve();
      await Promise.resolve();
    });

    const top = parseFloat(panel.style.top);
    const maxHeight = parseFloat(panel.style.getPropertyValue("--floating-panel-max-height"));
    // Panel shifts inside [8, 512] so full 320px height fits without compression
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + 320).toBeLessThanOrEqual(512);
    expect(maxHeight).toBeGreaterThanOrEqual(320);
  });
});
