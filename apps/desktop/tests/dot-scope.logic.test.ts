import { describe, expect, test } from "bun:test";

import {
  advanceDotScope,
  computeDotVisual,
  createAutoLevel,
  createDotScopeState,
  createSpring,
  DOT_SCOPE_PHASES,
  dotEdgeMask,
  isDotScopeSettled,
  readDotScopePose,
  resolveDotScopePalette,
  SILENT_DBFS,
  stepAutoLevel,
  stepSpring,
} from "../src/dictation/dot-scope.logic";
import type {
  DotScopeFrame,
  DotScopeState,
} from "../src/dictation/dot-scope.logic";

const runFor = (
  state: DotScopeState,
  seconds: number,
  frame: DotScopeFrame,
  fps = 60,
): void => {
  const steps = Math.round(seconds * fps);
  const dt = 1 / fps;
  for (let i = 0; i < steps; i += 1) {
    advanceDotScope(state, dt, frame);
  }
};

const totalLitPower = (state: DotScopeState): number => {
  let sum = 0;
  for (let i = 0; i < state.dots.length; i += 2) {
    sum += state.dots[i] ?? 0;
  }
  return sum;
};

const verticalSpread = (state: DotScopeState): number => {
  const { columns, rows } = state.config;
  const mid = (rows - 1) / 2;
  let spread = 0;
  for (let j = 0; j < rows; j += 1) {
    const dist = Math.abs(j - mid);
    for (let i = 0; i < columns; i += 1) {
      const power = state.dots[(j * columns + i) * 2] ?? 0;
      spread += power * dist;
    }
  }
  return spread;
};

describe("dot-scope spring", () => {
  test("converges across underdamped, critically damped, and overdamped specs", () => {
    const specs = [
      { duration: 0.24, bounce: 0.25 },
      { duration: 0.24, bounce: 0 },
      { duration: 0.24, bounce: -0.35 },
    ];
    for (const spec of specs) {
      const spring = createSpring(0);
      for (let i = 0; i < 240; i += 1) {
        stepSpring(spring, { target: 1, spec, dt: 1 / 120 });
      }
      expect(spring.x).toBeCloseTo(1, 3);
      expect(Math.abs(spring.v)).toBeLessThan(0.01);
    }
  });

  test("ignores non-positive and non-finite dt", () => {
    const spring = createSpring(0.5);
    stepSpring(spring, {
      target: 1,
      spec: { duration: 0.2, bounce: 0 },
      dt: 0,
    });
    stepSpring(spring, {
      target: 1,
      spec: { duration: 0.2, bounce: 0 },
      dt: Number.NaN,
    });
    expect(spring.x).toBe(0.5);
  });
});

describe("dot-scope auto-level", () => {
  test("stays at 0 for silence and rises toward 1 for speech", () => {
    const auto = createAutoLevel();
    let silentLevel = 0;
    for (let i = 0; i < 60; i += 1) {
      silentLevel = stepAutoLevel(auto, {
        loudness: SILENT_DBFS,
        dt: 1 / 60,
        release: 2.4,
        noiseFloor: -58,
      });
    }
    expect(silentLevel).toBe(0);

    let speechLevel = 0;
    for (let i = 0; i < 30; i += 1) {
      speechLevel = stepAutoLevel(auto, {
        loudness: -24,
        dt: 1 / 60,
        release: 2.4,
        noiseFloor: -58,
      });
    }
    expect(speechLevel).toBeGreaterThan(0.75);
    expect(speechLevel).toBeLessThanOrEqual(1);
  });

  test("handles non-finite loudness as silence", () => {
    const auto = createAutoLevel();
    const level = stepAutoLevel(auto, {
      loudness: Number.NaN,
      dt: 1 / 60,
      release: 2.4,
      noiseFloor: -58,
    });
    expect(level).toBe(0);
  });
});

describe("dot-scope simulation", () => {
  test("transitions cleanly through listening, finishing, and hidden", () => {
    const state = createDotScopeState();
    expect(isDotScopeSettled(state)).toBe(true);

    const listening: DotScopeFrame = {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: -30,
      reduceMotion: false,
    };
    runFor(state, 0.8, listening);
    const listeningPose = readDotScopePose(state);
    expect(listeningPose.opacity).toBeGreaterThan(0.95);
    expect(listeningPose.live).toBeGreaterThan(0.7);
    expect(listeningPose.cool).toBeLessThan(0.05);
    expect(isDotScopeSettled(state)).toBe(false);

    const finishing: DotScopeFrame = {
      phase: DOT_SCOPE_PHASES.finishing,
      loudness: SILENT_DBFS,
      reduceMotion: false,
    };
    runFor(state, 0.8, finishing);
    const finishingPose = readDotScopePose(state);
    expect(finishingPose.cool).toBeGreaterThan(0.95);
    expect(finishingPose.live).toBeLessThan(0.3);

    const hidden: DotScopeFrame = {
      phase: DOT_SCOPE_PHASES.hidden,
      loudness: SILENT_DBFS,
      reduceMotion: false,
    };
    runFor(state, 1.2, hidden);
    expect(isDotScopeSettled(state)).toBe(true);
    expect(readDotScopePose(state).opacity).toBeLessThan(0.002);
  });

  test("reacts to live voice loudness with greater vertical spread than silence", () => {
    const quiet = createDotScopeState();
    const speaking = createDotScopeState();

    runFor(quiet, 0.9, {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: SILENT_DBFS,
      reduceMotion: false,
    });
    runFor(speaking, 0.9, {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: -20,
      reduceMotion: false,
    });

    expect(verticalSpread(speaking)).toBeGreaterThan(
      verticalSpread(quiet) * 1.2,
    );
  });

  test("produces identical state at 60 Hz and 120 Hz", () => {
    const at60 = createDotScopeState();
    const at120 = createDotScopeState();
    const frame: DotScopeFrame = {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: -28,
      reduceMotion: false,
    };

    for (let i = 0; i < 60; i += 1) {
      advanceDotScope(at60, 1 / 60, frame);
      advanceDotScope(at120, 1 / 120, frame);
      advanceDotScope(at120, 1 / 120, frame);
    }

    expect(readDotScopePose(at60)).toEqual(readDotScopePose(at120));
    expect(Array.from(at60.dots)).toEqual(Array.from(at120.dots));
  });

  test("holds a still visible braid and settles under reduced motion", () => {
    const state = createDotScopeState();
    const reduced: DotScopeFrame = {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: -24,
      reduceMotion: true,
    };
    runFor(state, 1.2, reduced);
    expect(isDotScopeSettled(state)).toBe(true);
    expect(totalLitPower(state)).toBeGreaterThan(10);

    const before = Float32Array.from(state.dots);
    runFor(state, 0.5, reduced);
    let maxDrift = 0;
    for (let i = 0; i < before.length; i += 2) {
      const diff = Math.abs((before[i] ?? 0) - (state.dots[i] ?? 0));
      if (diff > maxDrift) {
        maxDrift = diff;
      }
    }
    expect(maxDrift).toBeLessThan(1e-3);
  });

  test("clears live speech history when reduced motion is enabled mid-speech", () => {
    const freshReduced = createDotScopeState();
    const reducedFrame: DotScopeFrame = {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: -24,
      reduceMotion: true,
    };
    runFor(freshReduced, 1.2, reducedFrame);

    const midSpeech = createDotScopeState();
    runFor(midSpeech, 0.9, {
      phase: DOT_SCOPE_PHASES.listening,
      loudness: -18,
      reduceMotion: false,
    });
    advanceDotScope(midSpeech, 1 / 60, reducedFrame);
    expect(isDotScopeSettled(midSpeech)).toBe(true);

    let maxDiff = 0;
    for (let i = 0; i < freshReduced.dots.length; i += 2) {
      const diff = Math.abs(
        (freshReduced.dots[i] ?? 0) - (midSpeech.dots[i] ?? 0),
      );
      if (diff > maxDiff) {
        maxDiff = diff;
      }
    }
    expect(maxDiff).toBeLessThan(1e-3);
  });
});

describe("dot-scope visual math", () => {
  test("fades dots symmetrically at both strip ends", () => {
    expect(dotEdgeMask(0, 54, 14)).toBe(1);
    expect(dotEdgeMask(-54, 54, 14)).toBe(0);
    expect(dotEdgeMask(54, 54, 14)).toBe(0);
    expect(dotEdgeMask(-47, 54, 14)).toBeCloseTo(dotEdgeMask(47, 54, 14), 6);
    expect(dotEdgeMask(-47, 54, 14)).toBeGreaterThan(0);
    expect(dotEdgeMask(-47, 54, 14)).toBeLessThan(1);
  });

  test("increases dot alpha, radius, and core mix with power in dark and light themes", () => {
    for (const isDark of [true, false]) {
      const dim = computeDotVisual({
        power: 0.05,
        fresh: 0.2,
        rowNorm: 0.2,
        mask: 1,
        live: 1,
        cool: 0,
        grid: 1,
        isDark,
      });
      const bright = computeDotVisual({
        power: 0.9,
        fresh: 0.9,
        rowNorm: 0.2,
        mask: 1,
        live: 1,
        cool: 0,
        grid: 1,
        isDark,
      });
      expect(bright.alpha).toBeGreaterThan(dim.alpha);
      expect(bright.radiusScale).toBeGreaterThan(dim.radiusScale);
      expect(bright.coreMix).toBeGreaterThan(dim.coreMix);
      expect(bright.alpha).toBeLessThanOrEqual(1);
    }
  });

  test("cools palette from listening tone to finishing tone", () => {
    const darkListening = resolveDotScopePalette(true, 0);
    const darkFinishing = resolveDotScopePalette(true, 1);
    expect(darkFinishing.base[2]).toBeGreaterThan(darkListening.base[2]);

    const lightListening = resolveDotScopePalette(false, 0);
    const lightFinishing = resolveDotScopePalette(false, 1);
    expect(lightFinishing.base[2]).toBeGreaterThan(lightListening.base[2]);
  });
});
