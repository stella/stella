import { Result } from "better-result";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { BLIND_TEST_MODEL_TASK } from "@/api/lib/skill-blind-tests/contract";
import type { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";
import { formatModelRef } from "@/api/lib/tanstack-ai-models";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";

/** Where the models of a test come from. */
export type BlindTestModelSource = {
  admission: ModelDispatchAdmission;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  resolveTextModel: typeof resolveTanStackTextModel;
};

/** The model the settings lead to, or the one a selection asks for. */
export const resolveBlindTestModel = async (
  source: BlindTestModelSource,
  modelId?: string,
): Promise<ResolvedTanStackTextModel> =>
  await source.resolveTextModel({
    userId: source.admission.userId,
    dataClass: "customer",
    managedAIResidency: source.managedAIResidency,
    organizationId: source.organizationId,
    admission: source.admission,
    orgAIConfig: source.orgAIConfig,
    task: BLIND_TEST_MODEL_TASK,
    ...(modelId === undefined ? {} : { modelId }),
  });

/** `provider/model` as the model selection that asks for it by name. */
const selectionOf = (modelRef: string): string =>
  modelRef.replace("/", () => "::");

/** A model asked for by its name; null when the name does not lead to it. */
export const blindTestModelByName = async (
  source: BlindTestModelSource,
  modelRef: string,
): Promise<{ model: ResolvedTanStackTextModel; modelId: string } | null> => {
  const modelId = selectionOf(modelRef);
  const reached = await Result.tryPromise({
    try: async () => await resolveBlindTestModel(source, modelId),
    catch: (cause) => cause,
  });
  return Result.isOk(reached) && formatModelRef(reached.value) === modelRef
    ? { model: reached.value, modelId }
    : null;
};
