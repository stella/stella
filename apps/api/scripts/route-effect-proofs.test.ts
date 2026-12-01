import { expect, test } from "bun:test";

import { checkRouteEffectProofs, mountedRead } from "./route-effect-proofs";

const declared = [
  "GET /v1/files/:fileId/url",
  "GET /v1/entities/:entityId",
  "GET /v1/templates/:templateId",
];

test("a proof names its declared read, or the one read its unprefixed path ends", () => {
  expect(mountedRead("GET /v1/files/:fileId/url", declared)).toBe(
    "GET /v1/files/:fileId/url",
  );
  expect(mountedRead("GET /:fileId/url", declared)).toBe(
    "GET /v1/files/:fileId/url",
  );
  // Another method, an ambiguous suffix or a test-only route names none.
  expect(mountedRead("POST /:fileId/url", declared)).toBeUndefined();
  expect(
    mountedRead("GET /:entityId", ["GET /a/:entityId", "GET /b/:entityId"]),
  ).toBeUndefined();
  expect(mountedRead("GET /test-only", declared)).toBeUndefined();
});

test("a read proven in CI that still waits on the baseline is reported", () => {
  expect(
    checkRouteEffectProofs({
      lines: ["GET /:fileId/url", "GET /v1/entities/:entityId", "GET /x"],
      committed: ["GET /v1/files/:fileId/url"],
      baseline: ["GET /v1/entities/:entityId", "GET /v1/templates/:templateId"],
    }),
  ).toEqual({
    proven: ["GET /v1/entities/:entityId", "GET /v1/files/:fileId/url"],
    unmapped: ["GET /x"],
    fresh: ["GET /v1/entities/:entityId"],
  });
});
