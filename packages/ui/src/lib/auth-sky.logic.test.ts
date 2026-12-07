import { describe, expect, test } from "bun:test";

import {
  AUTH_SKY_PHASE_START_HOURS,
  AUTH_SKY_PHASES,
  authSkyPhaseAt,
} from "./auth-sky.logic";
import type { AuthSkyPhase } from "./auth-sky.logic";

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** The approved schedule, written out by hour ranges. */
const expectedPhase = (hour: number): AuthSkyPhase => {
  if (hour >= 5 && hour <= 8) {
    return "dawn";
  }
  if (hour >= 9 && hour <= 16) {
    return "day";
  }
  if (hour >= 17 && hour <= 19) {
    return "golden";
  }
  return "dusk";
};

describe("authSkyPhaseAt", () => {
  test.each(HOURS)("hour %i follows the approved schedule", (hour) => {
    expect(authSkyPhaseAt(hour)).toBe(expectedPhase(hour));
  });

  test("every hour falls in exactly one phase's span", () => {
    for (const hour of HOURS) {
      const containing = AUTH_SKY_PHASES.filter((phase, index) => {
        const start = AUTH_SKY_PHASE_START_HOURS[phase];
        const next = AUTH_SKY_PHASES[(index + 1) % AUTH_SKY_PHASES.length];
        const end =
          next === undefined ? start : AUTH_SKY_PHASE_START_HOURS[next];
        return start < end
          ? hour >= start && hour < end
          : hour >= start || hour < end;
      });
      expect({ hour, containing }).toEqual({
        hour,
        containing: [authSkyPhaseAt(hour)],
      });
    }
  });

  test("each phase starts on its own hour and the starts run in day order", () => {
    const starts = AUTH_SKY_PHASES.map(
      (phase) => AUTH_SKY_PHASE_START_HOURS[phase],
    );
    expect(starts).toEqual(starts.toSorted((a, b) => a - b));
    expect(new Set(starts).size).toBe(AUTH_SKY_PHASES.length);
    for (const phase of AUTH_SKY_PHASES) {
      const start = AUTH_SKY_PHASE_START_HOURS[phase];
      expect(Number.isInteger(start) && start >= 0 && start <= 23).toBe(true);
      expect(authSkyPhaseAt(start)).toBe(phase);
      expect(authSkyPhaseAt((start + 23) % 24)).not.toBe(phase);
    }
  });

  test("every phase is reached during a day", () => {
    expect(new Set(HOURS.map(authSkyPhaseAt))).toEqual(
      new Set(AUTH_SKY_PHASES),
    );
  });
});
