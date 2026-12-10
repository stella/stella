import { describe, expect, test } from "bun:test";

import {
  apiScalingSurface,
  mcpScalingSurface,
  methodMovedBaseEntries,
  parseScalingLedger,
  parseTypedScalingLedger,
  rehomedBaseEntries,
  scalingCoverageViolations,
  withNewWriteRoutes,
} from "./surface";

const route = (method: string, path: string, effect: "read" | "write") => ({
  method,
  path,
  definition: { config: { effect } },
});

describe("scaling coverage census", () => {
  test("a route's declared effect, not its method, files it", () => {
    expect(
      apiScalingSurface([
        route("POST", "/v1/search", "read"),
        route("GET", "/v1/runner", "write"),
        route("GET", "/health", "read"),
      ]),
    ).toEqual({ reads: ["POST /v1/search"], writes: ["GET /v1/runner"] });
  });

  test("a base entry moves to the section its surface's effect selects", () => {
    expect(
      rehomedBaseEntries({
        base: [
          "pendingWriteHarness:POST /v1/search",
          "unmeasuredReads:GET /v1/rows",
          "pendingWriteHarness:DELETE /v1/gone",
        ],
        reads: ["POST /v1/search", "GET /v1/rows"],
        writes: [],
      }),
    ).toEqual([
      "unmeasuredReads:POST /v1/search",
      "unmeasuredReads:GET /v1/rows",
      "pendingWriteHarness:DELETE /v1/gone",
    ]);
  });

  test("a newly mounted read or write requires a measurement or reason", () => {
    // Route table rows as the HTTP core lists them.
    const original = [route("GET", "/v1/rows", "read")];
    const measured = apiScalingSurface(original).reads;
    const mutated = [
      ...original,
      route("GET", "/v1/rows/:id", "read"),
      route("POST", "/v1/rows", "write"),
    ];
    const surface = apiScalingSurface(mutated);
    expect(measured).toEqual(["GET /v1/rows"]);
    expect(
      scalingCoverageViolations({
        surface: surface.reads,
        measured,
        exemptions: [],
      }),
    ).toEqual(["unmeasured: GET /v1/rows/:id"]);
    expect(
      scalingCoverageViolations({
        surface: surface.writes,
        measured: [],
        exemptions: [],
      }),
    ).toEqual(["unmeasured: POST /v1/rows"]);
    const exemptions = [
      {
        id: "GET /v1/rows/:id",
        reason: "Requires a single-row permission fixture",
      },
    ];
    expect(
      scalingCoverageViolations({
        surface: surface.reads,
        measured,
        exemptions,
      }),
    ).toEqual([]);
    expect(
      scalingCoverageViolations({ surface: measured, measured, exemptions }),
    ).toEqual(["stale exemption: GET /v1/rows/:id"]);
  });

  test("tool annotations classify reads independently of tool spelling", () => {
    const surface = mcpScalingSurface([
      { name: "inspect", annotations: { readOnlyHint: true } },
      { name: "read_and_update", annotations: { readOnlyHint: false } },
    ]);
    expect(surface).toEqual({
      reads: ["inspect"],
      writes: ["read_and_update"],
    });
    expect(
      scalingCoverageViolations({
        surface: surface.reads,
        measured: [],
        exemptions: [],
      }),
    ).toEqual(["unmeasured: inspect"]);
  });

  test("ledger membership includes the section and every reason is typed for it", () => {
    expect(
      parseScalingLedger(
        JSON.stringify({
          unmeasuredReads: [
            { id: "GET /v1/rows", reason: { type: "awaits-read-scenario" } },
          ],
          pendingWriteHarness: [],
        }),
        "fixture",
      ),
    ).toEqual(["unmeasuredReads:GET /v1/rows"]);
    for (const ledger of [
      // Prose is not a reason the census can check.
      {
        unmeasuredReads: [{ id: "GET /v1/rows", reason: "pending fixture" }],
        pendingWriteHarness: [],
      },
      // A read section entry cannot claim to await the write harness.
      {
        unmeasuredReads: [
          { id: "GET /v1/rows", reason: { type: "awaits-write-harness" } },
        ],
        pendingWriteHarness: [],
      },
      {
        unmeasuredReads: [],
        pendingWriteHarness: [{ id: "POST /v1/rows" }],
      },
    ]) {
      expect(() => parseTypedScalingLedger(ledger, "fixture")).toThrow(
        "typed reason of their section",
      );
    }
  });

  test("a write route added with its reason may enter the pending write harness", () => {
    const base = ["pendingWriteHarness:POST /v1/rows"];
    const current = [
      "pendingWriteHarness:POST /v1/rows",
      "pendingWriteHarness:POST /v1/rows/apply",
    ];
    const writes = ["POST /v1/rows", "POST /v1/rows/apply"];
    expect(withNewWriteRoutes({ base, current, writes })).toEqual(current);
  });

  test("new read exemptions and entries for no mounted write stay new", () => {
    const base = ["pendingWriteHarness:POST /v1/rows"];
    const allowed = withNewWriteRoutes({
      base,
      current: [
        ...base,
        "unmeasuredReads:GET /v1/rows/apply",
        "pendingWriteHarness:POST /v1/unmounted",
      ],
      writes: ["POST /v1/rows", "GET /v1/rows/apply"],
    });
    expect(allowed).toEqual(base);
  });
});

describe("ledger entries of a route whose method moved", () => {
  test("follow a GET path to its one POST, and nothing else", () => {
    expect(
      methodMovedBaseEntries({
        base: [
          "unmeasuredReads:GET /v1/preview",
          "GET /v1/case/:country/resolve",
          "GET /v1/kept",
          "GET /v1/gone",
          "GET /v1/both",
          "GET /v1/patched",
          "pendingWriteHarness:POST /v1/write",
          "DELETE /v1/removed",
          "mcp:search",
        ],
        mounted: [
          "POST /v1/preview",
          "POST /v1/case/:country/resolve",
          "GET /v1/kept",
          "POST /v1/both",
          "PUT /v1/both",
          "PATCH /v1/patched",
          "GET /v1/write",
          "POST /v1/removed",
        ],
      }),
    ).toEqual([
      "unmeasuredReads:POST /v1/preview",
      "POST /v1/case/:country/resolve",
      "GET /v1/kept",
      "GET /v1/gone",
      "GET /v1/both",
      "GET /v1/patched",
      "pendingWriteHarness:POST /v1/write",
      "DELETE /v1/removed",
      "mcp:search",
    ]);
  });
});
