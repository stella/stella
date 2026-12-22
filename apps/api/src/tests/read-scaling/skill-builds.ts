import { panic } from "better-result";

import getSkillCitationCheck from "@/api/handlers/skill-builds/citation-check";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

/** Both reads are one point lookup, whatever the library or the build holds. */
const measurePointRead = async <T>(read: () => Promise<T>) =>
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
    await measurePointRead(
      async () => await getSkillBuildByThread.handler(context),
    ),
};

export const skillCitationCheckScalingScenario = {
  name: "skill citation check state",
  definition: getSkillCitationCheck,
  measure: async (
    context: Parameters<typeof getSkillCitationCheck.handler>[0],
  ) =>
    await measurePointRead(
      async () => await getSkillCitationCheck.handler(context),
    ),
};
