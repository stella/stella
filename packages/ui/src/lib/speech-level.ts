// The automatic level is adapted from Hex (MIT, see NOTICE).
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

export const SPEECH_FRAME_MS = 40;
const HISTORY_MS = 2400;
const QUIET_MS = 5000;

/** Keep levels only. Gaps in capture have no sound to draw. */
export const recentSpeech = () => {
  const auto = createAutoLevel();
  const history: { time: number; level: number }[] = [];
  let lastVoice = 0;
  return (time: number, db: number) => {
    const level = stepAutoLevel(auto, {
      loudness: db,
      dt: SPEECH_FRAME_MS / 1000,
      release: SPEECH_LEVEL.autoRelease,
      noiseFloor: SPEECH_LEVEL.noiseFloor,
    });
    if (level >= 0.035) {
      lastVoice = time;
    }
    history.push({ time, level });
    while (
      history.length > HISTORY_MS / SPEECH_FRAME_MS ||
      (history[0]?.time ?? time) < time - HISTORY_MS
    ) {
      history.shift();
    }
    const quiet = time - lastVoice >= QUIET_MS;
    const start = history[0]?.time ?? time;
    return {
      quiet,
      dim: level < 0.035,
      at(position: number, still: boolean) {
        if (quiet) {
          return 0;
        }
        if (still) {
          return level;
        }
        const target = start + (time - start) * position;
        const next = history.findIndex((point) => point.time >= target);
        const b = history[next];
        const a = history[next - 1];
        if (!a || !b) {
          return b?.level ?? 0;
        }
        const span = b.time - a.time;
        if (span > SPEECH_FRAME_MS * 3 && target < b.time) {
          return 0;
        }
        return span === 0
          ? b.level
          : a.level + ((b.level - a.level) * (target - a.time)) / span;
      },
    };
  };
};

type Reading = ReturnType<ReturnType<typeof recentSpeech>>;

type PaintSpeechOptions = {
  readonly theme?: "dark" | "light";
  readonly scale?: number;
};

export const paintSpeech = (
  canvas: HTMLCanvasElement,
  reading: Reading,
  still: boolean,
  options?: PaintSpeechOptions,
) => {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const scale = options?.scale ?? 1;
  if (!Number.isFinite(scale) || scale <= 0) {
    return;
  }
  const cols = Math.floor(width / (5 * scale));
  if (cols < 2 || !height) {
    return;
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const isDark =
    options?.theme !== undefined
      ? options.theme === "dark"
      : document.documentElement.classList.contains("dark");
  const { core } = resolveDotScopePalette(isDark, 0);
  ctx.fillStyle = `rgb(${core.join(",")})`;
  const pitch = 4.9 * scale;
  const radius = Math.max(
    0,
    Math.min(4, Math.floor((height - 3.8 * scale) / (2 * pitch))),
  );
  const rtl = getComputedStyle(canvas).direction === "rtl";
  for (let x = 0; x < cols; x++) {
    const level = reading.at(x / (cols - 1), still);
    const cx = ((rtl ? cols - x - 0.5 : x + 0.5) * width) / cols;
    for (let y = -radius; y <= radius; y++) {
      if (reading.quiet && y !== 0) {
        continue;
      }
      const power =
        level === 0
          ? 0
          : Math.min(
              1,
              Math.max(0, level * (radius + 0.6) - Math.abs(y) + 0.55),
            );
      const side = (still ? 3.6 : 2.1 + power * 1.7) * scale;
      ctx.globalAlpha = reading.quiet
        ? 0.32
        : 0.085 + 0.915 * power * (reading.dim ? 0.28 : 1);
      ctx.fillRect(
        cx - side / 2,
        height / 2 + y * pitch - side / 2,
        side,
        side,
      );
    }
  }
};
