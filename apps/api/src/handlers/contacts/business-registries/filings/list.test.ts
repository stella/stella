import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import businessRegistryFilings from "./list";

type FilingsCtx = Parameters<typeof businessRegistryFilings.handler>[0];

const FILING_ID = "cz-sbirka:90000001:10001:70001";

const call = async (query: FilingsCtx["query"]) =>
  await businessRegistryFilings.handler(
    asTestRaw<FilingsCtx>({
      query,
      request: new Request(
        "https://example.test/v1/contacts/business-registries/filings",
      ),
      route: "/v1/contacts/business-registries/filings" satisfies ApiRoutePath,
      safeDb: () => panic("A refused read must not reach the database"),
      scopedDb: () => panic("A refused read must not reach the database"),
      memberRole: sessionMemberRole("owner"),
      session: {
        id: null,
        activeOrganizationId: toSafeId<"organization">("org_test123"),
      },
      user: { id: toSafeId<"user">("user_test123") },
      orgAIConfig: null,
    }),
  );

describe("Czech filings route", () => {
  test("a full read names the one filing it fetches", async () => {
    expect(await call({ detail: "full" })).toMatchObject({
      code: 400,
      response: {
        code: "validation_error",
        issues: [{ path: "ids" }],
      },
    });
  });

  test("a listing needs the company's IČO", async () => {
    expect(await call({})).toMatchObject({
      code: 400,
      response: {
        code: "validation_error",
        issues: [{ path: "q" }],
      },
    });
  });

  test("the query takes one filing id and a valid IČO", () => {
    const schema = businessRegistryFilings.config.query;
    expect(v.safeParse(schema, { ids: [FILING_ID, FILING_ID] }).success).toBe(
      false,
    );
    expect(v.safeParse(schema, { ids: ["not-a-filing"] }).success).toBe(false);
    expect(v.safeParse(schema, { q: "12345678" }).success).toBe(false);
    expect(
      v.parse(schema, { q: "99000008", ids: FILING_ID, detail: "full" }),
    ).toMatchObject({ q: "99000008", ids: [FILING_ID], detail: "full" });
  });
});
