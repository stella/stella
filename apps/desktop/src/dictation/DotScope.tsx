import { useRef, useState } from "react";
import type { RefObject } from "react";

import {
  useExternalSyncEffect,
  useLatest,
  useMountEffect,
} from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";

import {
  advanceDotScope,
  computeDotVisual,
  createDotScopeState,
  DEFAULT_DOT_SCOPE_CONFIG,
  dotEdgeMask,
  isDotScopeSettled,
  mixRgb,
  readDotScopePose,
  resolveDotScopePalette,
} from "./dot-scope.logic";
import type { DotScopePhase, DotScopeState } from "./dot-scope.logic";

type DotScopeProps = {
  readonly phase: DotScopePhase;
  /** Mutable ref carrying the latest microphone loudness in dBFS. */
  readonly loudnessRef: RefObject<number>;
  readonly className?: string;
};

const MAX_DPR = 3;
const INITIAL_DT = 1 / 60;

const readIsDarkTheme = (): boolean =>
  typeof document !== "undefined" &&
  document.documentElement.classList.contains("dark");

const readDevicePixelRatio = (): number =>
  typeof window === "undefined"
    ? 1
    : Math.min(Math.max(window.devicePixelRatio || 1, 1), MAX_DPR);

const drawDotScope = (
  ctx: CanvasRenderingContext2D,
  state: DotScopeState,
  isDark: boolean,
): void => {
  const { config, dots } = state;
  const { columns, rows, pitch, width, height, edgeFade } = config;
  const dpr = readDevicePixelRatio();
  const targetWidth = Math.round(width * dpr);
  const targetHeight = Math.round(height * dpr);
  if (ctx.canvas.width !== targetWidth || ctx.canvas.height !== targetHeight) {
    ctx.canvas.width = targetWidth;
    ctx.canvas.height = targetHeight;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const pose = readDotScopePose(state);
  if (pose.opacity <= 0.002) {
    return;
  }

  const palette = resolveDotScopePalette(isDark, pose.cool);
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const centerCol = (columns - 1) / 2;
  const centerRow = (rows - 1) / 2;
  const maxRowDist = Math.max(halfHeight, 1);

  for (let j = 0; j < rows; j += 1) {
    const cy = (j - centerRow) * pitch;
    const rowNorm = Math.abs(cy) / maxRowDist;
    const py = halfHeight + cy;
    for (let i = 0; i < columns; i += 1) {
      const cx = (i - centerCol) * pitch;
      const mask = dotEdgeMask(cx, halfWidth, edgeFade);
      if (mask <= 0.001) {
        continue;
      }
      const offset = (j * columns + i) * 2;
      const power = dots[offset] ?? 0;
      const fresh = dots[offset + 1] ?? 0;
      const visual = computeDotVisual({
        power,
        fresh,
        rowNorm,
        mask,
        live: pose.live,
        cool: pose.cool,
        grid: pose.grid,
        isDark,
      });
      const alpha = visual.alpha * pose.opacity;
      if (alpha <= 0.003) {
        continue;
      }
      const [r, g, b] = mixRgb(palette.base, palette.core, visual.coreMix);
      const radius = visual.radiusScale * pitch;
      ctx.fillStyle = `rgb(${r} ${g} ${b} / ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(halfWidth + cx, py, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
};

/**
 * DPR-aware dot-matrix speech visualizer for the dictation preview panel.
 * Reacts to live microphone loudness while listening, transitions to a smooth
 * cool sweep while finishing, and settles into a static braided dot field when
 * reduced motion is requested.
 */
export const DotScope = ({ phase, loudnessRef, className }: DotScopeProps) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<DotScopeState | null>(null);
  const reduceMotion = usePrefersReducedMotion();
  const [isDark, setIsDark] = useState(readIsDarkTheme);

  const phaseRef = useLatest(phase);
  const reduceMotionRef = useLatest(reduceMotion);
  const isDarkRef = useLatest(isDark);

  useMountEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => {
      setIsDark(root.classList.contains("dark"));
    };
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => {
      observer.disconnect();
    };
  });

  useExternalSyncEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return undefined;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return undefined;
    }
    const state = stateRef.current ?? createDotScopeState();
    stateRef.current = state;

    let rafId: number | null = null;
    let lastTimestamp: number | null = null;

    const tick = (timestamp: number) => {
      rafId = null;
      const dt =
        lastTimestamp === null
          ? INITIAL_DT
          : (timestamp - lastTimestamp) / 1000;
      lastTimestamp = timestamp;
      advanceDotScope(state, dt, {
        phase: phaseRef.current,
        loudness: loudnessRef.current,
        reduceMotion: reduceMotionRef.current,
      });
      drawDotScope(ctx, state, isDarkRef.current);
      if (!isDotScopeSettled(state)) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    // Draw an immediate frame so phase or theme changes land without a blank gap.
    advanceDotScope(state, INITIAL_DT, {
      phase,
      loudness: loudnessRef.current,
      reduceMotion,
    });
    drawDotScope(ctx, state, isDark);

    if (!isDotScopeSettled(state)) {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [
    phase,
    reduceMotion,
    isDark,
    loudnessRef,
    phaseRef,
    reduceMotionRef,
    isDarkRef,
  ]);

  return (
    <canvas
      aria-hidden="true"
      className={className}
      height={DEFAULT_DOT_SCOPE_CONFIG.height}
      ref={canvasRef}
      style={{
        height: `${DEFAULT_DOT_SCOPE_CONFIG.height}px`,
        width: `${DEFAULT_DOT_SCOPE_CONFIG.width}px`,
      }}
      width={DEFAULT_DOT_SCOPE_CONFIG.width}
    />
  );
};
