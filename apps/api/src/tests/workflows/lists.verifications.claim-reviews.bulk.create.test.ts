import * as v from "valibot";

import acceptClaims from "@/api/handlers/lists/verifications/claim-reviews/bulk/create";
import { verifiedClaims } from "@/api/tests/helpers/claim-review-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  acceptClaims,
  "accepting routine claims together marks each as reviewed in bulk by the lawyer, and one claim that needs a decision of its own holds all of them back",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people } = actors;
    const check = await verifiedClaims(actors);
    const { list, runId, supported, uncovered, contradicted } = check;
    const input = (by: keyof typeof people, claims = [supported, uncovered]) =>
      list.send(acceptClaims, {
        by,
        method: "POST",
        path: "/claim-reviews/bulk",
        body: v.parse(acceptClaims.config.body, {
          runId,
          claimIds: claims.map(({ id }) => id),
        }),
      });
    await expectRefusals(acceptClaims, check.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      {
        input: input("stranger"),
        refusal: {
          code: 404,
          response: { message: "Verification or one of its claims not found" },
        },
      },
    ]);
    const review = {
      status: "reviewed",
      statusOrigin: "bulk",
      decidedBy: people.lawyer.userId,
      linkedFactIds: [],
      eventCount: 1,
    };
    await verify({
      read: check.read,
      before: check.before,
      refused: input("lawyer", [supported, contradicted]),
      refusal: {
        code: 409,
        response: {
          message: `These claims need an individual decision: ${contradicted.id}`,
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      storedSuccess: async () => ({
        reviews: [
          { claimId: supported.id, review: await check.reviewOf(supported.id) },
          { claimId: uncovered.id, review: await check.reviewOf(uncovered.id) },
        ],
      }),
      after: {
        claims: new Set([
          { ...supported, review },
          { ...uncovered, review },
          contradicted,
          check.setAside,
        ]),
        events: new Set([check.reviewed]),
      },
    });
  },
);
