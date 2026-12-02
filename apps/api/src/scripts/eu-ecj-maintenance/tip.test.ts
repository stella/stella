import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { EcjCelexVariant } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { parseTipOptions } from "@/api/scripts/eu-ecj-maintenance";
import { createMaintenanceBudget } from "@/api/scripts/eu-ecj-maintenance/budget";
import {
  appendJournal,
  createJournal,
  recoverJournal,
  withTipAttemptJournal,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  isClosedTipWindow,
  runTipWindow,
} from "@/api/scripts/eu-ecj-maintenance/tip";

// CELEX and languages recorded in the EU adapter's eu-ecj-sparql.json fixture.
const english = { celex: "62021CJ0128", language: "EN" } as const;
const french = { celex: "62021CJ0128", language: "FR" } as const;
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

test("recovers unsettled journal intents after a torn final entry", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "eu-tip-journal-"));
  const journalPath = path.join(directory, "run.jsonl");
  try {
    const file = await createJournal(journalPath);
    try {
      const append = appendJournal(file);
      await append({ type: "apply-scope", window });
      await append({ type: "intent", variant: english });
      await append({ type: "intent", variant: french });
      await file.writeFile('{"type":"settled",');
    } finally {
      await file.close();
    }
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
      requests: 0,
    });
    const records = (await Bun.file(journalPath).text()).trimEnd().split("\n");
    expect(records.slice(-2).map((line): unknown => JSON.parse(line))).toEqual([
      {
        type: "settled",
        variant: english,
        outcome: { type: "written" },
        recovered: true,
      },
      {
        type: "settled",
        variant: french,
        outcome: { type: "unverified", reason: "no-held-detail" },
        recovered: true,
      },
    ]);
    expect((await recoverJournal(options)).settled).toBe(0);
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
        ingest: async () => {
          events.push("ingest");
          return { type: "processed" };
        },
        readHeld: async () => {
          events.push("read");
          return new Set(["document:62021CJ0128:en"]);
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
