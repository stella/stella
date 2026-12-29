/**
 * Every URL the API builds for a client to call back fits the edge and is
 * accepted by the route that serves it, for the longest values its inputs
 * can take. The delivery link's own property lives beside its grant
 * (`lib/file-delivery/grant.test.ts`).
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  FILE_PART_KINDS,
  FILE_PART_MAX_DEPTH,
  FILE_PART_MAX_INDEX,
  type FilePart,
} from "@stll/api-contract/file-parts";
import { assertProperty, propertySeed } from "@stll/property-testing";

import "@/api/tests/setup-env";

import { personalDataExportDownloadUrl } from "@/api/handlers/account-exports/download/get";
import { judgePortraitPath } from "@/api/handlers/case-law/judges/portrait";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createFileContentGrant,
  FILE_CONTENT_GRANT_TTL_MS,
} from "@/api/lib/files/file-content-grant";
import { fileContentGrantUrlAt } from "@/api/lib/files/read-file";
import { checkBuiltUrl } from "@/api/tests/built-url";

/** API bases a deployment configures, the longest mount included. */
const apiBase = fc.constantFrom(
  "http://localhost:3001",
  "https://api.example.test",
  "https://app.example.test/api",
);

/** An id `AUTH_PROVIDER_ID_PATTERN` admits, up to its full length. */
const authId = fc.string({
  unit: fc.constantFrom(
    ...Array.from(
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-",
    ),
  ),
  minLength: 1,
  maxLength: 128,
  size: "max",
});

/** A part `depth` containers deep, at any kind and position. */
const filePart = (depth: number): fc.Arbitrary<FilePart> =>
  fc
    .record({
      kind: fc.constantFrom(...Object.values(FILE_PART_KINDS)),
      index: fc.integer({ min: 0, max: FILE_PART_MAX_INDEX }),
    })
    .chain((part) =>
      depth > 1
        ? filePart(depth - 1).map((within) => ({ ...part, within }))
        : fc.constant(part),
    );

describe("API URL builders", () => {
  test("a file content grant's URL fits the edge and its route", async () => {
    await assertProperty(
      "a file content grant's URL fits the edge and its route",
      fc.asyncProperty(
        apiBase,
        fc.record({
          fieldId: fc.uuid({ version: 7 }),
          workspaceId: fc.uuid({ version: 7 }),
          organizationId: authId,
          userId: authId,
          purpose: fc.constantFrom("download", "display", "native-display"),
          part: fc.option(
            fc
              .integer({ min: 1, max: FILE_PART_MAX_DEPTH })
              .chain((depth) => filePart(depth)),
          ),
          now: fc.integer({
            min: 0,
            max: Number.MAX_SAFE_INTEGER - FILE_CONTENT_GRANT_TTL_MS,
          }),
        }),
        async (base, grant) => {
          const issued = createFileContentGrant({
            ...grant,
            fieldId: toSafeId<"field">(grant.fieldId),
            workspaceId: toSafeId<"workspace">(grant.workspaceId),
            organizationId: toSafeId<"organization">(grant.organizationId),
            userId: toSafeId<"user">(grant.userId),
            key: new Uint8Array(32).fill(7),
          });
          expect(
            await checkBuiltUrl({
              url: fileContentGrantUrlAt(base, issued),
              apiBaseUrl: base,
              method: "GET",
              routePath: "/v1/file-content/:grant",
            }),
          ).toMatchObject({ fitsEdge: true, paramsAccepted: true });
        },
      ),
      { numRuns: 200, seed: propertySeed() },
    );
  });

  test("a personal data export's download URL fits the edge and its route", async () => {
    await assertProperty(
      "a personal data export's download URL fits the edge and its route",
      fc.asyncProperty(
        apiBase,
        fc.uuid({ version: 7 }),
        async (base, exportId) => {
          expect(
            await checkBuiltUrl({
              url: personalDataExportDownloadUrl(base, exportId),
              apiBaseUrl: base,
              method: "GET",
              routePath: "/v1/me/data-exports/:exportId/download",
            }),
          ).toMatchObject({ fitsEdge: true, paramsAccepted: true });
        },
      ),
      { numRuns: 100, seed: propertySeed() },
    );
  });

  test("a judge portrait's path fits the edge and its route", async () => {
    await assertProperty(
      "a judge portrait's path fits the edge and its route",
      fc.asyncProperty(
        apiBase,
        fc.uuid({ version: 7 }),
        async (base, judgeId) => {
          const path = judgePortraitPath(toSafeId<"caseLawJudge">(judgeId));
          expect(
            await checkBuiltUrl({
              url: `${base.replace(/\/$/u, "")}${path}`,
              apiBaseUrl: base,
              method: "GET",
              routePath: "/v1/case/judges/:judgeId/portrait",
            }),
          ).toMatchObject({ fitsEdge: true, paramsAccepted: true });
        },
      ),
      { numRuns: 100, seed: propertySeed() },
    );
  });
});
