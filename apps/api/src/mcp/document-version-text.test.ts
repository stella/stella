import { describe, expect, test } from "bun:test";

import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { readDocxVersionMarkdown } from "@/api/mcp/document-version-text";

describe("document-version-text request latency budget clamping", () => {
  test("readDocxVersionMarkdown clamps its timeoutMs to the active tool budget", async () => {
    let observedTimeoutMs: number | undefined;
    const outcome = await runWithinRequestLatencyBudget(
      { label: "read_content_across_matters", budgetMs: 1200 },
      async () =>
        await readDocxVersionMarkdown({
          fileId: "file-clamp-test",
          organizationId: toSafeId<"organization">("org-clamp-test"),
          versionId: createSafeId<"entityVersion">(),
          workspaceId: createSafeId<"workspace">(),
          withTimeout: async (_fn, options) => {
            observedTimeoutMs = options.timeoutMs;
            return await Promise.reject(new Error("stop-after-capture"));
          },
        }),
    );

    expect(outcome).toEqual({ kind: "unavailable", retryable: true });
    expect(observedTimeoutMs).toBeDefined();
    expect(observedTimeoutMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      1200,
    );
  });
});
