import { expect, test } from "bun:test";

import { mountedRead, reportRouteEffectProofs } from "./route-effect-proofs";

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

test("a shard reports the committed proofs it proved again", () => {
  expect(
    reportRouteEffectProofs({
      lines: ["GET /:fileId/url", "GET /x"],
      committed: ["GET /v1/files/:fileId/url", "GET /v1/entities/:entityId"],
    }),
  ).toEqual({
    proven: ["GET /v1/files/:fileId/url"],
    unmapped: ["GET /x"],
  });
});
