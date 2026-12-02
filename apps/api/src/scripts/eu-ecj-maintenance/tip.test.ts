import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { EcjCelexVariant } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  parseTipOptions,
  runEuEcjMaintenance,
} from "@/api/scripts/eu-ecj-maintenance";
import { createMaintenanceBudget } from "@/api/scripts/eu-ecj-maintenance/budget";
import {
  recoverJournal,
  withTipAttemptJournal,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  appendJournal,
  createJournal,
  journalOwner,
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
  ).toMatchObject({ message: "Journal sync failed" });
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
