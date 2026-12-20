import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import lookupPreview from "./preview";

type PreviewCtx = Parameters<typeof lookupPreview.handler>[0];

describe("registry lookup preview route", () => {
  test("an ORSR refusal names the route's own inputs, purpose and number", async () => {
    const body = v.parse(lookupPreview.config.body, {
      registry: "orsr",
      number: "Dunajská logistika",
      format: null,
    });
    const result = await lookupPreview.handler(
      asTestRaw<PreviewCtx>({
        body,
        request: new Request(
          "https://example.test/v1/templates/lookup-preview",
          { method: "POST" },
        ),
        route: "/v1/templates/lookup-preview" satisfies ApiRoutePath,
        memberRole: sessionMemberRole("owner"),
        user: { id: toSafeId<"user">("user_test123") },
        session: {
          activeOrganizationId: toSafeId<"organization">("org_test123"),
        },
      }),
    );
    expect(result).toMatchObject({
      code: 400,
      response: { issues: [{ path: "purpose" }, { path: "number" }] },
    });
  });
});
