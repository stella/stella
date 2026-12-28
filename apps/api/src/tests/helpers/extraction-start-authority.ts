import { spyOn } from "bun:test";

import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import * as memberAuthority from "@/api/lib/db/member-authority";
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
  lawSuggestions: "off",
} satisfies OrgSettingsForAuth;

/** Asks the real question; only what the database says about the person is set. */
const authorizeAs =
  (mayChangeMatter: boolean): AuthorizeExtractionStart =>
  async (options) => {
    const permission = spyOn(
      memberAuthority,
      "hasCurrentActiveWorkspaceMemberPermission",
    ).mockResolvedValue(mayChangeMatter);
    try {
      return await authorizeExtractionStart({
        ...options,
        db: scopedDbDouble(
          async (work: (tx: unknown) => Promise<unknown>) =>
            await work(transactionDouble({})),
        ),
        getOrgAISettings: async () =>
          await Promise.resolve(extractionOrgSettings),
      });
    } finally {
      permission.mockRestore();
    }
  };

/** Allows every start: for tests of what comes after the question. */
export const allowExtractionStart = authorizeAs(true);

/** Refuses every start, as for a person who may not change the matter. */
export const refuseExtractionStart = authorizeAs(false);

export const testExtractionStartAuthority = async ({
  serviceTier = "standard",
  ...identity
}: Pick<
  Parameters<AuthorizeExtractionStart>[0],
  "organizationId" | "userId" | "workspaceId"
> & {
  serviceTier?: Parameters<AuthorizeExtractionStart>[0]["serviceTier"];
}): Promise<ExtractionStartAuthority> => {
  const allowed = await allowExtractionStart({
    ...identity,
    serviceTier,
    db: scopedDbDouble(async () => await Promise.resolve(undefined)),
    getOrgAISettings: async () => await Promise.resolve(extractionOrgSettings),
  });
  return allowed.unwrap();
};
