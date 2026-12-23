import { panic } from "better-result";

import getSkillBlindTest from "@/api/handlers/skill-blind-tests/get";
import listSkillBlindTests from "@/api/handlers/skill-blind-tests/list";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

const measure = async <T>(rows: (value: T) => number, read: () => Promise<T>) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await read();
    if (response instanceof HttpStatusResponse) {
      panic("Blind test scaling requires a successful response");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response)),
      rows: rows(response),
    };
  });

/** One bounded page of the author's tests of a skill, without their texts. */
export const skillBlindTestListScalingScenario = {
  name: "blind tests of a skill",
  definition: listSkillBlindTests,
  measure: async (context: Parameters<typeof listSkillBlindTests.handler>[0]) =>
    await measure(
      (response) => ("tests" in response ? response.tests.length : 0),
      async () => await listSkillBlindTests.handler(context),
    ),
};

/** One test by id: a fixed set of point reads, whatever the texts hold. */
export const skillBlindTestDetailScalingScenario = {
  name: "one blind test",
  definition: getSkillBlindTest,
  measure: async (context: Parameters<typeof getSkillBlindTest.handler>[0]) =>
    await measure(
      () => 1,
      async () => await getSkillBlindTest.handler(context),
    ),
};
