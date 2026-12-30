import {
  createAutoLevel,
  SILENT_DBFS,
  SPEECH_LEVEL,
  stepAutoLevel,
} from "@stll/ui/speech-level";

export const BLOCK_MS = 40;
const HISTORY_MS = 2400;
const QUIET_MS = 5000;

export const decibels = (samples: Float32Array) => {
  let energy = 0;
  for (const sample of samples) {
    energy += sample * sample;
  }
  return energy > 0 ? 10 * Math.log10(energy / samples.length) : SILENT_DBFS;
};

/** Keep levels only. Gaps in capture have no sound to draw. */
export const recentSpeech = () => {
  const auto = createAutoLevel();
  const history: { time: number; level: number }[] = [];
  let lastVoice = 0;
  return (time: number, db: number) => {
    const level = stepAutoLevel(auto, {
      loudness: db,
      dt: BLOCK_MS / 1000,
      release: SPEECH_LEVEL.autoRelease,
      noiseFloor: SPEECH_LEVEL.noiseFloor,
    });
    if (level >= 0.035) {
      lastVoice = time;
    }
    history.push({ time, level });
    while (
      history.length > HISTORY_MS / BLOCK_MS ||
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
        if (span > BLOCK_MS * 3 && target < b.time) {
          return 0;
        }
        return span === 0
          ? b.level
          : a.level + ((b.level - a.level) * (target - a.time)) / span;
      },
    };
  };
};
