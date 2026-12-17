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

describe("skill edit access", () => {
  test.each([
    { tier: "view", authored: "none", bundled: "none" },
    { tier: "edit", authored: "content", bundled: "enablement" },
    { tier: "admin", authored: "content", bundled: "enablement" },
  ] as const)("effective access for %o", ({ tier, authored, bundled }) => {
    expect(skillEditAccess({ origin: "authored", tier })).toBe(authored);
    expect(skillEditAccess({ origin: "bundled", tier })).toBe(bundled);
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
              reviewPolicy: "direct",
              baseSkillUpdatedAt: null,
              lawSignalId: null,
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

  test("a changed package must be submitted again", () => {
    expect(
      proposalReviewRefusalNotice(
        SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
        null,
        "2026-01-01T00:00:00.000Z",
      ),
    ).toEqual({
      title: "common.outOfDate",
      description: "skillHistory.reviewResubmit",
    });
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
