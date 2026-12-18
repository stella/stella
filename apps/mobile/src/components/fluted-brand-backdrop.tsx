import { StyleSheet, useColorScheme } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { useUiColors } from "@/theme";

const SKY: readonly [number, number, number] = [84, 156, 209];
const DEEP: readonly [number, number, number] = [66, 133, 223];
const SVG_W = 1000;
const SVG_H = 1800;

const Y_FRACTIONS = [0, 0.14, 0.28, 0.42, 0.56, 0.72, 0.86, 1] as const;

type FlutedColumn = {
  readonly id: string;
  readonly x: number;
  readonly width: number;
  readonly lightColor: string;
  readonly ramp: readonly number[];
};

const createPrng = (seed: number) => {
  let state = Math.abs(Math.floor(seed)) % 2_147_483_647 || 1;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return (state - 1) / 2_147_483_646;
  };
};

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

const valueNoise = (rng: () => number, periods: number) => {
  const lattice = Array.from({ length: periods + 2 }, () => rng());
  return (x: number) => {
    const fx = clamp01(x) * periods;
    const index = Math.floor(fx);
    const frac = fx - index;
    const smooth = (1 - Math.cos(frac * Math.PI)) / 2;
    const a = lattice.at(index) ?? 0;
    const b = lattice.at(index + 1) ?? a;
    return a * (1 - smooth) + b * smooth;
  };
};

const toRgb = (r: number, g: number, b: number) =>
  `rgb(${String(Math.round(Math.min(255, Math.max(0, r))))}, ${String(Math.round(Math.min(255, Math.max(0, g))))}, ${String(Math.round(Math.min(255, Math.max(0, b))))})`;

const synthesizeColumns = (seed: number): readonly FlutedColumn[] => {
  const rng = createPrng(seed);
  const clusterNoise = valueNoise(rng, 3);
  const colorNoise = valueNoise(rng, 2);
  const driftNoise = valueNoise(rng, 2);

  const slots: { readonly x: number; readonly width: number }[] = [];
  let cursor = -20;
  while (cursor < SVG_W) {
    const width =
      rng() < 0.18 ? lerp(12, 22, rng()) : lerp(28, 105, rng() ** 1.7);
    slots.push({ width, x: cursor });
    cursor += width * lerp(0.85, 1.2, rng());
  }

  const rawEnv = slots.map((slot) =>
    clusterNoise((slot.x + slot.width / 2) / SVG_W),
  );
  const envMin = Math.min(...rawEnv);
  const envMax = Math.max(...rawEnv);
  const span = envMax - envMin || 1;

  return slots.map((slot, index) => {
    const xNorm = (slot.x + slot.width / 2) / SVG_W;
    const envValue = rawEnv.at(index) ?? envMin;
    const envelope = ((envValue - envMin) / span) ** 2;
    const amp = envelope * lerp(0.45, 0.95, rng());

    const drift = lerp(0.88, 0.14, xNorm) + (driftNoise(xNorm) - 0.5) * 0.48;
    const center = clamp01(drift + (rng() - 0.5) * 0.22);
    const bottomAnchored = center >= 0.5;
    const sigmaCore = lerp(0.18, 0.42, rng());
    const sigmaAbove = bottomAnchored ? sigmaCore : 1.05;
    const sigmaBelow = bottomAnchored ? 1.05 : sigmaCore;

    const ramp = Y_FRACTIONS.map((y) => {
      const d = y - center;
      const sigma = d > 0 ? sigmaBelow : sigmaAbove;
      return amp * Math.exp(-(d * d) / (2 * sigma * sigma));
    });

    const tint = clamp01(colorNoise(xNorm) + (rng() - 0.5) * 0.2);
    const jitter = (rng() - 0.5) * 14;
    const lightColor = toRgb(
      lerp(SKY[0], DEEP[0], tint) + jitter,
      lerp(SKY[1], DEEP[1], tint) + jitter,
      lerp(SKY[2], DEEP[2], tint) + jitter,
    );

    return {
      id: `flute-${String(index)}`,
      lightColor,
      ramp,
      width: slot.width * 1.35,
      x: slot.x,
    };
  });
};

const COLUMNS = synthesizeColumns(42);

/**
 * Stella's fluted-glass blue wave backdrop, synthesized from the same column
 * grammar as the repository banner. Adapts to light and dark mode.
 */
export const FlutedBrandBackdrop = () => {
  const isDark = useColorScheme() === "dark";
  const ui = useUiColors();
  const alphaScale = isDark ? 0.22 : 0.42;

  return (
    <Svg
      pointerEvents="none"
      preserveAspectRatio="none"
      style={StyleSheet.absoluteFill}
      viewBox={`0 0 ${String(SVG_W)} ${String(SVG_H)}`}
    >
      <Defs>
        {COLUMNS.map((col) => (
          <LinearGradient id={col.id} key={col.id} x1="0" x2="0" y1="0" y2="1">
            {col.ramp.map((alpha, stopIndex) => {
              const offset = Y_FRACTIONS.at(stopIndex) ?? 0;
              return (
                <Stop
                  key={offset}
                  offset={offset}
                  stopColor={isDark ? ui.foreground : col.lightColor}
                  stopOpacity={Math.min(1, alpha * alphaScale)}
                />
              );
            })}
          </LinearGradient>
        ))}
      </Defs>
      {COLUMNS.map((col) => (
        <Rect
          fill={`url(#${col.id})`}
          height={SVG_H}
          key={col.id}
          width={col.width}
          x={col.x}
          y={0}
        />
      ))}
    </Svg>
  );
};
