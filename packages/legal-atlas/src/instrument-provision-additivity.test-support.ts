import { expect } from "bun:test";

import {
  type EuCitationOptions,
  inspectEuProvisionCitations,
  inspectInstrumentProvisionCitations,
  locateEuProvisionCitations,
  locateInstrumentProvisionCitations,
} from "./eu-provision-citations";

type InputRecorder = (text: string, citedOn: string | null) => void;
let recordInput: InputRecorder | undefined;

export const setInstrumentAdditivityRecorder = (
  recorder: InputRecorder,
): void => {
  recordInput = recorder;
};

/** Applied to every locating fixture and generated language-matrix input. */
export const assertInstrumentAdditivity = (
  text: string,
  options: EuCitationOptions = {},
): void => {
  recordInput?.(text, options.citedOn ?? null);
  const legacy = locateEuProvisionCitations(text, options);
  const off = locateInstrumentProvisionCitations(text, {
    ...options,
    namedForms: false,
  });
  const on = locateInstrumentProvisionCitations(text, options);
  expect(off).toEqual(legacy);
  expect(on.slice(0, legacy.length)).toEqual(legacy);
  const analyses = inspectEuProvisionCitations(text, options);
  expect(
    inspectInstrumentProvisionCitations(text, {
      ...options,
      namedForms: false,
    }),
  ).toEqual(analyses);
  const enabled = inspectInstrumentProvisionCitations(text, options);
  expect(enabled.slice(0, analyses.length)).toEqual(analyses);
  for (const row of enabled.slice(analyses.length)) {
    if (row.status === "unbound") {
      expect(
        legacy.some(
          (old) =>
            old.provisionSpan.start < row.provisionSpan.end &&
            row.provisionSpan.start < old.provisionSpan.end,
        ),
      ).toBe(false);
      expect(
        legacy.some(
          (old) =>
            old.instrumentSpan.start < row.instrumentSpan.end &&
            row.instrumentSpan.start < old.instrumentSpan.end,
        ),
      ).toBe(false);
    }
  }
  for (const row of on.slice(legacy.length)) {
    expect("provenance" in row).toBe(true);
    if (!("provenance" in row)) {
      continue;
    }
    if (row.provenance.type === "expanded-list") {
      expect(row.provenance.legacyIndices.length).toBeGreaterThan(0);
      for (const index of row.provenance.legacyIndices) {
        const old = legacy.at(index);
        expect(old).toBeDefined();
        if (old !== undefined) {
          expect(row.instrumentSpan).toEqual(old.instrumentSpan);
          expect(row.provisionSpan.start).toBeLessThanOrEqual(
            old.provisionSpan.start,
          );
          expect(row.provisionSpan.end).toBeGreaterThanOrEqual(
            old.provisionSpan.end,
          );
        }
      }
    } else {
      expect(row.provenance.type).toBe("addition");
      expect(
        legacy.some(
          (old) =>
            old.provisionSpan.start < row.provisionSpan.end &&
            row.provisionSpan.start < old.provisionSpan.end,
        ),
      ).toBe(false);
    }
  }
};
