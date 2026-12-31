import { Result } from "better-result";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { StoredRawReadError } from "@stll/case-law-ingestion-core/ingestion-types";
import { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import {
  courtPdfEngineLoader,
  courtPdfOutcome,
} from "@stll/case-law-parsers/court-pdf-text";

import { createSafeId } from "@/api/lib/branded-types";
import { PayloadBudgetError } from "@/api/lib/compression";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { StoredRawBudgetError } from "@/api/lib/legal-search/stored-raw";
import { S3ObjectBudgetError } from "@/api/lib/s3";

import {
  classifyReplayFailure,
  REPLAY_ADAPTER_ERROR_NAMES,
  REPLAY_FAILURE_CODES,
  replayAdapterError,
  replayAdapterFailureOrigin,
  replayFailure,
  replayFailurePgLogFields,
  replayRowFailureLogRecord,
  ReplayStageError,
  ReplayWriteError,
} from "./replay-failure";

const PUBLISHER_TEXT = "Stěžovatel Novák";
const ROW = {
  sourceId: createSafeId<"caseLawSource">(),
  decisionId: createSafeId<"caseLawDecision">(),
};

test.each(["reparse", "validate", "text"] as const)(
  "an adapter exception at the %s stage names its stage and its error",
  (stage) => {
    const error = replayAdapterError({
      stage,
      message: PUBLISHER_TEXT,
      cause: new TypeError(PUBLISHER_TEXT),
    });
    expect(classifyReplayFailure(error)).toEqual(
      replayFailure("adapter-exception"),
    );
    expect(replayAdapterFailureOrigin(error)).toEqual({
      stage,
      errorName: "TypeError",
    });
  },
);

test("the innermost listed error of the chain is the one named", () => {
  const originOf = (cause: unknown) =>
    replayAdapterFailureOrigin(
      replayAdapterError({ stage: "reparse", message: "fixture", cause }),
    );
  const plainText = new PlainTextError({
    message: PUBLISHER_TEXT,
    reason: "unsupported-metadata",
  });
  expect(originOf(new TypeError("outer", { cause: plainText }))).toEqual({
    stage: "reparse",
    errorName: "PlainTextError",
    plainTextReason: "unsupported-metadata",
  });
  // The reason is the named error's, not one of an error around it.
  expect(
    originOf(
      Object.assign(plainText, { cause: new RangeError(PUBLISHER_TEXT) }),
    ),
  ).toEqual({
    stage: "reparse",
    errorName: "RangeError",
  });
  // An unlisted cause leaves the listed error around it named.
  expect(
    originOf(new SyntaxError("outer", { cause: new Error("inner") })),
  ).toEqual({
    stage: "reparse",
    errorName: "SyntaxError",
  });
  // A subclass keeps its parent's tag; its own name says more.
  expect(
    originOf(
      Object.assign(new Error("fixture"), {
        name: "PublisherPageError",
        _tag: "AdapterFetchError",
      }),
    ),
  ).toEqual({ stage: "reparse", errorName: "PublisherPageError" });
  const looping = new TypeError("fixture");
  looping.cause = looping;
  expect(originOf(looping)).toEqual({
    stage: "reparse",
    errorName: "TypeError",
  });
});

test("an error's own words never reach the log line", () => {
  const named = new Error(PUBLISHER_TEXT);
  named.name = PUBLISHER_TEXT;
  const reasoned = Object.assign(new Error("fixture"), {
    _tag: "PlainTextError",
    reason: PUBLISHER_TEXT,
  });
  for (const [cause, expected] of [
    [named, { errorName: "unlisted" }],
    [{ _tag: PUBLISHER_TEXT }, { errorName: "unlisted" }],
    [PUBLISHER_TEXT, { errorName: "unlisted" }],
    [undefined, { errorName: "unlisted" }],
    [reasoned, { errorName: "PlainTextError" }],
  ] as const) {
    const record = replayRowFailureLogRecord({
      ...ROW,
      failure: replayFailure("adapter-exception"),
      origin: replayAdapterFailureOrigin(
        replayAdapterError({
          stage: "reparse",
          message: PUBLISHER_TEXT,
          cause,
        }),
      ),
    });
    expect(record).toEqual({
      event: "case_law.replay.row_failure",
      ...ROW,
      haltReason: "adapter-exception",
      failureScope: "row",
      failureCode: "adapter-exception",
      messageClass: "adapter",
      stage: "reparse",
      ...expected,
    });
    expect(JSON.stringify(record)).not.toContain(PUBLISHER_TEXT);
  }
});

test("every other failure code logs the line it logged before", () => {
  const origin = { stage: "reparse", errorName: "TypeError" } as const;
  for (const code of REPLAY_FAILURE_CODES.filter(
    (candidate) => candidate !== "adapter-exception",
  )) {
    const failure = replayFailure(code);
    expect(replayRowFailureLogRecord({ ...ROW, failure, origin })).toEqual({
      event: "case_law.replay.row_failure",
      ...ROW,
      haltReason: code,
      failureScope: failure.scope,
      failureCode: code,
      messageClass: failure.messageClass,
    });
  }
});

test("a failure no stage of the replay raised has no origin", () => {
  for (const error of [
    new TypeError("fixture"),
    new ReplayStageError({
      message: "fixture",
      failure: replayFailure("stored-raw-read"),
      cause: new TypeError("fixture"),
    }),
  ]) {
    expect(replayAdapterFailureOrigin(error)).toBeNull();
  }
});

test("every tagged error this package's adapters declare is listed", () => {
  const adapters = path.join(import.meta.dir, "adapters");
  const declared = readdirSync(adapters, {
    recursive: true,
    encoding: "utf-8",
  })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .flatMap((file) =>
      [
        ...readFileSync(path.join(adapters, file), "utf-8").matchAll(
          /\bTaggedError\(\s*"(?<tag>[^"]+)"/gu,
        ),
      ].map((match) => match.groups?.["tag"]),
    );
  expect(declared).toContain("NalusResponseError");
  const listed = new Set<string | undefined>(REPLAY_ADAPTER_ERROR_NAMES);
  expect(declared.filter((tag) => !listed.has(tag))).toEqual([]);
});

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
    {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "55P03",
    },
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
    {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
    },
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

test("a PDF engine that did not load is an outage, and the next read loads it", async () => {
  let reads = 0;
  const load = courtPdfEngineLoader(async () => {
    reads += 1;
    if (reads === 1) {
      throw new RangeError("fixture: no memory for the engine");
    }
    return await Bun.file(
      Bun.resolveSync("@stll/pdf-engine/darkline.wasm", import.meta.dir),
    ).arrayBuffer();
  });
  const failed = await Result.tryPromise({
    try: async () => await courtPdfOutcome(load),
    catch: (cause) =>
      replayAdapterError({ stage: "reparse", message: "fixture", cause }),
  });
  expect(failed.isErr()).toBe(true);
  expect(classifyReplayFailure(failed.isErr() ? failed.error : null)).toEqual(
    replayFailure("unexpected"),
  );
  expect(replayFailure("unexpected").scope).toBe("systemic");
  // The line names the engine, not what stopped its load.
  const line = {
    ...ROW,
    origin: replayAdapterFailureOrigin(failed.isErr() ? failed.error : null),
  };
  expect(
    replayRowFailureLogRecord({
      ...line,
      failure: replayFailure("unexpected"),
    }),
  ).toMatchObject({
    failureCode: "unexpected",
    stage: "reparse",
    errorName: "CourtPdfEngineError",
  });
  expect(
    replayRowFailureLogRecord({
      ...line,
      failure: replayFailure("tick-deadline"),
    }),
  ).not.toHaveProperty("errorName");
  const passed = await courtPdfOutcome(load);
  expect(passed.isOk()).toBe(true);
  await courtPdfOutcome(load);
  expect(reads).toBe(2);
});

test("a WebAssembly fault inside a re-parse is named, and stays the row's", () => {
  for (const [cause, errorName] of [
    [new WebAssembly.RuntimeError("fixture"), "RuntimeError"],
    [new WebAssembly.CompileError("fixture"), "CompileError"],
    [new WebAssembly.LinkError("fixture"), "LinkError"],
  ] as const) {
    const error = replayAdapterError({
      stage: "reparse",
      message: "fixture",
      cause,
    });
    expect(replayAdapterFailureOrigin(error)).toEqual({
      stage: "reparse",
      errorName,
    });
    expect(classifyReplayFailure(error)).toEqual(
      replayFailure("adapter-exception"),
    );
  }
});
