import { panic } from "better-result";

import getSkillCitationCheck from "@/api/handlers/skill-builds/citation-check";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import decideCitation, {
  readCitationReview,
} from "@/api/handlers/skill-builds/review";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

/** Measure one successful handler call, including all of its database work. */
const measureOperation = async <T>(read: () => Promise<T>) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await read();
    if (response instanceof HttpStatusResponse) {
      panic("Skill build scaling requires a successful response");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response)),
      rows: 1,
    };
  });

export const skillBuildReadScalingScenario = {
  name: "skill build beside its chat",
  definition: getSkillBuildByThread,
  measure: async (
    context: Parameters<typeof getSkillBuildByThread.handler>[0],
  ) =>
    await measureOperation(
      async () => await getSkillBuildByThread.handler(context),
    ),
};

export const skillCitationCheckScalingScenario = {
  name: "skill citation check state",
  definition: getSkillCitationCheck,
  measure: async (
    context: Parameters<typeof getSkillCitationCheck.handler>[0],
  ) =>
    await measureOperation(
      async () => await getSkillCitationCheck.handler(context),
    ),
};

export const skillCitationReviewScalingScenario = {
  name: "read citation decisions",
  definition: readCitationReview,
  measure: async (context: Parameters<typeof readCitationReview.handler>[0]) =>
    await measureOperation(
      async () => await readCitationReview.handler(context),
    ),
};

export const skillCitationDecisionScalingScenario = {
  name: "one citation decision",
  definition: decideCitation,
  measure: async (context: Parameters<typeof decideCitation.handler>[0]) =>
    await measureOperation(async () => await decideCitation.handler(context)),
};
