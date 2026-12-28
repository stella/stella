import { expect, test } from "bun:test";

import { SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE } from "@stll/api-contract";

import { toSafeId } from "@/api/lib/branded-types";

import { proposalTakeOver, requireTakeOver } from "./proposal-take-over";

test("a law change stays out of the draft, whatever its text", () => {
  for (const body of ["Published.", "Proposed."]) {
    const input = {
      baseBody: "Published.",
      draftBody: null,
      proposal: {
        body,
        lawSignalId: toSafeId<"signal">(Bun.randomUUIDv7()),
        status: "proposed",
      },
      publishedBody: "Published.",
    } as const;
    expect(proposalTakeOver(input)).toBe("law_change");
    const refused = requireTakeOver(input);
    expect(refused.isErr() && refused.error.code).toBe(
      SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE.lawChange,
    );
  }
});
