import { expect, test } from "bun:test";

import { StoredRawReadError } from "@stll/case-law-ingestion-core/ingestion-types";

import { PayloadBudgetError } from "@/api/lib/compression";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { StoredRawBudgetError } from "@/api/lib/legal-search/stored-raw";
import { S3ObjectBudgetError } from "@/api/lib/s3";

import {
  classifyReplayFailure,
  replayFailure,
  replayFailurePgLogFields,
  ReplayStageError,
  ReplayWriteError,
} from "./replay-failure";

test("stored payload budgets and timeout causes produce stable content-free classes", () => {
  const budget = new S3ObjectBudgetError({
    message: "fixture object data must not be persisted",
    key: "fixture/raw",
    declaredBytes: 101,
    maxBytes: 100,
  });
  const timeout = new TimeoutError({
    message: "fixture object read timed out",
    label: "fixture/raw",
    timeoutMs: 10, // timeout under test
  });
  for (const cause of [
    timeout,
    new TypeError("outer fixture content", { cause: timeout }),
  ]) {
    expect(classifyReplayFailure(cause)).toEqual({
      code: "stored-raw-timeout",
      messageClass: "timeout",
      scope: "systemic",
    });
  }
  expect(classifyReplayFailure(budget)).toEqual({
    code: "stored-raw-too-large",
    messageClass: "payload-budget",
    scope: "row",
  });
  const adapter = new ReplayStageError({
    message: "fixture adapter detail",
    cause: new TypeError("fixture content"),
    failure: replayFailure("adapter-exception"),
  });
  expect(classifyReplayFailure(adapter)).toEqual({
    code: "adapter-exception",
    messageClass: "adapter",
    scope: "row",
  });
  expect(classifyReplayFailure(new TypeError("fixture secret"))).toEqual({
    code: "unexpected",
    messageClass: "unexpected",
    scope: "systemic",
  });
});

test("database outages inside an adapter stage never consume poison-row attempts", () => {
  const failure = classifyReplayFailure(
    new ReplayStageError({
      message: "fixture metadata read failed",
      failure: replayFailure("adapter-exception"),
      cause: { code: "08006" },
    }),
  );
  expect(failure.scope).toBe("systemic");
});

test("a packed raw decoding budget settles as an oversized row", () => {
  const budget = new StoredRawBudgetError({
    message: "Stored raw exceeds the byte limit",
    cause: new PayloadBudgetError({
      message: "Decoded bytes exceed the limit",
    }),
  });
  const read = new StoredRawReadError({
    message: "Stored raw read failed",
    key: "raw/ruling",
    cause: budget,
    permanent: true,
  });
  for (const cause of [
    budget,
    read,
    new ReplayWriteError({ message: "Write did not settle", cause: read }),
  ]) {
    expect(classifyReplayFailure(cause)).toEqual(
      replayFailure("stored-raw-too-large"),
    );
  }
});

test("a storage read inside an adapter that got no answer is an outage, not the row's failure", () => {
  const inAdapter = (cause: unknown) =>
    classifyReplayFailure(
      new ReplayStageError({
        message: "fixture adapter detail",
        failure: replayFailure("adapter-exception"),
        cause,
      }),
    );
  const unanswered = new StoredRawReadError({
    message: "fixture document object read failed",
    key: "fixture/document",
    cause: new Error("fixture 503"),
    permanent: false,
  });
  expect(inAdapter(unanswered)).toEqual(replayFailure("stored-raw-read"));
  expect(
    inAdapter(
      new StoredRawReadError({
        message: "fixture document object read timed out",
        key: "fixture/document",
        cause: new TimeoutError({
          message: "fixture object read timed out",
          label: "fixture/document",
          timeoutMs: 10, // timeout under test
        }),
        permanent: false,
      }),
    ),
  ).toEqual(replayFailure("stored-raw-timeout"));
  // The adapter's reader marks every throw it wraps as not permanent; an
  // object past the payload ceiling under it is still the row's.
  expect(
    inAdapter(
      new StoredRawReadError({
        message: "fixture document object read failed",
        key: "fixture/document",
        cause: new S3ObjectBudgetError({
          message: "fixture object past the ceiling",
          key: "fixture/document",
          declaredBytes: 101,
          maxBytes: 100,
        }),
        permanent: false,
      }),
    ),
  ).toEqual(replayFailure("adapter-exception"));
  // An object the store holds but can never serve as a payload is the row's.
  expect(
    inAdapter(
      new StoredRawReadError({
        message: "fixture document object past the ceiling",
        key: "fixture/document",
        cause: new Error("fixture ceiling"),
        permanent: true,
      }),
    ),
  ).toEqual(replayFailure("adapter-exception"));
});

test("a write failure keeps its cause's class through the write wrapper", () => {
  const budget = new S3ObjectBudgetError({
    message: "fixture object past the ceiling",
    key: "fixture/raw",
    declaredBytes: 101,
    maxBytes: 100,
  });
  expect(
    classifyReplayFailure(
      new ReplayWriteError({ message: "fixture write", cause: budget }),
    ),
  ).toEqual(replayFailure("stored-raw-too-large"));
  expect(
    classifyReplayFailure(
      new ReplayWriteError({
        message: "fixture write",
        cause: new TypeError("fixture"),
      }),
    ),
  ).toEqual(replayFailure("unexpected"));
});

test("database log fields extract SQLSTATE and cancellation kind from Bun, plain, and wrapped errors without changing stored failure codes", () => {
  const bunLockTimeout = Object.assign(
    new Error("canceling statement due to lock timeout"),
    { code: "ERR_POSTGRES_SERVER_ERROR", errno: "55P03" },
  );
  const plainDeadlock = { code: "40P01" };
  const wrappedSerialization = new Error("outer wrapper secret", {
    cause: Object.assign(new Error("could not serialize access"), {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "40001",
    }),
  });
  const statementTimeout = Object.assign(
    new Error("canceling statement due to statement timeout"),
    { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57014" },
  );
  const userCancel = Object.assign(
    new Error("canceling statement due to user request"),
    { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57014" },
  );

  for (const [cause, expected] of [
    [bunLockTimeout, { pgCode: "55P03" }],
    [plainDeadlock, { pgCode: "40P01" }],
    [wrappedSerialization, { pgCode: "40001" }],
    [
      statementTimeout,
      { pgCode: "57014", pgCancellation: "statement_timeout" },
    ],
    [userCancel, { pgCode: "57014", pgCancellation: "user_request" }],
  ] as const) {
    expect(classifyReplayFailure(cause)).toEqual(replayFailure("unexpected"));
    expect(replayFailurePgLogFields(cause)).toEqual(expected);
  }
  expect(
    replayFailurePgLogFields(new TypeError("secret fixture text")),
  ).toEqual({ pgCode: null });
});
