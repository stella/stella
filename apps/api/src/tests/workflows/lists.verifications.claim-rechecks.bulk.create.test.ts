import * as v from "valibot";

import recheckClaims from "@/api/handlers/lists/verifications/claim-rechecks/bulk/create";
import {
  verifiedClaims,
  withGrader,
} from "@/api/tests/helpers/claim-review-workflow";
import {
  expectNoChange,
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  recheckClaims,
  "checking several claims again grades the one that can be graded and says why the set-aside one was not, and sending the request again asks no model",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people } = actors;
    const check = await verifiedClaims(actors);
    const { list, runId, uncovered, setAside } = check;
    const refusal = {
      code: "claim_set_aside",
      message:
        "This claim is set aside as not verifiable; reopen it with lists.verifications.claim-reviews.create before re-checking it.",
    };
    const answer = (replayed: boolean) => ({
      results: [
        { claimId: uncovered.id, status: "rechecked", replayed },
        {
          claimId: setAside.id,
          status: "refused",
          error: { status: 409, ...refusal, retryable: false },
        },
      ],
    });
    await withGrader(actors, async ({ fields, asked }) => {
      const input = (by: keyof typeof people, claims = [uncovered, setAside]) =>
        list.send(recheckClaims, {
          ...fields,
          by,
          method: "POST",
          path: "/claim-rechecks/bulk",
          body: v.parse(recheckClaims.config.body, {
            runId,
            claims: claims.map(({ id }) => ({
              claimId: id,
              requestKey: "after-the-payment",
            })),
          }),
        });
      const read = async () => ({ ...(await check.read()), asked: asked() });
      await expectRefusals(recheckClaims, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        {
          input: input("stranger"),
          refusal: {
            code: 404,
            response: { code: "claim_not_found", message: "Claim not found" },
          },
        },
      ]);
      await verify({
        read,
        before: { ...check.before, asked: 0 },
        // When no claim can be graded, the request itself is refused.
        refused: input("lawyer", [setAside]),
        refusal: { code: 409, response: refusal },
        retry: input("lawyer"),
        success: answer(false),
        after: {
          claims: new Set([
            check.supported,
            check.rechecked(uncovered),
            check.contradicted,
            setAside,
          ]),
          events: new Set([check.reviewed]),
          asked: 1,
        },
      });
      await expectNoChange(recheckClaims, read, {
        input: input("lawyer"),
        value: answer(true),
      });
    });
  },
);
