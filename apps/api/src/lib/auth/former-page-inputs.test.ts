import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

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

  test("leaves only the organization the person confirmed", () => {
    const { organizationId } = SESSION;
    const refused = checkFormerLeaveBody({
      body: { expectedOrganizationId: "org_2" },
      organizationId,
    });
    expect(Result.isError(refused) && refused.error).toMatchObject({
      status: 409,
      code: "organization_leave_organization_changed",
    });
    for (const body of [
      { expectedOrganizationId: organizationId },
      undefined,
    ]) {
      expect(Result.isOk(checkFormerLeaveBody({ body, organizationId }))).toBe(
        true,
      );
    }
  });
});
