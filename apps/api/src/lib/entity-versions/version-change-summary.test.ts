import { describe, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { VersionSummaryCompletionDeps } from "@/api/lib/ai-change-summary";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { SafeId } from "@/api/lib/branded-types";
import { summarizeVersionChange } from "@/api/lib/entity-versions/version-change-summary";
import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ORG = asTestRaw<SafeId<"organization">>("org-1");
const USER = asTestRaw<SafeId<"user">>("user-1");
const sink = failureSink({ event: "version-summary.test", expected: [] });

const unused = async (): Promise<never> =>
  await Promise.reject(new Error("the cloud path reads no runner"));

/** Completion deps that keep the summary in the cloud, where `fail` throws. */
const cloudCompletion = (
  fail: () => Error,
): ReturnType<VersionSummaryCompletionDeps> =>
  asTestRaw<ReturnType<VersionSummaryCompletionDeps>>({
    control: {
      readMemberRunners: unused,
      countOpenCompletionRuns: unused,
      startCompletionRun: unused,
      readRun: unused,
      readEvents: unused,
      cancelRun: unused,
    },
    runBell: { listen: unused },
    readAccess: async () => await Promise.resolve("organization_off"),
    readCloud: () => ({ type: "usable" }),
    readSeat: unused,
    generateObject: async () => await Promise.reject(fail()),
    now: () => 0,
    answerMs: 5000,
    pollMs: 1000,
  });

const summarize = async (fail: () => Error) =>
  await summarizeVersionChange({
    completion: cloudCompletion(fail),
    prevText: "Term: 12 months.",
    currentText: "Term: 24 months.",
    feature: "entities.version_summary",
    orgAIConfig: null,
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
    managedAIResidency: "eu",
    organizationId: ORG,
    admission: asTestRaw({
      type: "organization",
      userId: USER,
      organizationId: ORG,
      actionKind: "versions.summarize",
      modelTier: "standard",
      signal: new AbortController().signal,
    }),
    safeDb: asTestRaw<SafeDb>({}),
    userId: USER,
    workspaceId: null,
  });

describe("version change summary errors", () => {
  test("a model deadline keeps its status and failure grade", async () => {
    const result = await summarize(
      () => new ModelDeadlineExceededError({ deadlineMs: 30_000 }),
    );

    const error = result.isErr() ? result.error : undefined;
    expect(error).toMatchObject({
      status: 502,
      code: "ai_deadline_exceeded",
    });
    expect(gradeFailure(readEvidence(error), sink)).toMatchObject({
      reason: "model_deadline_exceeded",
      grade: "transient",
    });
  });

  test("an unrecognised failure keeps the generic 500", async () => {
    const result = await summarize(() => new Error("boom"));

    expect(result.isErr() ? result.error : undefined).toMatchObject({
      status: 500,
      message: "Failed to summarize version changes",
    });
  });
});
