import { describe, expect, test } from "bun:test";

import { SKILL_PROPOSAL_REVIEW_REFUSAL_CODE } from "@stll/api-contract";

import {
  isOpenProposalStatus,
  isReviewableProposalStatus,
  PROPOSAL_STATUS_LABEL_KEY,
  proposalBarActions,
  proposalReviewRefusalNotice,
  skillEditAccess,
} from "./skill-history.logic";
import type { SkillProposalStatus } from "./skill-history.logic";

const OWNER_ID = "user-owner";
const OTHER_ID = "user-other";

describe("skill edit access", () => {
  test("a member viewing a team skill may change nothing", () => {
    expect(
      skillEditAccess({
        scope: "team",
        ownerUserId: null,
        origin: "authored",
        memberRole: "member",
        userId: OTHER_ID,
      }),
    ).toBe("none");
  });

  test("an admin may edit an authored team skill", () => {
    expect(
      skillEditAccess({
        scope: "team",
        ownerUserId: null,
        origin: "authored",
        memberRole: "admin",
        userId: OTHER_ID,
      }),
    ).toBe("content");
  });

  test("a team skill stays read-only while the member role is loading", () => {
    expect(
      skillEditAccess({
        scope: "team",
        ownerUserId: null,
        origin: "authored",
        memberRole: undefined,
        userId: OTHER_ID,
      }),
    ).toBe("none");
  });

  test("the author of a private skill may edit it whatever their role", () => {
    expect(
      skillEditAccess({
        scope: "private",
        ownerUserId: OWNER_ID,
        origin: "upload",
        memberRole: "member",
        userId: OWNER_ID,
      }),
    ).toBe("content");
  });

  test("an owner may not edit someone else's private skill", () => {
    expect(
      skillEditAccess({
        scope: "private",
        ownerUserId: OWNER_ID,
        origin: "authored",
        memberRole: "owner",
        userId: OTHER_ID,
      }),
    ).toBe("none");
  });

  test("a manager of a bundled skill may only enable or disable it", () => {
    expect(
      skillEditAccess({
        scope: "team",
        ownerUserId: null,
        origin: "bundled",
        memberRole: "owner",
        userId: OTHER_ID,
      }),
    ).toBe("enablement");
  });
});

describe("proposal review decisions", () => {
  test("only a submitted proposal can be decided", () => {
    expect(isReviewableProposalStatus("proposed")).toBe(true);
    expect(isReviewableProposalStatus("accepted")).toBe(false);
    expect(isReviewableProposalStatus("rejected")).toBe(false);
  });

  test("accept is offered only to another manager on a current base", () => {
    const statuses = Object.keys(PROPOSAL_STATUS_LABEL_KEY).filter(
      (status): status is SkillProposalStatus =>
        Object.hasOwn(PROPOSAL_STATUS_LABEL_KEY, status),
    );
    expect(statuses).toContain("proposed");
    const flags = [true, false] as const;
    for (const status of statuses) {
      for (const isAuthor of flags) {
        for (const canManage of flags) {
          for (const isStale of flags) {
            const actions = proposalBarActions({
              status,
              isAuthor,
              canManage,
              isStale,
            });
            expect(actions.accept).toBe(
              status === "proposed" && canManage && !isAuthor && !isStale,
            );
            // A stale proposal always has a way forward for its author or a
            // manager, and a current one never offers the update.
            expect(actions.updateToCurrent).toBe(
              isStale &&
                isOpenProposalStatus(status) &&
                (isAuthor || canManage),
            );
            expect(actions.accept && actions.updateToCurrent).toBe(false);
          }
        }
      }
    }
  });

  test("a draft is open but cannot be decided yet", () => {
    expect(isOpenProposalStatus("draft")).toBe(true);
    expect(isReviewableProposalStatus("draft")).toBe(false);
  });

  test("a review that lost a race names what changed", () => {
    expect(
      proposalReviewRefusalNotice(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
      ),
    ).toEqual({
      title: "skillHistory.reviewAlreadyDecided",
      description: "skillHistory.reviewAlreadyDecidedDescription",
    });
    expect(
      proposalReviewRefusalNotice(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
      ),
    ).toEqual({
      title: "skillHistory.reviewBaseChanged",
      description: "skillHistory.reviewBaseChangedDescription",
    });
    expect(
      proposalReviewRefusalNotice(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted,
      ),
    ).toEqual({
      title: "skillHistory.reviewNotSubmitted",
      description: "skillHistory.reviewNotSubmittedDescription",
    });
  });

  test("any other review failure has no race notice", () => {
    for (const code of [undefined, "forbidden", "not_found", "toString"]) {
      expect(proposalReviewRefusalNotice(code)).toBeNull();
    }
  });
});
