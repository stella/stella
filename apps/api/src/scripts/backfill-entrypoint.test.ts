import { describe, expect, test } from "bun:test";

import { DOCUMENT_STRUCTURE_VERSION } from "@/api/lib/document-understanding/layers";

import { backfillEntrypoints } from "./backfill-entrypoint";

const after = "00000000-0000-0000-0000-000000000123";

describe("converted backfill entrypoints wire operator input to the gated runtime", () => {
  const fixtures = [
    {
      entrypoint: "citation-authority",
      args: [
        "--batch",
        "234",
        "--after",
        after,
        "--as-of",
        "2026-10-01T08:00:00Z",
      ],
      expected: {
        name: `citation-authority:2026-10-01T08:00:00.000Z:${after}`,
        tableName: "case_law_decisions",
        initialSize: 234,
      },
    },
    {
      entrypoint: "citation-keys",
      args: [],
      expected: {
        name: "citation-keys:missing",
        tableName: "case_law_decisions",
        initialSize: 5000,
      },
    },
    {
      entrypoint: "source-document-ids",
      args: ["--adapter", "sk-courts"],
      expected: {
        name: "source-document-ids",
        tableName: "case_law_decisions",
        initialSize: 2000,
      },
    },
    {
      entrypoint: "legislation-work-names",
      args: ["--apply", "--page", "234", "--limit", "456", "--after", after],
      expected: {
        name: `legislation-work-names:${after}`,
        tableName: "legislation_documents",
        initialSize: 234,
      },
    },
    {
      entrypoint: "legislation-corpus-storage",
      args: ["--apply", "--page", "3", "--limit", "456", "--after", after],
      expected: {
        name: `legislation-corpus-storage:${after}`,
        tableName: "legislation_documents",
        initialSize: 3,
      },
    },
    {
      entrypoint: "legislation-version-changes",
      args: [
        "--apply",
        "--page",
        "12",
        "--limit",
        "456",
        "--after",
        `${after}//eli/cz/sb/2012/89`,
      ],
      expected: {
        name: `legislation-version-changes:${after}//eli/cz/sb/2012/89`,
        tableName: "legislation_documents",
        initialSize: 12,
      },
    },
    {
      entrypoint: "skill-citations",
      args: ["--apply", "--limit", "456"],
      expected: {
        name: "skill-citations",
        tableName: "agent_skill_citations",
        initialSize: 8,
      },
    },
    {
      entrypoint: "document-structure",
      args: [],
      expected: {
        name: `document-structure:v${DOCUMENT_STRUCTURE_VERSION}`,
        tableName: "document_processing_runs",
        initialSize: 200,
      },
    },
    {
      entrypoint: "property-roles",
      args: [],
      expected: {
        name: "property-roles",
        tableName: "properties",
        initialSize: 234,
      },
    },
    {
      entrypoint: "cz-us-judge-relink",
      args: [],
      expected: {
        name: "cz-us-judge-relink",
        tableName: "case_law_decision_judges",
        initialSize: 500,
      },
    },
    {
      entrypoint: "statute-citation-counts",
      args: [],
      expected: {
        name: "statute-citation-counts",
        tableName: "case_law_decisions",
        initialSize: 500,
      },
    },
    {
      entrypoint: "statute-slugs",
      args: [],
      expected: {
        name: "statute-slugs",
        tableName: "legislation_documents",
        initialSize: 200,
      },
    },
  ] as const satisfies readonly {
    entrypoint: keyof typeof backfillEntrypoints;
    args: readonly string[];
    expected: { name: string; tableName: string; initialSize: number };
  }[];

  test("every converted entrypoint has an exercised smoke", () => {
    expect(
      fixtures
        .map(({ entrypoint }) => entrypoint)
        .toSorted()
        .join("\n"),
    ).toBe(Object.keys(backfillEntrypoints).toSorted().join("\n"));
  });

  test("citation key refill rejects recanonicalization before opening a runtime", () => {
    expect(() =>
      backfillEntrypoints["citation-keys"]({ args: ["--recanonicalize"] }),
    ).toThrow("Unsupported argument: --recanonicalize");
  });

  for (const { entrypoint, args, expected } of fixtures) {
    test(entrypoint, async () => {
      const plan = backfillEntrypoints[entrypoint]({
        args,
        environment: { PROPERTY_ROLE_BACKFILL_BATCH_SIZE: "234" },
      });
      const runtime = { step: async () => ({ status: "held" }) };
      let calls = 0;
      const opened = plan.open((options) => {
        calls++;
        // Every operator backfill takes the slot as bulk work.
        expect(options).toEqual({
          ...expected,
          slotPriority: { kind: "backfill" },
        });
        return runtime;
      });
      expect(opened).toBe(runtime);
      expect(await opened.step()).toEqual({ status: "held" });
      expect(calls).toBe(1);
      if ("adapter" in plan) {
        expect(plan.adapter).toBe("sk-courts");
      }
      if ("apply" in plan) {
        expect(plan.apply).toBe(true);
        expect(plan).toHaveProperty("limit", 456);
      }
    });
  }

  test("skill citations require an explicit apply", () => {
    const plan = backfillEntrypoints["skill-citations"];
    expect(plan({ args: [] }).apply).toBe(false);
    expect(() => plan({ args: ["--apply", "--dry-run"] })).toThrow(
      "--apply contradicts --dry-run",
    );
    expect(() => plan({ args: ["--limit", "0"] })).toThrow(
      "--limit requires a positive integer",
    );
  });

  test("invalid operator input fails before opening a gated runtime", () => {
    expect(() =>
      backfillEntrypoints["citation-authority"]({ args: ["--batch", "0"] }),
    ).toThrow("--batch requires a positive integer");
    expect(() =>
      backfillEntrypoints["source-document-ids"]({ args: ["--adapter"] }),
    ).toThrow("--adapter requires a value");
    expect(() =>
      backfillEntrypoints["legislation-work-names"]({
        args: ["--apply", "--dry-run"],
      }),
    ).toThrow("--apply contradicts --dry-run");
    expect(() =>
      backfillEntrypoints["legislation-version-changes"]({
        args: ["--apply=yes"],
      }),
    ).toThrow("--apply and --dry-run do not accept values");
  });
});
