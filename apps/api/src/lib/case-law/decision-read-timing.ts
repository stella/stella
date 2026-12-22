import { logger } from "@/api/lib/observability/logger";
import {
  getActiveRequest,
  getRequestContext,
} from "@/api/lib/observability/request-context";

type DecisionReadTiming = {
  recordMs?: number;
  relatedMs?: number;
  documentMs?: number;
  astHits: number;
  astMisses: number;
  astLoadMs: number;
};

// The request handle survives context enrichment and does not retain completed reads.
const timings = new WeakMap<Request, DecisionReadTiming>();

export const startDecisionReadTiming = () => {
  const request = getActiveRequest();
  if (request) {
    timings.set(request, { astHits: 0, astMisses: 0, astLoadMs: 0 });
  }
};

export const decisionReadTiming = () => {
  const request = getActiveRequest();
  return request === undefined ? undefined : timings.get(request);
};

export const finishDecisionReadTiming = (completionStart: number) => {
  const timing = decisionReadTiming();
  const context = getRequestContext();
  if (
    !context ||
    !timing ||
    timing.recordMs === undefined ||
    timing.relatedMs === undefined ||
    timing.documentMs === undefined
  ) {
    return;
  }
  const now = performance.now();
  // Load time is nested in the phase that needed the stored document.
  logger.info("case_law.decision.read", {
    elapsedMs: Math.round(now - context.startTime),
    recordMs: timing.recordMs,
    relatedMs: timing.relatedMs,
    documentMs: timing.documentMs,
    completionMs: Math.round(now - completionStart),
    astHits: timing.astHits,
    astMisses: timing.astMisses,
    astLoadMs: timing.astLoadMs,
  });
};
