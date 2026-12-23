import "bun:test";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { getEuCompletionFixtureRunner } from "@/api/scripts/eu-completion-tick";

type EuCompletionFixtureOptions = Parameters<
  ReturnType<typeof getEuCompletionFixtureRunner>
>[1];

export const runEuCompletionTickFixture = async (
  signal: AbortSignal,
  fixture: EuCompletionFixtureOptions = {},
) =>
  await getEuCompletionFixtureRunner(getPublisherRequestGate())(
    signal,
    fixture,
  );
