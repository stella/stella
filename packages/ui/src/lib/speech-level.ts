export const SILENT_DBFS = -120;

export type AutoLevel = {
  peak: number;
  room: number;
};

export type RgbColor = readonly [number, number, number];

export type DotScopePalette = {
  readonly base: RgbColor;
  readonly core: RgbColor;
};

const AUTO_MIN_SPAN = 16;
const AUTO_RANGE = 24;
const AUTO_ROOM_MARGIN = 5;
const AUTO_ATTACK = 0.04;
const AUTO_ROOM_FALL = 0.3;
const AUTO_ROOM_RISE = 6;

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

export const createAutoLevel = (): AutoLevel => ({
  peak: -30,
  room: -55,
});

type StepAutoLevelArgs = {
  readonly loudness: number;
  readonly dt: number;
  readonly release: number;
  readonly noiseFloor: number;
};

/** Adapts to room noise floor and speaker peak, returning a 0..1 voice level. */
export const stepAutoLevel = (
  auto: AutoLevel,
  { loudness, dt, release, noiseFloor }: StepAutoLevelArgs,
): number => {
  const db = Number.isFinite(loudness)
    ? Math.max(loudness, SILENT_DBFS)
    : SILENT_DBFS;
  const follow = (current: number, target: number, time: number): number =>
    current + (target - current) * (1 - Math.exp(-dt / Math.max(time, 1e-3)));

  auto.room = follow(
    auto.room,
    db,
    db < auto.room ? AUTO_ROOM_FALL : AUTO_ROOM_RISE,
  );
  const lowest = Math.max(auto.room, noiseFloor) + AUTO_MIN_SPAN;
  auto.peak =
    db > auto.peak
      ? follow(auto.peak, db, AUTO_ATTACK)
      : follow(auto.peak, lowest, release);
  auto.peak = Math.max(auto.peak, lowest);
  const low = Math.max(
    Math.max(auto.room, noiseFloor) + AUTO_ROOM_MARGIN,
    auto.peak - AUTO_RANGE,
  );
  return clamp((db - low) / Math.max(auto.peak - low, 1), 0, 1);
};

export const mixRgb = (a: RgbColor, b: RgbColor, t: number): RgbColor => {
  const k = clamp(t, 0, 1);
  return [
    Math.round(mix(a[0], b[0], k)),
    Math.round(mix(a[1], b[1], k)),
    Math.round(mix(a[2], b[2], k)),
  ];
};

const DARK_ACTIVE_BASE: RgbColor = [219, 212, 196];
const DARK_ACTIVE_CORE: RgbColor = [250, 245, 235];
const DARK_COOL_BASE: RgbColor = [166, 194, 224];
const DARK_COOL_CORE: RgbColor = [226, 238, 250];

const LIGHT_ACTIVE_BASE: RgbColor = [82, 74, 64];
const LIGHT_ACTIVE_CORE: RgbColor = [28, 25, 23];
const LIGHT_COOL_BASE: RgbColor = [76, 108, 146];
const LIGHT_COOL_CORE: RgbColor = [42, 68, 102];

/** Theme-aware dot palette transitioning from warm neutral while listening to
 *  cool slate-blue while finishing. */
export const resolveDotScopePalette = (
  isDark: boolean,
  cool: number,
): DotScopePalette => {
  const activeBase = isDark ? DARK_ACTIVE_BASE : LIGHT_ACTIVE_BASE;
  const activeCore = isDark ? DARK_ACTIVE_CORE : LIGHT_ACTIVE_CORE;
  const coolBase = isDark ? DARK_COOL_BASE : LIGHT_COOL_BASE;
  const coolCore = isDark ? DARK_COOL_CORE : LIGHT_COOL_CORE;
  return {
    base: mixRgb(activeBase, coolBase, cool),
    core: mixRgb(activeCore, coolCore, cool),
  };
};

/** Seconds and dBFS used by every microphone display. */
export const SPEECH_LEVEL = { autoRelease: 2.4, noiseFloor: -58 } as const;
