import * as v from "valibot";

import recheckClaim from "@/api/handlers/lists/verifications/claim-rechecks/create";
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
  recheckClaim,
  "a claim checked again reads the list as it stands now and says who asked, the other claims keep their verdict, and sending the request again asks no model",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people } = actors;
    const check = await verifiedClaims(actors);
    const { list, runId, uncovered, setAside } = check;
    await withGrader(actors, async ({ fields, asked }) => {
      const input = (by: keyof typeof people, claimId = uncovered.id) =>
        list.send(recheckClaim, {
          ...fields,
          by,
          method: "POST",
          path: "/claim-rechecks",
          body: v.parse(recheckClaim.config.body, {
            runId,
            claimId,
            requestKey: "after-the-payment",
          }),
        });
      const read = async () => ({ ...(await check.read()), asked: asked() });
      await expectRefusals(recheckClaim, read, [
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
        refused: input("lawyer", setAside.id),
        refusal: {
          code: 409,
          response: {
            code: "claim_set_aside",
            message:
              "This claim is set aside as not verifiable; reopen it with lists.verifications.claim-reviews.create before re-checking it.",
          },
        },
        retry: input("lawyer"),
        storedSuccess: async () => ({
          replayed: false,
          claim: await check.stored(uncovered.id),
        }),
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
      await expectNoChange(recheckClaim, read, {
        input: input("lawyer"),
        value: { replayed: true, claim: await check.stored(uncovered.id) },
      });
    });
  },
);
