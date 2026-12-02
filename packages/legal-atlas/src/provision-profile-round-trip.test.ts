/**
 * Every registered provision profile reads back every citation it prints:
 * the round-trip self-check in `provision-profile-round-trip.test-support.ts`
 * over each profile the registry lists, so a profile registered later is
 * checked without anyone adding it here.
 */
import { describe, expect, test } from "bun:test";

import { PROVISION_PATH_STRUCTURES } from "./eu-provision-path";
import {
  pathRoundTripReport,
  SAMPLE_LABELS,
} from "./eu-provision-path-round-trip.test-support";
import { PROFILED_PROVISION_PROFILES } from "./provision-citation-profiles";
import { roundTripReport } from "./provision-profile-round-trip.test-support";

const CITED_ON = "2026-10-14";

/**
 * The most of its enumerated paths a profile's own check may refuse: a
 * profile whose anchors do not nest some levels refuses those paths, but
 * one that refused most of its space would pass by checking little.
 */
const MAX_REFUSED_SHARE = 0.25;

describe("every registered provision profile", () => {
  test.each(Object.entries(PROFILED_PROVISION_PROFILES))(
    "%s reads back every citation it prints",
    (_jurisdiction, profile) => {
      const report = roundTripReport(profile, CITED_ON);
      expect(report.units.length).toBeGreaterThan(0);
      expect(report.checked).toBeGreaterThan(100);
      // Every unit the profile has terms for is read back with an act alias.
      expect(report.skipped.units).toEqual([]);
      expect(
        report.skipped.refusedPaths.length /
          (report.checked + report.skipped.refusedPaths.length),
      ).toBeLessThanOrEqual(MAX_REFUSED_SHARE);
      expect(report.failures.slice(0, 10)).toEqual([]);
    },
    60_000, // timeout: thousands of printed citations read back per profile
  );
});

describe("every registered path structure", () => {
  test.each(Object.entries(PROVISION_PATH_STRUCTURES))(
    "%s reads back every root shape it can spell",
    (name, structure) => {
      const samples = SAMPLE_LABELS[name];
      // A structure registered later brings its sample labels with it.
      expect(samples).toBeDefined();
      if (samples === undefined) {
        return;
      }
      const report = pathRoundTripReport(structure, samples);
      expect(report.checked).toBeGreaterThan(1000);
      expect(report.legacy).toBeGreaterThan(0);
      expect(report.failures.slice(0, 10)).toEqual([]);
    },
    60_000, // timeout: thousands of paths printed, read and stored per structure
  );
});
