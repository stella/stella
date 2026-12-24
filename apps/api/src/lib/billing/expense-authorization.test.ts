import { describe, expect, test } from "bun:test";

import { BILLING_STATUS } from "@/api/db/schema";
import {
  canApproveExpenses,
  canManageExpense,
  expenseUpdateRefusal,
} from "@/api/lib/billing/expense-authorization";
import {
  canApproveTimeEntries,
  canManageTimeEntry,
} from "@/api/lib/billing/time-entry-authorization";
import { toSafeId } from "@/api/lib/branded-types";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";

const ACTOR = toSafeId<"user">("00000000-0000-4000-8000-000000000001");
const OTHER = "00000000-0000-4000-8000-000000000002";
const { DRAFT, APPROVED } = BILLING_STATUS;

const UPDATES = [DRAFT, APPROVED].flatMap((from) =>
  [DRAFT, APPROVED].flatMap((to) =>
    [true, false].map((editsFields) => ({ from, to, editsFields })),
  ),
);

const allowedUpdates = (
  memberRole: ReturnType<typeof sessionMemberRole>,
  matterLeadUserId: string | null,
) =>
  UPDATES.filter(
    (update) =>
      expenseUpdateRefusal({
        ...update,
        memberRole,
        currentUserId: ACTOR,
        matterLeadUserId,
      }) === null,
  );

describe("expense authorization", () => {
  test("the roles that approve time approve expenses", () => {
    for (const role of [
      "owner",
      "admin",
      "member",
      "intern",
      "external",
    ] as const) {
      const memberRole = sessionMemberRole(role);
      expect(canApproveExpenses(memberRole)).toBe(
        canApproveTimeEntries(memberRole),
      );
    }
  });

  test("the people who delete a time entry delete a draft expense", () => {
    for (const role of ["owner", "admin", "member", "intern"] as const) {
      for (const recordedBy of [ACTOR, OTHER, null]) {
        const actor = {
          memberRole: sessionMemberRole(role),
          currentUserId: ACTOR,
        };
        expect(canManageExpense({ ...actor, expenseUserId: recordedBy })).toBe(
          canManageTimeEntry({ ...actor, entryUserId: recordedBy }),
        );
      }
    }
  });

  test("an approver makes every update", () => {
    expect(allowedUpdates(sessionMemberRole("admin"), null)).toEqual(UPDATES);
  });

  test("anyone else only edits a draft that stays a draft", () => {
    for (const role of ["member", "intern"] as const) {
      expect(allowedUpdates(sessionMemberRole(role), OTHER)).toEqual(
        UPDATES.filter(({ from, to }) => from === DRAFT && to === DRAFT),
      );
    }
  });

  test("the matter lead reviews, but does not change the details of an approved expense", () => {
    expect(allowedUpdates(sessionMemberRole("member"), ACTOR)).toEqual(
      UPDATES.filter(
        ({ from, editsFields }) => !(from === APPROVED && editsFields),
      ),
    );
  });

  test("a credential without the approve grant does not approve for its owner", () => {
    const credentialRole = (actions: ("update" | "approve")[]) =>
      authorizedMemberRole({
        role: "owner",
        credential: { type: "attenuated", permissions: { expense: actions } },
      });
    expect(canApproveExpenses(credentialRole(["update"]))).toBe(false);
    expect(canApproveExpenses(credentialRole(["update", "approve"]))).toBe(
      true,
    );
  });
});
