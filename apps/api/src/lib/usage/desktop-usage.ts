import type { TokenUsage } from "@tanstack/ai";
import { Result } from "better-result";

import { captureError, detached } from "@/api/lib/analytics/capture";
import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { recordUsageEvent } from "@/api/lib/usage/usage-ledger";
import {
  adapterTokenCounts,
  MODEL_ID_PATTERN,
} from "@/api/lib/usage/usage-model-call";

type DesktopUsage = {
  metering: AIUsageMetering;
  modelTask: Parameters<typeof recordUsageEvent>[0]["modelTask"];
  runId: string;
  model: string;
  answeredModelId?: string;
  traceId: string;
  usage?: TokenUsage | undefined;
};

/** A completed run uses the member's subscription. Its run id survives delivery retries. */
export const recordDesktopUsage = ({
  metering,
  modelTask,
  runId,
  model,
  answeredModelId,
  traceId,
  usage,
}: DesktopUsage) => {
  if (!MODEL_ID_PATTERN.test(model)) {
    return;
  }
  detached(async () => {
    const result = await metering.safeDb(
      async (tx) =>
        await recordUsageEvent({
          tx,
          organizationId: metering.organizationId,
          userId: metering.userId,
          workspaceId:
            typeof metering.workspaceId === "string"
              ? metering.workspaceId
              : null,
          actionType: metering.actionType,
          modelTask,
          modelCall: {
            provider: "desktop",
            requestedModelId: model,
            answeredModelId,
            tokens: adapterTokenCounts({
              input: usage?.promptTokens,
              output: usage?.completionTokens,
              cacheRead: usage?.promptTokensDetails?.cachedTokens,
              cacheWrite: usage?.promptTokensDetails?.cacheWriteTokens,
              reasoning: usage?.completionTokensDetails?.reasoningTokens,
            }),
          },
          isByok: false,
          unitsConsumed: 0,
          rawUsageMicroUnits: null,
          serviceTier: metering.serviceTier,
          traceId,
          idempotencyKey: `desktop:${runId}`,
        }),
    );
    if (Result.isError(result)) {
      captureError(
        result.error,
        handlerErrorContext("usage.desktop", {
          source: "usage.desktop",
          trace_id: traceId,
        }),
      );
    }
  }, "usage.desktop");
};
