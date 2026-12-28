import { Result } from "better-result";

import type { DecisionModelProvider } from "@/api/lib/ai-config";
import { captureError } from "@/api/lib/analytics/capture";
import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { incrementLaneCounter } from "@/api/lib/usage/lane-budget";
import { decisionUsageUnitsFromTokens } from "@/api/lib/usage/unit-model";
import { usageSettlement } from "@/api/lib/usage/usage-attribution";
import { recordUsageEvent } from "@/api/lib/usage/usage-ledger";
import {
  NO_TOKENS_REPORTED,
  reportedTokenCount,
} from "@/api/lib/usage/usage-model-call";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import type { SystemOneUsage } from "@/api/lib/workflow/decisions/system-one";

export type DecisionUsageMetering = AIUsageMetering & {
  /** One identity per provider call, retained across ledger transaction retries. */
  callId: string;
};

type RecordDecisionUsageOptions = {
  metering: DecisionUsageMetering;
  keySource: DecisionModel["keySource"];
  /** The model asked, and the one that says it answered. */
  requestedModelId: string;
  answeredModelId: string;
  usage: SystemOneUsage;
  provider: DecisionModelProvider;
  region?: "eu" | "global" | undefined;
};

export const recordDecisionUsage = async ({
  metering,
  keySource,
  requestedModelId,
  answeredModelId,
  usage,
  provider,
  region,
}: RecordDecisionUsageOptions): Promise<void> => {
  const isByok = keySource === "byok";
  const { rawUsageMicroUnits, unitsConsumed } = decisionUsageUnitsFromTokens({
    inputTokens: usage.inputTokens,
    provider,
    region,
    actionType: metering.actionType,
    isByok,
  });
  const settlement = usageSettlement(unitsConsumed, metering.lane);
  const { lane } = settlement;
  const result = await metering.safeDb(async (tx) => {
    const recorded = await recordUsageEvent({
      tx,
      organizationId: metering.organizationId,
      workspaceId:
        typeof metering.workspaceId === "string" ? metering.workspaceId : null,
      userId: metering.userId,
      actionType: metering.actionType,
      modelTask: "decision",
      modelCall: {
        provider,
        requestedModelId,
        answeredModelId,
        tokens: {
          ...NO_TOKENS_REPORTED,
          input: reportedTokenCount(usage.inputTokens),
          output: reportedTokenCount(usage.outputTokens),
        },
      },
      unitsConsumed: settlement.unitsConsumed,
      serviceTier: "standard",
      isByok,
      lane,
      rawUsageMicroUnits,
      traceId: metering.callId,
      idempotencyKey: `decision:${metering.callId}`,
    });
    if (recorded.status === "recorded" && lane !== "pool") {
      await incrementLaneCounter({
        tx,
        organizationId: metering.organizationId,
        userId: metering.userId,
        kind: lane === "fallback" ? "fallback_weekly" : "daily",
        microUnits: rawUsageMicroUnits,
      });
    }
    return recorded;
  });
  if (Result.isError(result)) {
    captureError(
      result.error,
      handlerErrorContext("decisions.recordDecisionUsage.result_error", {
        source: "usage.decision",
        organization_id: metering.organizationId,
        trace_id: metering.callId,
      }),
    );
  }
};
