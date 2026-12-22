import { expect, test } from "bun:test";

import {
  decisionReadTiming,
  finishDecisionReadTiming,
  startDecisionReadTiming,
} from "@/api/lib/case-law/decision-read-timing";
import {
  getRequestContext,
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

test("only complete sampled decision reads emit numeric phase measurements", () => {
  const logs = installRecordingLogger();
  try {
    runWithRequestIdScope(() => {
      openRequestContext(
        undefined,
        new Request("https://example.test/private-slug"),
      );
      const start = getRequestContext()?.startTime ?? expect.unreachable();
      finishDecisionReadTiming(start);
      startDecisionReadTiming();
      finishDecisionReadTiming(start);
      const timing = decisionReadTiming();
      if (!timing) {
        expect.unreachable("missing request scope");
      }
      timing.recordMs = 0;
      timing.relatedMs = 12;
      timing.documentMs = 34;
      finishDecisionReadTiming(start);
    });
    expect(logs.records).toHaveLength(1);
    expect(logs.records.at(0)?.message).toBe("case_law.decision.read");
    expect(logs.records.at(0)?.attributes).toEqual({
      elapsedMs: expect.any(Number),
      recordMs: 0,
      relatedMs: 12,
      documentMs: 34,
      completionMs: expect.any(Number),
      astHits: 0,
      astMisses: 0,
      astLoadMs: 0,
    });
  } finally {
    logs.restore();
  }
});
