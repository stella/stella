import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  SKILL_READ_OUTCOME,
  SKILL_READ_SURFACE,
} from "@/api/lib/agent-skills/skill-read-audit";

import { aggregateSkillMonitor } from "./monitor.logic";

describe("aggregateSkillMonitor", () => {
  test("aggregates runs, users, surfaces, daily trend, and context files including unused ones", () => {
    const now = new Date("2026-11-24T15:00:00.000Z");
    const summary = aggregateSkillMonitor({
      now,
      resourcePaths: ["references/a.md", "references/unused.md"],
      rows: [
        {
          createdAt: new Date("2026-11-23T10:00:00.000Z"),
          metadata: { outcome: "success", path: null, surface: "chat" },
          runId: "run-1",
          userId: "user-1",
        },
        {
          createdAt: new Date("2026-11-23T10:00:05.000Z"),
          metadata: {
            outcome: "success",
            path: "references/a.md",
            surface: "chat",
          },
          runId: "run-1",
          userId: "user-1",
        },
        {
          createdAt: new Date("2026-11-24T09:00:00.000Z"),
          metadata: { outcome: "success", path: null, surface: "mcp" },
          runId: null,
          userId: "user-2",
        },
        {
          createdAt: new Date("2026-11-24T09:01:00.000Z"),
          metadata: {
            outcome: "error",
            path: "references/a.md",
            surface: "mcp",
          },
          runId: null,
          userId: "user-2",
        },
      ],
      windowDays: 7,
    });

    expect(summary.windowStart).toBe("2026-11-18");
    expect(summary.windowEnd).toBe("2026-11-24");
    expect(summary.dailyTrend).toHaveLength(7);
    expect(summary.totalUses).toBe(2);
    expect(summary.uniqueUsers).toBe(2);
    expect(summary.avgDailyActiveUsers).toBe(0.29);
    expect(summary.instructionsReads).toBe(2);
    expect(summary.contextReads).toBe(2);
    expect(summary.totalReads).toBe(4);
    expect(summary.chatReads).toBe(2);
    expect(summary.mcpReads).toBe(2);
    expect(summary.errorReads).toBe(1);
    expect(summary.contextFiles).toEqual([
      { errors: 1, path: "references/a.md", reads: 2 },
      { errors: 0, path: "references/unused.md", reads: 0 },
    ]);
  });

  test("reports usage as counts without identifying any user", async () => {
    const now = new Date("2026-11-24T15:00:00.000Z");
    await assertProperty(
      "reports usage as counts without identifying any user",
      fc.property(
        fc
          .uniqueArray(fc.uuid(), { minLength: 1, maxLength: 8 })
          .chain((userIds) =>
            fc.array(
              fc.record({
                hourOffset: fc.integer({ min: 0, max: 6 * 24 }),
                path: fc.constantFrom(null, "references/a.md"),
                runId: fc.option(fc.uuid(), { nil: null }),
                outcome: fc.constantFrom(
                  SKILL_READ_OUTCOME.error,
                  SKILL_READ_OUTCOME.success,
                ),
                surface: fc.constantFrom(
                  SKILL_READ_SURFACE.chat,
                  SKILL_READ_SURFACE.mcp,
                ),
                userId: fc.constantFrom(...userIds),
              }),
              { minLength: 1, maxLength: 30 },
            ),
          ),
        (events) => {
          const rows = events.map((event) => ({
            createdAt: new Date(
              now.getTime() - event.hourOffset * 60 * 60 * 1000,
            ),
            metadata: {
              outcome: event.outcome,
              path: event.path,
              surface: event.surface,
            },
            runId: event.runId,
            userId: event.userId,
          }));
          const summary = aggregateSkillMonitor({
            now,
            resourcePaths: ["references/a.md"],
            rows,
            windowDays: 7,
          });

          // The rows reach the aggregation, so their user ids are counted.
          expect(summary.uniqueUsers).toBe(
            new Set(rows.map((row) => row.userId)).size,
          );
          const serialized = JSON.stringify(summary);
          for (const row of rows) {
            expect(serialized).not.toContain(row.userId);
          }
        },
      ),
    );
  });
});
