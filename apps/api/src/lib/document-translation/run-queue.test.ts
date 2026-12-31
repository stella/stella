import { DelayedError } from "bullmq";
import { expect, mock, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import {
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  DocumentParserLimitError,
} from "@/api/lib/file-scan/docx-parser-errors";
import { WorkRefusal } from "@/api/lib/load/work-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  enqueueDocumentTranslationRunJob,
  handleTransientParserFailure,
} from "./run-queue";

const args = {
  organizationId: toSafeId<"organization">("org_test"),
  runId: toSafeId<"documentTranslationRun">(
    "00000000-0000-0000-0000-000000000001",
  ),
  userId: toSafeId<"user">("user_test"),
  workspaceId: toSafeId<"workspace">("00000000-0000-0000-0000-000000000002"),
};

type TranslationQueue = Parameters<
  typeof enqueueDocumentTranslationRunJob
>[0]["queue"];

test("replaces a completed queue job for a queued translation run", async () => {
  const add = mock(async () => undefined);
  const remove = mock(async () => undefined);
  const queue = asTestRaw<TranslationQueue>({
    add,
    getJob: mock(async () => ({
      getState: mock(async () => "completed"),
      remove,
    })),
  });

  await enqueueDocumentTranslationRunJob({ args, queue });

  expect(remove).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledTimes(1);
});

test("retries a failed queue job instead of duplicating it", async () => {
  const add = mock(async () => undefined);
  const retry = mock(async () => undefined);
  const queue = asTestRaw<TranslationQueue>({
    add,
    getJob: mock(async () => ({
      getState: mock(async () => "failed"),
      retry,
    })),
  });

  await enqueueDocumentTranslationRunJob({ args, queue });

  expect(retry).toHaveBeenCalledTimes(1);
  expect(add).not.toHaveBeenCalled();
});

test("reconciler leaves a delayed translation job untouched under its single base jobId", async () => {
  const add = mock(async () => undefined);
  const remove = mock(async () => undefined);
  const retry = mock(async () => undefined);
  const queue = asTestRaw<TranslationQueue>({
    add,
    getJob: mock(async () => ({
      getState: mock(async () => "delayed"),
      remove,
      retry,
    })),
  });

  await enqueueDocumentTranslationRunJob({ args, queue });

  expect(add).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
});

test("transient parser busy delays the same job (15s, 60s, 300s) preserving count and fails once with internal after 3 tries; timeout delays 3x15s and fails once with unsupported_format", async () => {
  const updates: Record<string, unknown>[] = [];
  type TransientActor = Parameters<
    typeof handleTransientParserFailure
  >[0]["actor"];
  const actor = asTestRaw<TransientActor>({
    runId: args.runId,
    writeDb: async (fn: (tx: unknown) => Promise<unknown>) =>
      await fn({
        update: () => ({
          set: (values: Record<string, unknown>) => {
            updates.push(values);
            return { where: async () => [] };
          },
        }),
      }),
  });

  const busy = new WorkRefusal({
    message: "Work capacity is unavailable",
    reason: "busy",
    retryAfterMs: 1000,
  });
  const recordedDelays: { nextAttempt: number; delayMs: number }[] = [];
  const delayJob = async (params: {
    readonly nextAttempt: number;
    readonly delayMs: number;
  }): Promise<never> => {
    recordedDelays.push(params);
    throw new DelayedError();
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let thrown: unknown;
    try {
      await handleTransientParserFailure({
        actor,
        error: busy,
        parserRetries: attempt,
        delayJob,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DelayedError);
  }
  expect(recordedDelays).toEqual([
    { nextAttempt: 1, delayMs: 15_000 },
    { nextAttempt: 2, delayMs: 60_000 },
    { nextAttempt: 3, delayMs: 300_000 },
  ]);
  expect(updates.slice(0, 3)).toEqual([
    { status: "queued" },
    { status: "queued" },
    { status: "queued" },
  ]);

  // Attempt 3 (4th execution): bound reached -> fails once with "internal", no delay.
  await handleTransientParserFailure({
    actor,
    error: busy,
    parserRetries: 3,
    delayJob,
  });
  expect(recordedDelays.length).toBe(3);
  expect(updates.at(3)).toMatchObject({
    status: "failed",
    errorCode: "internal",
  });

  // Timeout uses 3 x 15s delays and ends with "unsupported_format".
  const timeout = new DocumentParserLimitError({
    message: DOCUMENT_PARSER_LIMIT_MESSAGE,
    reason: "timeout",
    op: "readBilingualDocx",
  });
  recordedDelays.length = 0;
  updates.length = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let thrown: unknown;
    try {
      await handleTransientParserFailure({
        actor,
        error: timeout,
        parserRetries: attempt,
        delayJob,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DelayedError);
  }
  expect(recordedDelays).toEqual([
    { nextAttempt: 1, delayMs: 15_000 },
    { nextAttempt: 2, delayMs: 15_000 },
    { nextAttempt: 3, delayMs: 15_000 },
  ]);
  await handleTransientParserFailure({
    actor,
    error: timeout,
    parserRetries: 3,
    delayJob,
  });
  expect(updates.at(3)).toMatchObject({
    status: "failed",
    errorCode: "unsupported_format",
  });
});
