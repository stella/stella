import { panic } from "better-result";

import listEmailSkills from "@/api/handlers/ai/email-skills";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

export const emailSkillsScalingScenario = {
  name: "skills offered on an email",
  definition: listEmailSkills,
  measure: async (context: Parameters<typeof listEmailSkills.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listEmailSkills.handler(context);
      if (!("skills" in response)) {
        return panic("Email skills scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.skills.length,
      };
    }),
};
