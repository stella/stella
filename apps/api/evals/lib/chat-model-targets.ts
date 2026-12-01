import { panic, Result } from "better-result";

import type { ModelTask } from "@stll/ai-catalog";

import { NO_ORGANIZATION_MODEL_DISPATCH } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";

import type { EvalModelTarget } from "./harness";
import { resolveModelTargets } from "./org-model-targets";

type ResolveChatModelTargetsOptions = {
  specs: readonly string[];
  task: ModelTask;
};

/**
 * Turns the model names from `--models` into model adapters an eval can call
 * directly, for evals that run the conversation with `chat()` themselves.
 * Builds on `resolveModelTargets`, so every eval accepts the same names and
 * reads the same provider keys from `.env`. A name that does not resolve
 * becomes an error target, so the other models still run.
 */
export const resolveChatModelTargets = async ({
  specs,
  task,
}: ResolveChatModelTargetsOptions): Promise<
  EvalModelTarget<ResolvedTanStackTextModel>[]
> => {
  const { resolveTanStackTextModel } =
    await import("@/api/lib/tanstack-ai-generate");
  return await Promise.all(
    resolveModelTargets(specs).map(
      async (target): Promise<EvalModelTarget<ResolvedTanStackTextModel>> => {
        switch (target.type) {
          case "resolution-error":
            return target;
          case "resolved": {
            const model = await Result.tryPromise({
              try: async () =>
                await resolveTanStackTextModel({
                  userId: null,
                  modelId: target.model.modelId,
                  orgAIConfig: target.model.orgAIConfig,
                  dataClass: "customer",
                  managedAIResidency: "eu",
                  task,
                  organizationId: null,
                  admission: NO_ORGANIZATION_MODEL_DISPATCH,
                }),
              catch: (error) =>
                error instanceof Error ? error.message : String(error),
            });
            return Result.isError(model)
              ? {
                  type: "resolution-error",
                  id: target.id,
                  message: model.error,
                }
              : { type: "resolved", id: target.id, model: model.value };
          }
          default:
            target satisfies never;
            return panic(`Unhandled model target: ${String(target)}`);
        }
      },
    ),
  );
};
