import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";

import {
  checkFormerHistoryScope,
  checkFormerLeaveBody,
  formerHistoryScopeQuery,
} from "@/api/lib/auth/former-page-inputs";

const SESSION = { userId: "user_1", organizationId: "org_1" };

const historyAnswer = (sent: Record<string, string>) => {
  const answer = checkFormerHistoryScope({
    query: v.parse(formerHistoryScopeQuery, sent),
    ...SESSION,
  });
  return Result.isOk(answer) ? "runs" : answer.error.status;
};

describe("a caller from before pages named their member by header", () => {
  test.each([
    { expectedOrganizationId: "org_2", expectedUserId: "user_1" },
    { expectedOrganizationId: "org_1", expectedUserId: "user_2" },
    { expectedOrganizationId: "org_2" },
    { expectedUserId: "user_2" },
  ])("%j is refused as before", (sent) => {
    expect(historyAnswer(sent)).toBe(409);
  });

  test.each([
    {},
    { expectedOrganizationId: "org_1", expectedUserId: "user_1" },
  ])("%j runs", (sent) => {
    expect(historyAnswer(sent)).toBe("runs");
  });

  const { organizationId } = SESSION;
  const leaveAnswer = (
    confirmed: string | undefined,
    headers: Record<string, string>,
  ) => {
    const answer = checkFormerLeaveBody({
      body:
        confirmed === undefined
          ? undefined
          : { expectedOrganizationId: confirmed },
      headers: new Headers(headers),
      organizationId,
    });
    return Result.isOk(answer) ? "runs" : answer.error.code;
  };

  test("leaves only the organization the person confirmed", () => {
    expect(leaveAnswer("org_2", {})).toBe(
      "organization_leave_organization_changed",
    );
    expect(leaveAnswer(organizationId, {})).toBe("runs");
  });

  test("leaving names the organization by header or by body", () => {
    expect(leaveAnswer(undefined, {})).toBe("validation");
    expect(leaveAnswer(undefined, { [PAGE_USER_HEADER]: "user_1" })).toBe(
      "validation",
    );
    expect(
      leaveAnswer(undefined, { [PAGE_ORGANIZATION_HEADER]: organizationId }),
    ).toBe("runs");
    expect(
      leaveAnswer(undefined, { [PAGE_ORGANIZATION_HEADER]: "org_2" }),
    ).toBe("validation");
  });
});
