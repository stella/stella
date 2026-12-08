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
  country: "CZE",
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
