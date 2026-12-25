import * as v from "valibot";

import { legalListFactDetails } from "@/api/db/schema";
import reviewClaim from "@/api/handlers/lists/verifications/claim-reviews/create";
import { verifiedClaims } from "@/api/tests/helpers/claim-review-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  reviewClaim,
  "a claim pointed at a fact shows the link and keeps its verdict, the other claims stay unreviewed, and a fact held out of checks cannot be linked",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, ids, testDb } = actors;
    const check = await verifiedClaims(actors);
    const { list, runId, uncovered } = check;
    await testDb.insert(legalListFactDetails).values({
      itemEntityId: list.item.id,
      workspaceId: ids.wsA1,
      listId: list.listId,
      scoring: "held",
    });
    const input = (by: keyof typeof people, factEntityId = list.beside.id) =>
      list.send(reviewClaim, {
        by,
        method: "POST",
        path: "/claim-reviews",
        body: v.parse(reviewClaim.config.body, {
          runId,
          claimId: uncovered.id,
          event: { kind: "fact-link", factEntityId, change: "link" },
        }),
      });
    await expectRefusals(reviewClaim, check.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    const linked = {
      status: null,
      statusOrigin: null,
      decidedBy: null,
      linkedFactIds: [list.beside.id],
      eventCount: 1,
    };
    await verify({
      read: check.read,
      before: check.before,
      refused: input("lawyer", list.item.id),
      refusal: {
        code: 409,
        response: {
          message:
            "A held fact is left out of every check; include it before linking it.",
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      success: {
        claimId: uncovered.id,
        review: {
          ...linked,
          override: null,
          note: "",
          noteSavedAt: null,
          decidedAt: null,
          reopened: false,
          recordConflictResolution: null,
          linksChanged: true,
        },
      },
      after: {
        claims: new Set([
          check.supported,
          { ...uncovered, review: linked },
          check.contradicted,
          check.setAside,
        ]),
        events: new Set([check.reviewed]),
      },
    });
  },
);
