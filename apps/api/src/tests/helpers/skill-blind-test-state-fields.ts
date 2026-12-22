import { panic } from "better-result";

import type { SkillBlindTestStatus } from "@stll/api-contract/skill-blind-test";
import { createTestClock } from "@stll/test-kit";

const clock = createTestClock();
const SEALED = Buffer.from("sealed");

const NO_ANSWER = {
  pointsConfirmedAt: null,
  skillAnswerCiphertext: null,
  skillAnswerIv: null,
  plainAnswerCiphertext: null,
  plainAnswerIv: null,
  comparisonCiphertext: null,
  comparisonIv: null,
} as const;

/** Every state field of a blind test, as the store first writes that status. */
export const skillBlindTestStateFields = (status: SkillBlindTestStatus) => {
  const at = new Date(clock.now());
  const noPoints = { pointsCiphertext: null, pointsIv: null, ...NO_ANSWER };
  const points = { pointsCiphertext: SEALED, pointsIv: SEALED };
  switch (status) {
    case "queued":
      return {
        startedAt: null,
        finishedAt: null,
        errorCode: null,
        ...noPoints,
      };
    case "running":
      return { startedAt: at, finishedAt: null, errorCode: null, ...noPoints };
    case "awaiting_points":
      return {
        startedAt: at,
        finishedAt: null,
        errorCode: null,
        ...NO_ANSWER,
        ...points,
      };
    case "completed":
      return {
        startedAt: at,
        finishedAt: at,
        errorCode: null,
        ...points,
        pointsConfirmedAt: at,
        skillAnswerCiphertext: SEALED,
        skillAnswerIv: SEALED,
        plainAnswerCiphertext: SEALED,
        plainAnswerIv: SEALED,
        comparisonCiphertext: SEALED,
        comparisonIv: SEALED,
      };
    case "failed":
      return {
        startedAt: at,
        finishedAt: at,
        errorCode: "internal" as const,
        ...noPoints,
      };
    case "stopped":
      return { startedAt: at, finishedAt: at, errorCode: null, ...noPoints };
    default:
      status satisfies never;
      return panic("Unhandled skill blind test status");
  }
};
