import { useCallback, useEffect, useRef, useState } from "react";
import { CircleHelp } from "lucide-react";
import type { ReasoningEffort } from "@nami/agent-contracts";
import { useI18n } from "../i18n";
import type { ReasoningEffortProfile } from "./reasoningEffort";

const CURSOR_HALF_PX = 16;

function axisLeftCss(norm: number): string {
  return `calc(${CURSOR_HALF_PX}px + ${norm.toFixed(4)} * (100% - ${CURSOR_HALF_PX * 2}px))`;
}

function normForIndex(index: number, count: number): number {
  return count > 1 ? index / (count - 1) : 0.5;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function cellHash(c: number, r: number): number {
  let h = (c * 374761393 + r * 668265263) ^ 0x5bf03635;
  h = ((h ^ (h >> 13)) * 1274126177) >>> 0;
  return h / 4294967296;
}

function isDarkTheme(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement.dataset.theme === "dark";
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export type AgentReasoningEffortControlProps = {
  profile: ReasoningEffortProfile;
  value: ReasoningEffort;
  disabled?: boolean;
  onChange: (next: ReasoningEffort) => void;
};

export function AgentReasoningEffortControl({
  profile,
  value,
  disabled = false,
  onChange,
}: AgentReasoningEffortControlProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const matrixCanvasRef = useRef<HTMLCanvasElement>(null);
  const miniCanvasRef = useRef<HTMLCanvasElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);

  const stops = profile.stops;
  const maxIndex = stops.length - 1;
  const autoMode = value === "auto" && profile.supportsAuto;
  const activeIndex = autoMode
    ? Math.min(1, maxIndex)
    : Math.max(0, stops.findIndex((stop) => stop.key === value));
  const activeStop = stops[activeIndex] ?? stops[0]!;
  const isWarn = !autoMode && Boolean(activeStop.warn);

  // Animation refs keep dragging/sliding silky without triggering React renders per frame.
  const stateRef = useRef({
    autoMode,
    activeIndex,
    energy: autoMode ? 0.58 : activeStop.energy,
    isWarn,
    displayNorm: normForIndex(activeIndex, stops.length),
    targetNorm: normForIndex(activeIndex, stops.length),
    slideStartNorm: normForIndex(activeIndex, stops.length),
    slideStartTs: 0,
    slideDurationMs: 260,
    sliding: false,
    dragging: false,
    dragCatchingUp: false,
    dragMoved: false,
    dragStartX: 0,
    simTime: 0,
    open,
  });

  useEffect(() => {
    const s = stateRef.current;
    const enteringFromAuto = s.autoMode && !autoMode;
    s.autoMode = autoMode;
    s.activeIndex = activeIndex;
    s.energy = autoMode ? 0.58 : activeStop.energy;
    s.isWarn = isWarn;
    s.open = open;
    const nextNorm = normForIndex(activeIndex, stops.length);
    if (!s.dragging) {
      if (enteringFromAuto) {
        s.displayNorm = nextNorm;
        s.targetNorm = nextNorm;
        s.sliding = false;
      } else if (Math.abs(nextNorm - s.displayNorm) > 0.001) {
        s.slideStartNorm = s.displayNorm;
        s.slideStartTs = 0;
        s.slideDurationMs = 260;
        s.targetNorm = nextNorm;
        s.sliding = true;
      }
      if (cursorRef.current) cursorRef.current.style.left = axisLeftCss(s.displayNorm);
    }
  }, [activeIndex, activeStop.energy, autoMode, isWarn, open, stops.length]);

  const drawMiniWave = useCallback(() => {
    const canvas = miniCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const s = stateRef.current;
    const dark = isDarkTheme();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (let c = 0; c < 5; c += 1) {
      const waveY = s.energy < 0.1
        ? 2
        : 1 + Math.sin(c * 0.9 - s.simTime * (1.2 + s.energy * 2.2)) * (0.35 + s.energy * 0.8);
      for (let r = 0; r < 3; r += 1) {
        const on = Math.abs(r - waveY) < (s.energy < 0.1 ? 0.3 : 0.68 + s.energy * 0.35);
        const x = 1 + c * 6;
        const y = 2 + r * 6.5;
        if (!on) {
          ctx.fillStyle = dark ? "rgba(255,255,255,0.14)" : "rgba(32,33,42,0.13)";
          ctx.fillRect(x + 1, y + 1, 2, 2);
        } else if (s.isWarn) {
          ctx.fillStyle = dark ? "#d49233" : "#81550d";
          ctx.fillRect(x, y, 4, 4);
        } else {
          const a = (0.55 + s.energy * 0.45).toFixed(2);
          ctx.fillStyle = dark ? `rgba(240,241,245,${a})` : `rgba(32,33,42,${a})`;
          ctx.fillRect(x, y, 4, 4);
        }
      }
    }
  }, []);

  const drawMatrixTrack = useCallback(() => {
    const canvas = matrixCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const tw = Math.round(rect.width * dpr);
    const th = Math.round(rect.height * dpr);
    if (canvas.width !== tw || canvas.height !== th) {
      canvas.width = tw;
      canvas.height = th;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const s = stateRef.current;
    const dark = isDarkTheme();
    const activeX = CURSOR_HALF_PX + s.displayNorm * (rect.width - CURSOR_HALF_PX * 2);
    const pitch = 5;
    const size = 3;
    const cols = Math.floor((rect.width - 8) / pitch);
    const rows = Math.floor((rect.height - 6) / pitch);
    const ox = (rect.width - cols * pitch + (pitch - size)) / 2;
    const oy = (rect.height - rows * pitch + (pitch - size)) / 2;
    const speed = s.autoMode ? 1.55 : 0.85 + s.energy * 2.2;

    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const x = ox + c * pitch;
        const y = oy + r * pitch;
        const h = cellHash(c, r);
        const u = c / Math.max(1, cols - 1);
        const wave = 0.5 + 0.5 * Math.sin(c * 0.26 - s.simTime * speed + r * 0.45) * 0.65
          + 0.35 * Math.sin(c * 0.12 + r * 0.78 + s.simTime * 1.1);

        if (s.autoMode) {
          const envelope = 0.58 + 0.42 * Math.sin(u * Math.PI * 2 - s.simTime * 1.35);
          if (h > 0.24 + 0.46 * envelope * wave) continue;
          const intensity = 0.22 + 0.52 * envelope * wave;
          if (dark) {
            const lum = Math.round(145 + intensity * 105);
            ctx.fillStyle = `rgba(${lum},${Math.min(255, lum + 3)},${Math.min(255, lum + 8)},${(0.16 + intensity * 0.52).toFixed(3)})`;
          } else {
            const lum = Math.round(132 - intensity * 92);
            ctx.fillStyle = `rgba(${lum},${lum + 2},${lum + 8},${(0.14 + intensity * 0.44).toFixed(3)})`;
          }
          if (intensity > 0.56) {
            ctx.fillRect(x, y, size, size);
          } else if (h > 0.36) {
            ctx.beginPath();
            ctx.rect(x, y, size, size);
            ctx.rect(x + 0.75, y + 0.75, size - 1.5, size - 1.5);
            ctx.fill("evenodd");
          } else {
            ctx.fillRect(x + 0.75, y + 0.75, 1.6, 1.6);
          }
          continue;
        }

        if (x + size * 0.5 > activeX) {
          if (h > 0.48) continue;
          ctx.fillStyle = dark ? "rgba(180,185,200,0.09)" : "rgba(32,33,42,0.08)";
          ctx.fillRect(x + 1, y + 1, 1.5, 1.5);
          continue;
        }

        const distNorm = activeX > 0 ? Math.min(1, x / activeX) : 0;
        const density = 0.28 + 0.72 * Math.pow(distNorm, 0.75) * (0.45 + 0.55 * s.energy);
        if (h > Math.min(0.98, density + wave * 0.2)) continue;
        const intensity = Math.max(0, Math.min(1, 0.26 + distNorm * 0.46 + wave * 0.32 * (0.5 + 0.5 * s.energy)));
        if (s.isWarn) {
          ctx.fillStyle = dark
            ? `rgba(212,146,51,${(0.22 + intensity * 0.72).toFixed(3)})`
            : `rgba(129,85,13,${(0.18 + intensity * 0.66).toFixed(3)})`;
        } else if (dark) {
          const lum = Math.round(130 + intensity * 125);
          ctx.fillStyle = `rgba(${lum},${Math.min(255, lum + 2)},${Math.min(255, lum + 6)},${(0.18 + intensity * 0.74).toFixed(3)})`;
        } else {
          const lum = Math.round(135 - intensity * 105);
          ctx.fillStyle = `rgba(${lum},${lum + 2},${lum + 8},${(0.16 + intensity * 0.64).toFixed(3)})`;
        }
        if (intensity > 0.72 || distNorm > 0.84) {
          ctx.fillRect(x, y, size, size);
        } else if (h > 0.42 && intensity > 0.38) {
          ctx.beginPath();
          ctx.rect(x, y, size, size);
          ctx.rect(x + 0.75, y + 0.75, size - 1.5, size - 1.5);
          ctx.fill("evenodd");
        } else {
          ctx.fillRect(x + 0.75, y + 0.75, 1.6, 1.6);
        }
      }
    }
  }, []);

  useEffect(() => {
    drawMiniWave();
    if (!open) return;
    drawMatrixTrack();
    const reduced = prefersReducedMotion();
    let rafId = 0;
    let disposed = false;
    let inCallback = false;
    let lastFrameTs = 0;
    let lastDrawTs = 0;
    const schedule = () => {
      if (disposed) return;
      inCallback = true;
      rafId = window.requestAnimationFrame(step);
      inCallback = false;
    };
    const step = (ts: number) => {
      if (disposed || inCallback) return;
      const s = stateRef.current;
      const dt = lastFrameTs ? Math.min(0.05, Math.max(0.004, (ts - lastFrameTs) / 1000)) : 0.016;
      lastFrameTs = ts;
      let moving = false;
      if (s.dragging && s.dragCatchingUp) {
        const diff = s.targetNorm - s.displayNorm;
        if (Math.abs(diff) <= 0.008) {
          s.displayNorm = s.targetNorm;
          s.dragCatchingUp = false;
        } else {
          s.displayNorm += diff * (1 - Math.exp(-10 * dt));
          moving = true;
        }
        if (cursorRef.current) cursorRef.current.style.left = axisLeftCss(s.displayNorm);
      } else if (s.sliding && !s.dragging) {
        if (!s.slideStartTs) s.slideStartTs = ts;
        const t = Math.min(1, (ts - s.slideStartTs) / s.slideDurationMs);
        s.displayNorm = s.slideStartNorm + (s.targetNorm - s.slideStartNorm) * easeOutCubic(t);
        if (cursorRef.current) cursorRef.current.style.left = axisLeftCss(s.displayNorm);
        if (t >= 1) {
          s.displayNorm = s.targetNorm;
          s.sliding = false;
        } else {
          moving = true;
        }
      }
      if (moving || !reduced) {
        if (moving || !lastDrawTs || ts - lastDrawTs >= 42) {
          if (!reduced && (!lastDrawTs || ts - lastDrawTs >= 42)) {
            lastDrawTs = ts;
            s.simTime += 0.05;
          }
          drawMiniWave();
          if (s.open) drawMatrixTrack();
        }
      }
      if (!reduced || moving) schedule();
    };
    if (!reduced || stateRef.current.sliding) schedule();
    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [drawMatrixTrack, drawMiniWave, open, value]);

  // Repaint on theme changes when idle.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      drawMiniWave();
      if (stateRef.current.open) drawMatrixTrack();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [drawMatrixTrack, drawMiniWave]);

  // Close on click-outside and Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const selectIndex = useCallback((nextIdx: number) => {
    const clamped = Math.max(0, Math.min(maxIndex, nextIdx));
    const nextStop = stops[clamped];
    if (!nextStop) return;
    const s = stateRef.current;
    const nextNorm = normForIndex(clamped, stops.length);
    if (s.autoMode) {
      s.displayNorm = nextNorm;
      s.targetNorm = nextNorm;
      s.sliding = false;
    } else {
      s.slideStartNorm = s.displayNorm;
      s.slideStartTs = 0;
      s.slideDurationMs = 260;
      s.targetNorm = nextNorm;
      s.sliding = true;
    }
    onChange(nextStop.key);
  }, [maxIndex, onChange, stops]);

  const normFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    const usable = rect.width - CURSOR_HALF_PX * 2;
    return usable > 0 ? Math.max(0, Math.min(1, (clientX - rect.left - CURSOR_HALF_PX) / usable)) : 0;
  };

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const s = stateRef.current;
    s.dragging = true;
    s.dragMoved = false;
    s.dragStartX = event.clientX;
    const startNorm = normFromClientX(event.clientX);
    s.dragCatchingUp = !s.autoMode && Math.abs(startNorm - s.displayNorm) > 0.06;
    if (s.dragCatchingUp) {
      s.sliding = false;
      s.targetNorm = startNorm;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleTrackPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const s = stateRef.current;
    if (!s.dragging) return;
    if (!s.dragMoved && Math.abs(event.clientX - s.dragStartX) < 3) return;
    s.dragMoved = true;
    const norm = normFromClientX(event.clientX);
    const nextIdx = maxIndex > 0 ? Math.round(norm * maxIndex) : 0;
    const enteringFromAuto = s.autoMode;
    s.sliding = false;
    s.targetNorm = norm;
    if (enteringFromAuto) {
      s.displayNorm = norm;
      s.dragCatchingUp = false;
    } else if (!s.dragCatchingUp) {
      s.displayNorm = norm;
    }
    if (cursorRef.current) cursorRef.current.style.left = axisLeftCss(s.displayNorm);
    drawMatrixTrack();
    drawMiniWave();
    const nextStop = stops[nextIdx];
    if (nextStop && (enteringFromAuto || nextStop.key !== value)) onChange(nextStop.key);
  };

  const handleTrackPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const s = stateRef.current;
    if (!s.dragging) return;
    s.dragging = false;
    s.dragCatchingUp = false;
    if (!s.dragMoved) {
      const clickedNorm = normFromClientX(event.clientX);
      selectIndex(maxIndex > 0 ? Math.round(clickedNorm * maxIndex) : 0);
      return;
    }
    const snapIdx = maxIndex > 0 ? Math.round(s.targetNorm * maxIndex) : 0;
    s.slideStartNorm = s.displayNorm;
    s.slideStartTs = 0;
    s.slideDurationMs = 180;
    s.targetNorm = normForIndex(snapIdx, stops.length);
    s.sliding = true;
  };

  const handleTrackKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      selectIndex(activeIndex - 1);
      event.preventDefault();
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      selectIndex(activeIndex + 1);
      event.preventDefault();
    } else if (event.key === "Home") {
      selectIndex(0);
      event.preventDefault();
    } else if (event.key === "End") {
      selectIndex(maxIndex);
      event.preventDefault();
    }
  };

  const helpText = autoMode
    ? t("agent.reasoning.help.auto")
    : t(`agent.reasoning.help.${activeStop.key}`);
  const triggerLabel = autoMode ? t("agent.reasoning.auto") : t(activeStop.labelKey);

  return (
    <div
      ref={wrapRef}
      style={{ position: "relative", display: "inline-flex", flex: "none" }}
      data-reasoning-effort={value}
    >
      <button
        ref={triggerRef}
        type="button"
        className="agent-composer-model"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t("agent.reasoning.title")}
        onClick={() => setOpen((current) => !current)}
        style={{ gap: 5, ...(isWarn ? { color: "var(--warning)" } : {}) }}
      >
        <canvas ref={miniCanvasRef} width={30} height={22} aria-hidden="true" style={{ width: 15, height: 11, flex: "none", display: "block" }} />
        <span>{triggerLabel}</span>
      </button>

      <div
        role="dialog"
        aria-label={t("agent.reasoning.title")}
        aria-hidden={!open}
        style={{
          position: "absolute",
          right: 0,
          bottom: "calc(100% + 10px)",
          width: 296,
          padding: "12px 13px 11px",
          borderRadius: "var(--radius-md)",
          border: "1px solid var(--line-strong)",
          background: "var(--panel-solid)",
          boxShadow: "var(--shadow-raised)",
          zIndex: 30,
          opacity: open ? 1 : 0,
          transform: open ? "translateY(0) scale(1)" : "translateY(6px) scale(0.98)",
          pointerEvents: open ? "auto" : "none",
          transition: "opacity 0.16s ease, transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 8 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
            {t("agent.reasoning.title")}
            <span
              className="field-help-icon"
              data-tooltip={helpText}
              aria-label={helpText}
              tabIndex={0}
              onMouseDown={(e) => e.preventDefault()}
            >
              <CircleHelp size={12} aria-hidden="true" />
            </span>
          </span>
          {profile.supportsAuto && (
            <button
              type="button"
              aria-pressed={autoMode}
              onClick={() => onChange(autoMode ? activeStop.key : "auto")}
              style={{
                height: 22,
                padding: "0 9px",
                borderRadius: "var(--radius-pill)",
                border: `1px solid ${autoMode ? "var(--focus-ring)" : "var(--line-strong)"}`,
                background: autoMode ? "var(--focus-ring)" : "transparent",
                color: autoMode ? "var(--focus-ring-text)" : "var(--text-soft)",
                font: "inherit",
                fontSize: 10.5,
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <span style={{ width: 5, height: 5, borderRadius: 999, background: "currentColor", opacity: autoMode ? 1 : 0.55 }} aria-hidden="true" />
              <span>{t("agent.reasoning.auto")}</span>
            </button>
          )}
        </div>

        <div
          ref={trackRef}
          role="slider"
          tabIndex={open ? 0 : -1}
          aria-label={t("agent.reasoning.title")}
          aria-valuemin={0}
          aria-valuemax={maxIndex}
          aria-valuenow={activeIndex}
          aria-valuetext={autoMode ? t("agent.reasoning.autoHint") : t(activeStop.labelKey)}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerEnd}
          onPointerCancel={handleTrackPointerEnd}
          onKeyDown={handleTrackKeyDown}
          style={{
            position: "relative",
            width: "100%",
            height: 40,
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--line)",
            background: "var(--panel-muted)",
            overflow: "hidden",
            cursor: "grab",
            touchAction: "none",
            outline: "none",
          }}
        >
          <canvas ref={matrixCanvasRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", display: "block" }} />
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 10.5,
              fontWeight: 600,
              letterSpacing: "0.04em",
              color: "var(--text)",
              opacity: autoMode ? 0.82 : 0,
              pointerEvents: "none",
              textShadow: "0 1px 8px var(--panel-solid)",
              transition: "opacity 0.2s ease",
            }}
          >
            {t("agent.reasoning.autoHint")}
          </div>
          <div
            ref={cursorRef}
            aria-hidden="true"
            style={{
              position: "absolute",
              top: 3,
              bottom: 3,
              left: axisLeftCss(normForIndex(activeIndex, stops.length)),
              width: 18,
              transform: autoMode ? "translateX(-50%) scaleY(0.7)" : "translateX(-50%)",
              opacity: autoMode ? 0 : 1,
              pointerEvents: "none",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              transition: "opacity 0.2s ease, transform 0.2s ease",
            }}
          >
            <span
              style={{
                width: 18,
                height: "100%",
                borderRadius: 6,
                background: isWarn ? "var(--warning)" : "var(--focus-ring)",
                boxShadow: "0 0 0 2px var(--panel-solid), 0 4px 14px color-mix(in srgb, var(--focus-ring) 38%, transparent)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <span style={{ width: 2, height: 13, borderRadius: 999, background: isWarn ? "#111113" : "var(--focus-ring-text)", opacity: 0.58 }} />
            </span>
          </div>
        </div>

        <div style={{ position: "relative", height: 22, marginTop: 7, width: "100%" }}>
          {stops.map((stop, idx) => {
            const active = !autoMode && idx === activeIndex;
            return (
              <button
                key={stop.key}
                type="button"
                onClick={() => selectIndex(idx)}
                style={{
                  position: "absolute",
                  top: 0,
                  left: axisLeftCss(normForIndex(idx, stops.length)),
                  transform: "translateX(-50%)",
                  border: 0,
                  background: active ? "var(--selected)" : "transparent",
                  color: active ? (stop.warn ? "var(--warning)" : "var(--text)") : "var(--text-faint)",
                  font: "inherit",
                  fontSize: 11,
                  fontWeight: active ? 650 : 500,
                  padding: "3px 6px",
                  borderRadius: "var(--radius-xs)",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {t(stop.labelKey)}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
