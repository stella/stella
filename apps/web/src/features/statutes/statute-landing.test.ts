import { describe, expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";

import { statuteLanding } from "@/features/statutes/statute-landing";
import type { StatuteLandingRequest } from "@/features/statutes/statute-landing";

const block = (anchorId: string): Block => ({
  anchorId,
  id: anchorId,
  inlines: [{ type: "text", text: anchorId }],
  plainText: anchorId,
  type: "paragraph",
});

// The act's opening, and the provisions only the rest of it holds.
const HEAD = [block("par_1"), block("par_2")];
const WHOLE = [...HEAD, block("par_3"), block("prilohy-cl_7")];

const request = (
  overrides: Partial<StatuteLandingRequest>,
): StatuteLandingRequest => ({
  blocks: WHOLE,
  complete: true,
  version: {
    country: "CZE",
    versionValidFrom: "2026-01-01",
    versionValidTo: "2028-01-01",
    windowDispositionBasis: null,
  },
  wordingDay: "2026-12-22",
  exactJumpId: null,
  requestedAnchorId: "",
  requestedJump: undefined,
  browserLands: true,
  ...overrides,
});

describe("a page with the whole act", () => {
  test("lands nowhere when the URL names nothing", () => {
    expect(statuteLanding(request({}))).toEqual({ type: "land", jumps: [] });
  });

  test("goes to the outline entry a jump names", () => {
    expect(
      statuteLanding(request({ requestedJump: "§ 3", exactJumpId: "par_3" })),
    ).toEqual({ type: "land", jumps: ["par_3"] });
  });

  test("leaves an exact fragment to the browser, and resolves a local one", () => {
    expect(statuteLanding(request({ requestedAnchorId: "par_3" }))).toEqual({
      type: "land",
      jumps: [],
    });
    expect(statuteLanding(request({ requestedAnchorId: "cl_7" }))).toEqual({
      type: "land",
      jumps: ["prilohy-cl_7"],
    });
  });
});

describe("a provision printed in two wordings", () => {
  const heading = (anchorId: string, type: "until" | "from"): Block => ({
    id: anchorId,
    anchorId,
    inlines: [{ type: "text", text: anchorId }],
    plainText: anchorId,
    type: "heading",
    level: 2,
    wording: { type, date: "2027-04-01" },
  });
  const blocks = [
    heading("par_1", "until"),
    block("par_1-odst_1"),
    heading("par_1~2", "from"),
    block("par_1~2-odst_1"),
  ];
  const landingOn = (wordingDay: string) =>
    statuteLanding(
      request({ blocks, requestedAnchorId: "par_1-odst_1", wordingDay }),
    );

  test("opens the wording the day reads", () => {
    expect(landingOn("2027-04-01")).toEqual({
      type: "land",
      jumps: ["par_1~2-odst_1"],
    });
    expect(landingOn("2027-03-31")).toEqual({ type: "land", jumps: [] });
  });

  test("reads a day outside the version as the nearest one inside it", () => {
    expect(landingOn("2030-01-01")).toEqual({
      type: "land",
      jumps: ["par_1~2-odst_1"],
    });
    expect(landingOn("2020-01-01")).toEqual({ type: "land", jumps: [] });
  });

  test("opens the first wording printed when the day determines none", () => {
    expect(
      statuteLanding(
        request({
          blocks: blocks.slice(2),
          requestedAnchorId: "par_1-odst_1",
          wordingDay: "2027-03-31",
        }),
      ),
    ).toEqual({ type: "land", jumps: ["par_1~2-odst_1"] });
  });

  test("waits for the whole act before choosing", () => {
    expect(
      statuteLanding(
        request({
          blocks: blocks.slice(0, 2),
          complete: false,
          requestedAnchorId: "par_1-odst_1",
          wordingDay: "2027-04-01",
        }),
      ),
    ).toEqual({ type: "wait" });
  });
});

describe("a provision printed without dates", () => {
  const CZECH = [
    ["par_1", "par_1"],
    ["par_1-odst_1", "par_1-odst_1"],
    ["prilohy-cl_7", "prilohy-cl_7"],
    ["cl_7", "prilohy-cl_7"],
  ] as const;
  const SLOVAK = [
    ["paragraf-36", "paragraf-36"],
    ["paragraf-36.pismeno-a", "paragraf-36.pismeno-a"],
  ] as const;
  const ACTS = [
    { country: "CZE", requests: CZECH },
    { country: "SVK", requests: SLOVAK },
  ];

  // The head holds every block asked for, so waiting for the rest would hold
  // back a landing the page can make at once.
  test("lands on its own block at once, whatever the day", () => {
    for (const { country, requests } of ACTS) {
      const blocks = [...new Set(requests.map(([, printed]) => printed))].map(
        (anchorId) => block(anchorId),
      );
      for (const [requestedAnchorId, printed] of requests) {
        for (const complete of [false, true]) {
          for (const wordingDay of ["2020-01-01", "2026-12-22", "2030-01-01"]) {
            expect(
              statuteLanding(
                request({
                  blocks,
                  complete,
                  requestedAnchorId,
                  version: {
                    country,
                    versionValidFrom: "2026-01-01",
                    versionValidTo: null,
                    windowDispositionBasis: null,
                  },
                  wordingDay,
                }),
              ),
            ).toEqual({
              type: "land",
              jumps: printed === requestedAnchorId ? [] : [printed],
            });
          }
        }
      }
    }
  });
});

describe("a page with only the act's head", () => {
  test("lands at once on a target the head holds", () => {
    expect(
      statuteLanding(
        request({
          blocks: HEAD,
          complete: false,
          requestedJump: "§ 2",
          exactJumpId: "par_2",
        }),
      ),
    ).toEqual({ type: "land", jumps: ["par_2"] });
  });

  test("waits for the rest when the target is after the head", () => {
    expect(
      statuteLanding(
        request({
          blocks: HEAD,
          complete: false,
          requestedJump: "§ 3",
          exactJumpId: "par_3",
        }),
      ),
    ).toEqual({ type: "wait" });
    expect(
      statuteLanding(
        request({ blocks: HEAD, complete: false, requestedAnchorId: "par_3" }),
      ),
    ).toEqual({ type: "wait" });
  });

  test("goes to a fragment that arrived with the rest itself", () => {
    // The browser looked for it on the first paint and found nothing.
    expect(
      statuteLanding(
        request({ requestedAnchorId: "par_3", browserLands: false }),
      ),
    ).toEqual({ type: "land", jumps: ["par_3"] });
  });
});
