import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import type { ExtractionStartAuthority } from "@/api/lib/workflow/extraction-start-authority";
import {
  scopedDbDouble,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";

type AuthorizeExtractionStart = typeof authorizeExtractionStart;

/** An organization with a model for the task every extraction runs on. */
export const extractionOrgSettings = {
  orgAIConfig: {
    providers: [{ provider: "openai", apiKey: "test-openai-org-key" }],
    overrideModels: { pdf: { provider: "openai", modelId: "gpt-5.4" } },
    decision: null,
  },
  orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
  promptCachingEnabled: false,
  managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
  desktopAIActions: "off",
} satisfies OrgSettingsForAuth;

const authorizeAs =
  (mayChangeMatter: boolean): AuthorizeExtractionStart =>
  async (options) =>
    await authorizeExtractionStart(
      {
        ...options,
        db: scopedDbDouble(
          async (work: (tx: unknown) => Promise<unknown>) =>
            await work(transactionDouble({})),
        ),
        getOrgAISettings: async () =>
          await Promise.resolve(extractionOrgSettings),
      },
      { mayChangeMatter: async () => await Promise.resolve(mayChangeMatter) },
    );

/** Allows every start: for tests of what comes after the question. */
export const allowExtractionStart = authorizeAs(true);

/** Refuses every start, as for a person who may not change the matter. */
export const refuseExtractionStart = authorizeAs(false);

export const testExtractionStartAuthority = async ({
  serviceTier = "standard",
  ...identity
}: Pick<ExtractionStartAuthority, "organizationId" | "userId" | "workspaceId"> &
  Partial<
    Pick<ExtractionStartAuthority, "serviceTier">
  >): Promise<ExtractionStartAuthority> => {
  const allowed = await allowExtractionStart({
    ...identity,
    serviceTier,
    db: scopedDbDouble(async () => await Promise.resolve(undefined)),
    getOrgAISettings: async () => await Promise.resolve(extractionOrgSettings),
  });
  return allowed.unwrap();
};
