import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import {
  MCP_TOOL_READ_BUDGETS,
  READ_BUDGETS,
  readBudgetPages,
  UNGOVERNED_SCHEDULED_JOB_PAGE_CEILING,
} from "@/api/lib/db/read-budgets";
import {
  SCHEDULER_BACKFILL_IDS,
  SCHEDULER_REPAIR_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import { MCP_STATIC_TOOL_NAMES } from "@/api/mcp/static-tool-names";
import {
  SCHEDULED_JOB_MEASUREMENTS,
  scheduledJobMeasurementViolations,
} from "@/api/tests/query-perf/registry";
import { mcpScalingScenarios } from "@/api/tests/read-scaling/mcp-scenarios";

import { runLedgerMembershipGuard } from "../../../../../scripts/ledger-membership.ts";
import unmeasuredLedger from "./read-budgets-unmeasured.json";

const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const LEDGER = "apps/api/src/lib/db/read-budgets-unmeasured.json";
/** Every scheduler job that batches through the backfill runtime. */
const GOVERNED_BACKFILL_IDS = [
  ...Object.values(SCHEDULER_BACKFILL_IDS),
  ...Object.values(SCHEDULER_REPAIR_BACKFILL_IDS),
];
/**
 * Why a job or tool has no read budget yet, as a claim this file checks:
 *
 * - `tenant-read-scaling`: reads organization data, and a read-scaling
 *   scenario measures the tool's growth.
 * - `tenant-unmeasured`: reads organization data, and nothing measures it.
 * - `corpus-unmeasured`: reads the public corpus, and no corpus measurement
 *   covers it yet.
 * - `scheduler-state`: reads scheduler and backfill state only.
 * - `writes-outside-harness`: its reads come with writes no read harness
 *   can replay; `note` says which.
 */
const UnmeasuredLedgerSchema = v.array(
  v.strictObject({
    id: v.pipe(v.string(), v.minLength(1)),
    reason: v.variant("type", [
      v.strictObject({ type: v.literal("tenant-read-scaling") }),
      v.strictObject({ type: v.literal("tenant-unmeasured") }),
      v.strictObject({ type: v.literal("corpus-unmeasured") }),
      v.strictObject({ type: v.literal("scheduler-state") }),
      v.strictObject({
        type: v.literal("writes-outside-harness"),
        note: v.pipe(v.string(), v.trim(), v.minLength(12)),
      }),
    ]),
  }),
);
const typedLedger = v.parse(UnmeasuredLedgerSchema, unmeasuredLedger);
const unmeasured = new Set(typedLedger.map(({ id }) => id));

/** Membership needs ids only, so a base written before typed reasons parses. */
const parseLedgerIds = (text: string, label: string): string[] => {
  const parsed = v.safeParse(
    v.array(v.object({ id: v.string() })),
    JSON.parse(text),
  );
  return parsed.success
    ? parsed.output.map(({ id }) => id)
    : panic(`${label} must list ledger entries by id`);
};

/**
 * A scheduled job or MCP tool that reads without a declared budget is how an
 * unbounded statement reaches production unmeasured. Every declaration is
 * checked here, without a database, so a new job or tool fails before the
 * gate that measures it is even scheduled.
 */
describe("read budget declarations", () => {
  test("every scheduled job declares its reads", () => {
    const governed = new Set<string>(GOVERNED_BACKFILL_IDS);
    const violations = DECLARED_SCHEDULER_JOBS.flatMap((job) => {
      const listed = unmeasured.has(`job:${job.id}`);
      if (job.reads === "unmeasured") {
        return listed
          ? []
          : [
              `${job.id}: unmeasured reads need a ledger entry; declare a budget instead`,
            ];
      }
      if (listed) {
        return [`${job.id}: declares its reads, so remove its ledger entry`];
      }
      const loadGoverned =
        job.reads === "load-governed" || "governance" in job.reads;
      if (loadGoverned && !governed.has(job.id)) {
        return [
          `${job.id}: only jobs that batch through the backfill runtime are load-governed`,
        ];
      }
      if (job.reads === "load-governed" || "governance" in job.reads) {
        return [];
      }
      // Widened: the check holds for every budget a job may declare later.
      const pages = readBudgetPages(job.reads.budget);
      const ceiling: number = UNGOVERNED_SCHEDULED_JOB_PAGE_CEILING;
      return pages <= ceiling
        ? []
        : [
            `${job.id}: ${String(pages)} pages per run is over the ${String(ceiling)}-page ceiling for a job outside the load governor`,
          ];
    });
    expect(violations).toEqual([]);
  });

  test("every budgeted job has a measurement of its own", () => {
    expect(
      scheduledJobMeasurementViolations(
        DECLARED_SCHEDULER_JOBS,
        SCHEDULED_JOB_MEASUREMENTS,
      ),
    ).toEqual([]);
  });

  test("a second job sharing a measured budget still needs its own measurement", () => {
    const freshness = DECLARED_SCHEDULER_JOBS.find(
      ({ id }) => id === "caseLaw.reportFreshness.fiveMinute",
    );
    expect(freshness?.reads).toEqual({
      budget: "scheduled.caseLaw.reportFreshness",
    });
    const jobs = [
      ...DECLARED_SCHEDULER_JOBS,
      {
        id: "caseLaw.reportFreshness.copy",
        task: "caseLaw.reportFreshness",
        reads: { budget: "scheduled.caseLaw.reportFreshness" },
      } as const,
    ];
    expect(
      scheduledJobMeasurementViolations(jobs, SCHEDULED_JOB_MEASUREMENTS),
    ).toEqual([
      "caseLaw.reportFreshness.copy declares scheduled.caseLaw.reportFreshness but has no measurement keyed by its id",
    ]);
    expect(
      scheduledJobMeasurementViolations(DECLARED_SCHEDULER_JOBS, {
        ...SCHEDULED_JOB_MEASUREMENTS,
        "inboundMail.receive.minutely": {
          task: "inboundMail.receive",
          scenarios: [],
        },
      }),
    ).toEqual([
      "inboundMail.receive.minutely is measured but declares no read budget",
    ]);
  });

  test("every governed backfill is declared as governed", () => {
    for (const id of GOVERNED_BACKFILL_IDS) {
      expect(
        DECLARED_SCHEDULER_JOBS.find((job) => job.id === id)?.reads,
        id,
      ).toSatisfy(
        (reads) =>
          reads === "load-governed" ||
          (typeof reads === "object" && "governance" in reads),
      );
    }
  });

  test("every MCP tool has a budget or a ledger entry, never both", () => {
    const budgeted = new Set<string>(Object.keys(MCP_TOOL_READ_BUDGETS));
    const violations = MCP_STATIC_TOOL_NAMES.flatMap((tool) => {
      const listed = unmeasured.has(`mcp:${tool}`);
      if (budgeted.has(tool) === listed) {
        return [
          `${tool}: ${listed ? "has a budget and a ledger entry" : "declares no read budget"}`,
        ];
      }
      return [];
    });
    expect(violations).toEqual([]);
  });

  test("the ledger names only declared jobs and tools", () => {
    const known = new Set([
      ...DECLARED_SCHEDULER_JOBS.map(({ id }) => `job:${id}`),
      ...MCP_STATIC_TOOL_NAMES.map((tool) => `mcp:${tool}`),
    ]);
    expect([...unmeasured].filter((id) => !known.has(id))).toEqual([]);
  });

  test("every reason in the unmeasured ledger still holds", () => {
    const scaled = new Set<string>(mcpScalingScenarios.map(({ name }) => name));
    const stale = typedLedger.flatMap(({ id, reason }) => {
      const tool = id.startsWith("mcp:") ? id.slice("mcp:".length) : undefined;
      switch (reason.type) {
        case "tenant-read-scaling":
          return tool !== undefined && scaled.has(tool)
            ? []
            : [`${id}: no read-scaling scenario measures it`];
        case "tenant-unmeasured":
          return tool !== undefined && scaled.has(tool)
            ? [`${id}: a read-scaling scenario measures it now`]
            : [];
        case "corpus-unmeasured":
        case "scheduler-state":
        case "writes-outside-harness":
          return [];
        default:
          reason satisfies never;
          return panic("Unknown unmeasured reason", reason);
      }
    });
    expect(stale).toEqual([]);
  });

  test("the unmeasured ledger only shrinks", () => {
    expect(
      runLedgerMembershipGuard({
        ledgerRel: LEDGER,
        repoRoot,
        parseLedger: parseLedgerIds,
        label: "read-budgets-unmeasured",
        remediation: "declare a read budget and measure it instead",
        args: ["--base", treeBaseRevision({ repoRoot })],
      }),
    ).toBe(0);
  });

  // Statements and scheduled jobs are both measured through the same page
  // gate, which keeps a marked entry over its budget until the marker goes.
  test("an over-budget entry is a measured surface with a reason", () => {
    for (const [id, budget] of Object.entries(READ_BUDGETS)) {
      if ("overBudget" in budget) {
        expect(["statement", "scheduled-job"], id).toContain(budget.surface);
        expect(budget.overBudget.reason.trim().length, id).toBeGreaterThan(0);
      }
      const pages =
        budget.surface === "scheduled-job" ? budget.reads.pages : budget.pages;
      expect(Number.isInteger(pages) && pages > 0, id).toBe(true);
    }
  });
});
