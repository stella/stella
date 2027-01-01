import { useRef, useState } from "react";
import type { RefObject } from "react";

import {
  useExternalSyncEffect,
  useLatest,
  useMountEffect,
} from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";
import {
  paintSpeech,
  recentSpeech,
  SPEECH_FRAME_MS,
} from "@stll/ui/speech-level";
import { cn } from "@stll/ui/utils";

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

type CapsuleProps = {
  variant: "capsule";
  readonly muted: boolean;
  /** Mutable ref carrying the latest microphone loudness in dBFS. */
  readonly loudnessRef: RefObject<number>;
};

type DotScopeProps = {
  variant?: "matrix";
  readonly phase: DotScopePhase;
  readonly muted?: boolean | undefined;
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

const watchDevicePixelRatio = (onChange: () => void): (() => void) => {
  const controller = new AbortController();
  const watch = () => {
    if (controller.signal.aborted) {
      return;
    }
    const media = window.matchMedia(
      `(resolution: ${window.devicePixelRatio}dppx)`,
    );
    media.addEventListener(
      "change",
      () => {
        onChange();
        watch();
      },
      { once: true, signal: controller.signal },
    );
  };
  watch();
  return () => controller.abort();
};

type DrawOptions = {
  readonly isDark: boolean;
  readonly dpr: number;
};

const drawDotScope = (
  ctx: CanvasRenderingContext2D,
  state: DotScopeState,
  { isDark, dpr }: DrawOptions,
): void => {
  const { config, dots } = state;
  const { columns, rows, pitch, width, height, edgeFade } = config;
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

const CAPSULE_DOT_SCALE = 0.6;

export const DotScope = (props: DotScopeProps | CapsuleProps) => {
  if (props.variant === "capsule") {
    return (
      <RecentSpeech
        loudnessRef={props.loudnessRef}
        muted={props.muted}
        scale={CAPSULE_DOT_SCALE}
        slot="dictation-wave"
        theme="dark"
      />
    );
  }
  return props.phase === "listening" ? (
    <RecentSpeech
      className={props.className}
      loudnessRef={props.loudnessRef}
      muted={props.muted}
    />
  ) : (
    <TransitionScope {...props} />
  );
};

type RecentSpeechProps = {
  readonly loudnessRef: RefObject<number>;
  readonly className?: string | undefined;
  readonly slot?: string;
  readonly muted?: boolean | undefined;
  readonly theme?: "dark" | "light";
  readonly scale?: number;
};

const QUIET_READING = {
  quiet: true,
  bars: (columns: number) => Array.from({ length: columns }, () => 0),
};

const buildPaintOptions = (
  theme: "dark" | "light" | undefined,
  scale: number | undefined,
) =>
  theme === undefined && scale === undefined
    ? undefined
    : {
        ...(theme === undefined ? {} : { theme }),
        ...(scale === undefined ? {} : { scale }),
      };

const RecentSpeech = ({
  loudnessRef,
  className,
  slot,
  muted = false,
  theme,
  scale,
}: RecentSpeechProps) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const reduceMotion = usePrefersReducedMotion();
  const still = useLatest(reduceMotion);

  useExternalSyncEffect(() => {
    if (muted) {
      return undefined;
    }
    const canvas = ref.current;
    if (!canvas) {
      return undefined;
    }
    const options = buildPaintOptions(theme, scale);
    const sample = recentSpeech();
    const start = performance.now();
    const tick = () => {
      paintSpeech(
        canvas,
        sample(performance.now() - start, loudnessRef.current),
        still.current,
        options,
      );
    };
    tick();
    const timer = window.setInterval(tick, SPEECH_FRAME_MS);
    return () => window.clearInterval(timer);
  }, [loudnessRef, muted, scale, still, theme]);

  useExternalSyncEffect(() => {
    if (!muted) {
      return undefined;
    }
    const canvas = ref.current;
    if (!canvas) {
      return undefined;
    }
    const options = buildPaintOptions(theme, scale);
    const paint = () => {
      paintSpeech(canvas, QUIET_READING, reduceMotion, options);
    };
    paint();
    return watchDevicePixelRatio(paint);
  }, [muted, reduceMotion, scale, theme]);

  return (
    <canvas
      aria-hidden="true"
      className={className}
      data-muted={muted}
      data-slot={slot}
      ref={ref}
    />
  );
};

// Keep the cool finishing sweep and reduced-motion pose.
const TransitionScope = ({ phase, loudnessRef, className }: DotScopeProps) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<DotScopeState | null>(null);
  const reduceMotion = usePrefersReducedMotion();
  const [isDark, setIsDark] = useState(readIsDarkTheme);
  const [dpr, setDpr] = useState(readDevicePixelRatio);

  const phaseRef = useLatest(phase);
  const reduceMotionRef = useLatest(reduceMotion);
  const isDarkRef = useLatest(isDark);
  const dprRef = useLatest(dpr);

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

    const stopDpr = watchDevicePixelRatio(() => {
      setDpr(readDevicePixelRatio());
    });

    return () => {
      observer.disconnect();
      stopDpr();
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
      drawDotScope(ctx, state, {
        isDark: isDarkRef.current,
        dpr: dprRef.current,
      });
      if (!isDotScopeSettled(state)) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    // Draw an immediate frame so phase, theme, or display scale changes land
    // without a blank gap or resuming a paused animation.
    const nextFrame = {
      phase,
      loudness: loudnessRef.current,
      reduceMotion,
    };
    if (
      !isDotScopeSettled(state) ||
      state.phase !== phase ||
      state.reduceMotion !== reduceMotion
    ) {
      advanceDotScope(state, INITIAL_DT, nextFrame);
    }
    drawDotScope(ctx, state, { isDark, dpr });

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
    dpr,
    loudnessRef,
    phaseRef,
    reduceMotionRef,
    isDarkRef,
    dprRef,
  ]);

  return (
    <canvas
      aria-hidden="true"
      className={cn("object-contain", className)}
      height={DEFAULT_DOT_SCOPE_CONFIG.height}
      ref={canvasRef}
      width={DEFAULT_DOT_SCOPE_CONFIG.width}
    />
  );
};
