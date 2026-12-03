import { describe, expect, test } from "bun:test";

import { SKILL_PROPOSAL_REVIEW_REFUSAL_CODE } from "@stll/api-contract";

import {
  isOpenProposalStatus,
  isReviewableProposalStatus,
  proposalReviewRefusalNoticeKey,
  skillEditAccess,
} from "./skill-history.logic";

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

  test("a draft is open but cannot be decided yet", () => {
    expect(isOpenProposalStatus("draft")).toBe(true);
    expect(isReviewableProposalStatus("draft")).toBe(false);
  });

  test("a review that lost a race names what changed", () => {
    expect(
      proposalReviewRefusalNoticeKey(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
      ),
    ).toBe("skillHistory.reviewAlreadyDecided");
    expect(
      proposalReviewRefusalNoticeKey(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
      ),
    ).toBe("skillHistory.reviewBaseChanged");
    expect(
      proposalReviewRefusalNoticeKey(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted,
      ),
    ).toBe("skillHistory.reviewNotSubmitted");
  });

  test("any other review failure has no race notice", () => {
    for (const code of [undefined, "forbidden", "not_found", "toString"]) {
      expect(proposalReviewRefusalNoticeKey(code)).toBeNull();
    }
  });
});
