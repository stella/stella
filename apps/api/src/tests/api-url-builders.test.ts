/**
 * Every URL the API builds for a client to call back fits the edge and is
 * accepted by the route that serves it, for the longest values its inputs
 * can take. The delivery link's own property lives beside its grant
 * (`lib/file-delivery/grant.test.ts`).
 */

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty, propertySeed } from "@stll/property-testing";

import "@/api/tests/setup-env";

import { personalDataExportDownloadUrl } from "@/api/handlers/account-exports/download/get";
import { judgePortraitPath } from "@/api/handlers/case-law/judges/portrait";
import { toSafeId } from "@/api/lib/branded-types";
import { checkBuiltUrl } from "@/api/tests/built-url";

/** API bases a deployment configures, the longest mount included. */
const apiBase = fc.constantFrom(
  "http://localhost:3001",
  "https://api.example.test",
  "https://app.example.test/api",
);

describe("API URL builders", () => {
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
