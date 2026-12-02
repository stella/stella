import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { EcjCelexVariant } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { createSafeId } from "@/api/lib/branded-types";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import {
  openRawSourceWriteWindow,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
  writeCaseLawRawPayload,
} from "@/api/lib/legal-search/raw-source-storage";
import {
  maintenanceExitCode,
  parseTipOptions,
  refreshTipCredentials,
  reportMaintenance,
  runEuEcjMaintenance,
  runTipDecisionStep,
  summarizeMaintenance,
} from "@/api/scripts/eu-ecj-maintenance";
import {
  createMaintenanceBudget,
  fetchTipAttempt,
} from "@/api/scripts/eu-ecj-maintenance/budget";
import {
  recoverJournal,
  withTipAttemptJournal,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  appendJournal,
  createJournal,
  journalOwner,
  MaintenanceJournalError,
  readJournalRecords,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";
import {
  isClosedTipWindow,
  runTipWindow,
} from "@/api/scripts/eu-ecj-maintenance/tip";

// CELEX and languages recorded in the EU adapter's eu-ecj-sparql.json fixture.
const english = { celex: "62021CJ0128", language: "EN" } as const;
const french = { celex: "62021CJ0128", language: "FR" } as const;
const enIntent = {
  type: "intent",
  variant: english,
  attemptId: "fb20c8b7-fe65-46a1-a962-32bcf9b051db",
} as const;
const frIntent = {
  type: "intent",
  variant: french,
  attemptId: "c95ccf7e-2672-47a6-921a-cdef8f5de6ac",
} as const;
const window = { dateFrom: "2024-01-01", dateTo: "2024-01-31" };
const signal = new AbortController().signal;
const budgets = [
  "--max-variants",
  "2",
  "--max-requests",
  "20",
  "--deadline-seconds",
  "30",
  "--results-out",
  "run.jsonl",
];

const planOptions = {
  mode: "plan",
  window,
  maxVariants: 2,
  signal,
  list: async () => [english, french],
  held: async () => new Set<string>(),
} as const;

describe("EU tip maintenance", () => {
  test("requires all three caps and explicit apply", () => {
    const apply = ["tip-apply", "--plan", "plan.jsonl"];
    expect(parseTipOptions([...apply, ...budgets])?.command).toBeUndefined();
    expect(parseTipOptions([...apply, "--apply", ...budgets])?.command).toEqual(
      {
        mode: "apply",
        path: "plan.jsonl",
      },
    );
    for (const index of [0, 2, 4]) {
      const remaining = budgets.filter(
        (_arg, i) => i !== index && i !== index + 1,
      );
      expect(
        parseTipOptions([...apply, "--apply", ...remaining]),
      ).toBeUndefined();
    }
  });

  test("caps charged starts", async () => {
    const budget = createMaintenanceBudget(signal, 2);
    expect((await budget.controls.chargeRequest()).isOk()).toBe(true);
    expect((await budget.controls.chargeRequest()).isOk()).toBe(true);
    expect((await budget.controls.chargeRequest()).isErr()).toBe(true);
    expect(budget.requests()).toBe(2);
    expect(budget.stopped()).toEqual({ type: "request-budget" });
  });

  test("checks the closed month against the UTC day", () => {
    expect(isClosedTipWindow(window, "2024-02-01")).toBe(true);
    expect(isClosedTipWindow(window, "2024-01-31")).toBe(false);
    expect(
      isClosedTipWindow({ ...window, dateTo: "2024-02-01" }, "2024-02-03"),
    ).toBe(false);
    expect(
      isClosedTipWindow({ ...window, dateTo: "2024-01-32" }, "2024-02-03"),
    ).toBe(false);
  });

  test("proves the same fixture set regardless of order and duplicate bindings", async () => {
    const result = await runTipWindow(planOptions);
    expect(result.type).toBe("planned");
    if (result.type !== "planned") {
      return;
    }
    await assertProperty(
      "proves the same fixture set regardless of order and duplicate bindings",
      fc.asyncProperty(
        fc.array(fc.constantFrom(english, french), { maxLength: 10 }),
        fc.boolean(),
        async (duplicates, reverse) => {
          const listing = reverse
            ? [french, ...duplicates, english]
            : [english, ...duplicates, french];
          expect(
            await runTipWindow({ ...planOptions, list: async () => listing }),
          ).toEqual(result);
        },
      ),
    );
  });

  test("rejects a changed listing even when the counts match", async () => {
    const pages = [[english], [french]];
    expect(
      await runTipWindow({
        ...planOptions,
        list: async () => pages.shift() ?? [],
      }),
    ).toEqual({ type: "listing-changed", first: 1, second: 1 });
  });

  test("apply rejects a stale proof, skips held identities and caps attempts", async () => {
    const plan = await runTipWindow(planOptions);
    expect(plan.type).toBe("planned");
    if (plan.type !== "planned") {
      return;
    }
    const writes: string[] = [];
    const apply = {
      ...planOptions,
      mode: "apply",
      plan: plan.plan,
      maxVariants: 1,
      ingest: async ({ language }: EcjCelexVariant) => {
        writes.push(language);
        return { type: "processed" } as const;
      },
      recordProof: async () => {},
      recordHeld: async () => {},
    } as const;
    expect(
      await runTipWindow({ ...apply, list: async () => [english] }),
    ).toEqual({
      type: "plan-changed",
    });
    expect(writes).toEqual([]);
    expect(
      await runTipWindow({
        ...apply,
        held: async () => new Set(["document:62021CJ0128:en"]),
      }),
    ).toEqual({ type: "complete", attempted: 1 });
    expect(writes).toEqual(["FR"]);
    writes.length = 0;
    expect(await runTipWindow(apply)).toEqual({
      type: "variant-budget",
      attempted: 1,
    });
    expect(writes).toEqual(["EN"]);
  });
});

test("recovers intact intents across a damaged append and records writer unknown", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "eu-tip-journal-"));
  const journalPath = path.join(directory, "run.jsonl");
  try {
    const file = await createJournal(journalPath);
    try {
      const append = appendJournal(file);
      await append({ type: "apply-scope", window, owner: journalOwner() });
      await append(enIntent);
      await file.writeFile('{"payload":"torn');
      await append(frIntent);
      await file.writeFile(
        '{"payload":"{\\"type\\":\\"journal-stop\\"}","sha256":"bad"}',
      );
      await append({ type: "journal-stop" });
    } finally {
      await file.close();
    }
    const before = await Bun.file(journalPath).text();
    const options = {
      path: journalPath,
      maxVariants: 2,
      signal,
      readHeld: async () => new Set(["document:62021CJ0128:en"]),
    };
    expect(
      await rejectionOf(recoverJournal({ ...options, maxVariants: 1 })),
    ).toMatchObject({
      message: "Unsettled intents exceed the recovery variant cap",
    });
    expect(await recoverJournal(options)).toEqual({
      type: "journal-recovered",
      settled: 2,
      written: 0,
      heldAtRecovery: 1,
      unverified: 1,
      damage: [
        { type: "damaged-record", line: 5 },
        { type: "damaged-record", line: 7 },
      ],
      requests: 0,
    });
    const after = await Bun.file(journalPath).text();
    expect(after.startsWith(before)).toBe(true);
    expect(
      readJournalRecords(after)
        .records.map(({ record }) => record)
        .filter(({ type }) => type === "settled"),
    ).toEqual([
      {
        type: "settled",
        variant: english,
        attemptId: enIntent.attemptId,
        outcome: { type: "held-at-recovery", writer: "unknown" },
        recovered: true,
      },
      {
        type: "settled",
        variant: french,
        attemptId: frIntent.attemptId,
        outcome: { type: "unverified", reason: "no-held-detail" },
        recovered: true,
      },
    ]);
    expect((await recoverJournal(options)).settled).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refuses recovery while the file is locked or the unstopped owner may be alive", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "eu-tip-journal-lock-"));
  const journalPath = path.join(directory, "run.jsonl");
  try {
    const options = {
      path: journalPath,
      maxVariants: 1,
      signal,
      readHeld: async () => new Set<string>(),
    };
    const file = await createJournal(journalPath);
    try {
      await appendJournal(file)({
        type: "apply-scope",
        window,
        owner: journalOwner(),
      });
      expect(await rejectionOf(recoverJournal(options))).toMatchObject({
        reason: "locked",
      });
    } finally {
      await file.close();
    }
    expect(await rejectionOf(recoverJournal(options))).toMatchObject({
      reason: "owner-may-be-alive",
    });
    const exitedPath = path.join(directory, "exited.jsonl");
    const exited = await createJournal(exitedPath);
    try {
      const append = appendJournal(exited);
      // Outside the PID allocation range on Linux and macOS.
      await append({
        type: "apply-scope",
        window,
        owner: { ...journalOwner(), pid: 2_147_483_647 },
      });
      await append(enIntent);
    } finally {
      await exited.close();
    }
    expect(
      await recoverJournal({ ...options, path: exitedPath }),
    ).toMatchObject({
      settled: 1,
      written: 0,
      unverified: 1,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed settlement sync prevents the next attempt", async () => {
  const events: string[] = [];
  const journal = async (entry: unknown) => {
    expect(entry).toMatchObject({ variant: english });
    if (events.length > 0) {
      expect(entry).toMatchObject({
        type: "settled",
        outcome: { type: "written" },
      });
      throw new Error("Journal sync failed");
    }
    events.push("intent");
  };
  expect(
    await rejectionOf(
      withTipAttemptJournal({
        journal,
        ingest: async (_variant, identifyWrite) => {
          events.push("ingest");
          identifyWrite(7n);
          return { type: "processed" };
        },
        readWritten: async (variant, order) => {
          expect(variant).toEqual(english);
          expect(order).toBe(7n);
          events.push("read");
          return true;
        },
        work: async (attempt) => {
          await attempt(english);
          await attempt(french);
        },
      }),
    ),
  ).toMatchObject({ reason: "settlement-write-failed" });
  expect(events).toEqual(["intent", "ingest", "read"]);
});

test("journal recovery requires a zero request cap and takes no apply flag", () => {
  const recover = [
    "journal-recover",
    "--journal",
    "run.jsonl",
    "--max-variants",
    "2",
    "--deadline-seconds",
    "30",
  ];
  expect(parseTipOptions([...recover, "--max-requests", "0"])?.command).toEqual(
    { mode: "recover", path: "run.jsonl" },
  );
  expect(parseTipOptions([...recover, "--max-requests", "1"])).toBeUndefined();
  expect(
    parseTipOptions([...recover, "--max-requests", "0", "--apply"]),
  ).toBeUndefined();
});

test("refuses an unframed plan and journal before entering maintenance", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "eu-tip-unframed-"));
  const journalPath = path.join(directory, "run.jsonl");
  try {
    await Bun.write(journalPath, JSON.stringify({ type: "planned" }));
    const invalid = { reason: "not-a-journal" };
    expect(
      await rejectionOf(
        runEuEcjMaintenance([
          "tip-apply",
          "--plan",
          journalPath,
          "--apply",
          ...budgets,
        ]),
      ),
    ).toMatchObject(invalid);
    expect(
      await rejectionOf(
        recoverJournal({
          path: journalPath,
          maxVariants: 1,
          signal,
          readHeld: async () => new Set<string>(),
        }),
      ),
    ).toMatchObject(invalid);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports intact intents without reading held state when the header is damaged", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "eu-tip-damaged-header-"),
  );
  const journalPath = path.join(directory, "run.jsonl");
  try {
    const file = await createJournal(journalPath);
    try {
      const append = appendJournal(file);
      await append({ type: "apply-scope", window, owner: journalOwner() });
      await append(enIntent);
    } finally {
      await file.close();
    }
    const intact = await Bun.file(journalPath).text();
    const damaged = intact.replace("apply-scope", "invalid-scope");
    await Bun.write(journalPath, damaged);
    let reads = 0;
    expect(
      await recoverJournal({
        path: journalPath,
        maxVariants: 1,
        signal,
        readHeld: async () => {
          reads += 1;
          return new Set<string>();
        },
      }),
    ).toMatchObject({
      type: "damaged-header",
      intents: [{ variant: english, attemptId: enIntent.attemptId }],
      settled: 0,
      damage: [
        { type: "damaged-record", line: 2 },
        { type: "sequence-break", line: 4, sequence: 2, expectedSequence: 1 },
      ],
      requests: 0,
    });
    expect(reads).toBe(0);
    expect(await Bun.file(journalPath).text()).toBe(damaged);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("detects a deleted frame and a replayed settlement without suppressing a later intent", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "eu-tip-sequence-"));
  const journalPath = path.join(directory, "run.jsonl");
  try {
    const file = await createJournal(journalPath);
    const later = {
      ...enIntent,
      attemptId: "2fd057e4-1921-476b-a46d-a3781bbdc3bf",
    };
    try {
      const append = appendJournal(file);
      await append({ type: "apply-scope", window, owner: journalOwner() });
      await append({ type: "proof-reading" });
      await append(enIntent);
      await append({
        ...enIntent,
        type: "settled",
        outcome: { type: "written" },
      });
      await append(later);
      await append({ type: "journal-stop" });
    } finally {
      await file.close();
    }
    const frames = (await Bun.file(journalPath).text())
      .split("\n")
      .filter(Boolean);
    const [header, , original, settled, latest, stop] = frames;
    const damaged = `${[header, original, settled, latest, settled, stop].join("\n")}\n`;
    await Bun.write(journalPath, damaged);
    const result = await recoverJournal({
      path: journalPath,
      maxVariants: 1,
      signal,
      readHeld: async () => new Set(["document:62021CJ0128:en"]),
    });
    expect(result).toMatchObject({
      type: "journal-recovered",
      settled: 1,
      written: 1,
      heldAtRecovery: 1,
      damage: [
        { type: "sequence-break", line: 2, sequence: 3, expectedSequence: 2 },
        { type: "sequence-break", line: 5, sequence: 4, expectedSequence: 6 },
      ],
    });
    const saved = await Bun.file(journalPath).text();
    expect(saved.startsWith(damaged)).toBe(true);
    expect(readJournalRecords(saved).records.at(-2)?.record).toMatchObject({
      type: "settled",
      attemptId: later.attemptId,
      outcome: { type: "held-at-recovery", writer: "unknown" },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("does not inherit a prior 5xx when the next variant loses its lease before sending", async () => {
  const budget = createMaintenanceBudget(signal, 2);
  const leased = {
    beforeRemoteEffect: async <T>(effect: () => Promise<T>) => await effect(),
  };
  const error = new Error("lease lost");
  const prior = await fetchTipAttempt(leased, budget, async () => {
    const seen = await budget.controls.observeResponse({
      status: 502,
      fetchStage: "document",
      retryAfter: null,
      refused: false,
    });
    seen.unwrap("A single bare 5xx remains available as variant evidence");
    return [];
  });
  expect(prior).toMatchObject({ type: "publisher-server-error", status: 502 });
  expect(
    await rejectionOf(
      fetchTipAttempt(
        {
          beforeRemoteEffect: async () => {
            throw error;
          },
        },
        budget,
        async () => {
          throw new Error("must not fetch");
        },
      ),
    ),
  ).toBe(error);
  expect(budget.lastServerError()).toBeUndefined();
});

test("ends a pipeline failure with a nonzero process-decision result", async () => {
  const plan = await runTipWindow(planOptions);
  if (plan.type !== "planned") {
    throw new Error("Fixture requires a plan");
  }
  const report = await runTipWindow({
    ...planOptions,
    mode: "apply",
    plan: plan.plan,
    ingest: () =>
      Promise.resolve({ type: "pipeline-failed", reason: "corpus-write" }),
    recordProof: () => Promise.resolve(),
    recordHeld: () => Promise.resolve(),
  });
  expect(report).toMatchObject({
    type: "failed",
    step: "process-decision",
    reason: "corpus-write",
    attempted: 1,
  });
  expect(
    maintenanceExitCode(
      summarizeMaintenance(Result.ok(report), undefined).type,
    ),
  ).toBe(1);
});

test("reports the unsettled intent before the publisher stop when both fail", async () => {
  const stop = {
    type: "publisher-transient",
    status: 503,
    retryAfter: "30",
    fetchStage: "document",
    retryAt: 30_000,
  } as const;
  const outcome = await Result.tryPromise({
    try: async () =>
      await withTipAttemptJournal({
        journal: async (record) => {
          if (
            typeof record === "object" &&
            record !== null &&
            "type" in record &&
            record.type === "settled"
          ) {
            throw new Error("Journal sync failed");
          }
        },
        readWritten: () => Promise.resolve(false),
        ingest: async () => {
          throw new Error("Publisher stopped");
        },
        work: async (attempt) => await attempt(english),
      }),
    catch: (error) => error,
  });
  const summary = summarizeMaintenance(outcome, stop);
  expect(summary).toMatchObject({
    type: "failed",
    step: "journal-settlement",
    attemptId: expect.any(String),
    previousStop: stop,
  });
  expect(maintenanceExitCode(summary.type)).toBe(1);
});

test("reports the pipeline failure alongside the primary settlement failure even when the journal cannot append", async () => {
  const appendFailure = new Error("Journal sync failed");
  const outcome = await Result.tryPromise({
    try: async () =>
      await withTipAttemptJournal({
        journal: async (record) => {
          if (
            typeof record === "object" &&
            record !== null &&
            "type" in record &&
            record.type === "settled"
          ) {
            throw appendFailure;
          }
        },
        readWritten: () => Promise.resolve(false),
        ingest: async () =>
          await runTipDecisionStep(signal, () => {
            throw new ConcurrentModificationError({ message: "Lease lost" });
          }),
        work: async (attempt) => await attempt(english),
      }),
    catch: (error) => error,
  });
  if (
    outcome.isOk() ||
    !MaintenanceJournalError.is(outcome.error) ||
    outcome.error.attemptId === undefined
  ) {
    throw new Error("Expected the primary journal error");
  }
  const { attemptId } = outcome.error;
  expect(typeof attemptId).toBe("string");
  const pipelineFailure = {
    type: "failed",
    step: "process-decision",
    errorClass: "ConcurrentModificationError",
    attemptId,
  } as const;
  expect(outcome.error.pipelineFailure).toEqual(pipelineFailure);
  const summary = summarizeMaintenance(outcome, undefined);
  expect(summary).toMatchObject({
    type: "failed",
    step: "journal-settlement",
    reason: "journal-settlement-failed",
    attemptId,
    pipelineFailure,
  });
  const report = { ...summary, requests: 2 };
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  const stdout = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(
      await reportMaintenance(
        report,
        outcome,
        async () => {
          throw appendFailure;
        },
        true,
      ),
    ).toBe(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(JSON.stringify(report));
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
});

test("passes cancellation to both refreshes and stops between them", async () => {
  const running = new AbortController();
  const signals: AbortSignal[] = [];
  await refreshTipCredentials(
    running.signal,
    (policy) => {
      if (policy !== undefined) {
        signals.push(policy.signal);
      }
      return Promise.resolve();
    },
    (policy) => {
      if (policy !== undefined) {
        signals.push(policy.signal);
      }
      return Promise.resolve();
    },
  );
  expect(signals).toEqual([running.signal, running.signal]);
  const stopped = new AbortController();
  const error = new DOMException("fixture cancellation", "AbortError");
  const attempt = refreshTipCredentials(
    stopped.signal,
    (policy) => {
      expect(policy?.signal).toBe(stopped.signal);
      stopped.abort(error);
      return Promise.resolve();
    },
    () => {
      throw new Error("second refresh must not start");
    },
  );
  expect(await rejectionOf(attempt)).toBe(error);
});

test("maps a thrown decision pipeline error to a named nonzero result", async () => {
  const plan = await runTipWindow(planOptions);
  if (plan.type !== "planned") {
    throw new Error("Fixture requires a plan");
  }
  const report = await runTipWindow({
    ...planOptions,
    mode: "apply",
    plan: plan.plan,
    ingest: () =>
      runTipDecisionStep(signal, () =>
        Promise.reject(new Error("fixture pipeline exception")),
      ),
    recordProof: () => Promise.resolve(),
    recordHeld: () => Promise.resolve(),
  });
  expect(report).toMatchObject({
    type: "failed",
    step: "process-decision",
    attempted: 1,
  });
  expect(
    maintenanceExitCode(
      summarizeMaintenance(Result.ok(report), undefined).type,
    ),
  ).toBe(1);
});

test("journals the created raw key when the lease refuses the decision write", async () => {
  const records: unknown[] = [];
  const key = "case-law/fixture-source/fixture-decision/fixture-raw-key";
  await withTipAttemptJournal({
    journal: async (record) => {
      records.push(record);
    },
    readWritten: () => Promise.resolve(false),
    ingest: async (_variant, identifyWrite, rawEvidence) => {
      identifyWrite(7n);
      await rawEvidence.recordIntent(key);
      rawEvidence.recordCreated(key);
      rawEvidence.recordLeaseRefusal();
      return { type: "pipeline-failed", reason: "lease" };
    },
    work: async (attempt) => await attempt(english),
  });
  expect(records).toEqual([
    expect.objectContaining({ type: "intent" }),
    expect.objectContaining({ type: "raw-upload-intent", key }),
    expect.objectContaining({ type: "settled", orphanRawObjectKeys: [key] }),
  ]);
});

test("checks the lease for the exact raw object before upload", async () => {
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId: createSafeId<"caseLawSource">(),
    documentId: createSafeId<"caseLawDecision">(),
  };
  const data = Bun.gunzipSync(
    await Bun.file(
      new URL("__fixtures__/cellar-item.html.gz", import.meta.url),
    ).bytes(),
  );
  const refused = new Error("fixture lease refused");
  const keys: string[] = [];
  const write = writeCaseLawRawPayload({
    owner,
    data,
    contentType: "application/xhtml+xml",
    storedKey: null,
    storedContentType: null,
    window: openRawSourceWriteWindow({
      beforeUpload: async (key) => {
        keys.push(key);
        throw refused;
      },
      onCreated: () => {
        throw new Error("No upload may start after a refused lease");
      },
    }),
  });
  expect(await rejectionOf(write)).toBe(refused);
  expect(keys).toEqual([rawSourcePayloadKey({ owner, data })]);
});
