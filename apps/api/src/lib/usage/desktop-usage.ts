import { EventSchema } from "@ag-ui/core/schemas";
import { EventType } from "@tanstack/ai";
import type { StreamChunk, TokenUsage } from "@tanstack/ai";
import { Result } from "better-result";

import { detached } from "@/api/lib/analytics/capture";
import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { tokenUsageFromTerminalChunk } from "@/api/lib/tanstack-ai-usage";
import { isRecord } from "@/api/lib/type-guards";
import { recordUsageEvent } from "@/api/lib/usage/usage-ledger";
import { adapterTokenCounts } from "@/api/lib/usage/usage-model-call";

const desktopUsageFailure = failureSink({
  event: "usage.desktop",
  expected: [],
});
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
      observeFailure(result.error, { sink: desktopUsageFailure });
    }
  }, "usage.desktop");
};

const isTerminal = (
  chunk: unknown,
): chunk is Extract<StreamChunk, { type: EventType.RUN_FINISHED }> =>
  isRecord(chunk) &&
  chunk["type"] === EventType.RUN_FINISHED &&
  EventSchema.safeParse(chunk).success;

export const desktopUsageFromMessage = (message: unknown) =>
  isRecord(message) &&
  message["type"] === "run.event" &&
  isTerminal(message["chunk"]) &&
  message["chunk"].outcome === undefined
    ? tokenUsageFromTerminalChunk(message["chunk"])
    : undefined;
