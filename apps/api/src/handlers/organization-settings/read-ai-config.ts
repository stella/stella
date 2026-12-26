import { Result } from "better-result";

import { aiConfigRevision } from "@/api/handlers/organization-settings/ai-config-revision";
import { lawSuggestionsUsedToday } from "@/api/lib/agent-skills/law-suggestions";
import type { DataRegion, OrgAIConfig } from "@/api/lib/ai-config";
import { decryptAIConfig } from "@/api/lib/ai-config-crypto";
import {
  type AzureFoundryDeploymentsResponse,
  decisionModelResponse,
  type OpenAICompatibleModelsResponse,
  providerKeyResponse,
  providerResponseExtras,
  providerResponseRegion,
  storedAIConfigUnreadableError,
} from "@/api/lib/ai-config-response";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { hasTanStackInstanceProvider } from "@/api/lib/tanstack-ai-models";
import {
  hasCustomerDecisionModel,
  hasInstanceDecisionModel,
} from "@/api/lib/workflow/decisions/decision-model";

import { resolveAIConfigDefaults } from "./ai-config-defaults";

type AIConfigResult = {
  /** Names the configuration this read answers with; a save hands it back. */
  revision: string;
  /**
   * Whether the backend has any platform-provisioned AI keys
   * (env-configured fallback). When false and `configured` is
   * also false, the org must supply their own key before AI
   * features will work.
   */
  instanceProvisioned: boolean;
  /**
   * Whether the instance carries a decision model of its own. When false and
   * the org configured none, typed decisions come back undecided and every
   * caller takes its generative or rule-based path.
   */
  decisionInstanceProvisioned: boolean;
  /**
   * Whether Anchor Verification asks the decision model for verdicts
   * (`enabled`), and whether it can: the org has a decision model of its
   * own, or runs on the instance's models and the instance has one
   * (`available`). Only an available model can be turned on.
   */
  verificationDecisionModel: { enabled: boolean; available: boolean };
  /**
   * Whether skills get suggested wording when a cited provision changes
   * (`enabled`), and whether they can: only with the organization's own AI
   * key (`available`). `usedUpToday` is the day's limit once it is reached.
   */
  lawSuggestions: {
    enabled: boolean;
    available: boolean;
    usedUpToday: number | null;
  };
} & ReturnType<typeof resolveAIConfigDefaults> &
  (
    | { configured: false }
    | {
        configured: true;
        providers: {
          provider: OrgAIConfig["providers"][number]["provider"];
          apiKeyMasked?: string | undefined;
          apiKeyId?: string | undefined;
          anthropicWorkspaceId?: string | undefined;
          endpoint?: string | undefined;
          deployments?: AzureFoundryDeploymentsResponse | undefined;
          openAICompatibleModels?: OpenAICompatibleModelsResponse | undefined;
          region: DataRegion;
        }[];
        overrideModels: OrgAIConfig["overrideModels"];
        decision: ReturnType<typeof decisionModelResponse>;
      }
  );

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
} satisfies HandlerConfig;

/**
 * Read the org's AI config. Returns provider, region, and
 * override roles. Credentials are returned only as masked identifiers.
 */
const readAIConfig = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const { row, usedUpToday } = yield* Result.await(
      safeDb(async (tx) => {
        const stored = await tx.query.organizationSettings.findFirst({
          where: {
            organizationId: {
              eq: session.activeOrganizationId,
            },
          },
          columns: {
            aiConfigEncrypted: true,
            aiConfigIv: true,
            verificationDecisionModelEnabled: true,
            lawSuggestionsEnabledAt: true,
          },
        });
        return {
          row: stored,
          usedUpToday: stored?.lawSuggestionsEnabledAt
            ? await lawSuggestionsUsedToday(tx, {
                organizationId: session.activeOrganizationId,
                now: new Date(),
              })
            : null,
        };
      }),
    );

    const ciphertext = row?.aiConfigEncrypted;
    const iv = row?.aiConfigIv;
    const revision = aiConfigRevision(iv);
    const instanceProvisioned = hasTanStackInstanceProvider();
    const decisionInstanceProvisioned = hasInstanceDecisionModel("customer");
    const verificationEnabled = row?.verificationDecisionModelEnabled ?? false;
    const lawSuggestionsEnabled =
      row !== undefined && row.lawSuggestionsEnabledAt !== null;

    let result: AIConfigResult = {
      ...resolveAIConfigDefaults([]),
      revision,
      configured: false,
      instanceProvisioned,
      decisionInstanceProvisioned,
      verificationDecisionModel: {
        enabled: verificationEnabled,
        available: hasCustomerDecisionModel(null),
      },
      lawSuggestions: {
        enabled: lawSuggestionsEnabled,
        available: false,
        usedUpToday,
      },
    };

    if (ciphertext || iv) {
      const decryptResult = await decryptAIConfig(
        session.activeOrganizationId,
        ciphertext,
        iv,
      );

      if (decryptResult.isErr()) {
        // Reporting the default here would present a stored-but-unreadable
        // config as an unconfigured org and invite re-entry of the key.
        return Result.err(storedAIConfigUnreadableError());
      }

      const aiConfig = decryptResult.value;
      result = {
        ...resolveAIConfigDefaults(
          aiConfig.providers.map(({ provider }) => provider),
        ),
        revision,
        configured: true,
        providers: aiConfig.providers.map((providerConfig) => ({
          provider: providerConfig.provider,
          ...providerKeyResponse(providerConfig),
          region: providerResponseRegion(providerConfig),
          ...providerResponseExtras(providerConfig),
        })),
        overrideModels: aiConfig.overrideModels,
        decision: decisionModelResponse(aiConfig.decision),
        instanceProvisioned,
        decisionInstanceProvisioned,
        verificationDecisionModel: {
          enabled: verificationEnabled,
          available: hasCustomerDecisionModel(aiConfig),
        },
        lawSuggestions: {
          enabled: lawSuggestionsEnabled,
          available: true,
          usedUpToday,
        },
      };
    }

    return Result.ok(result);
  },
);

export default readAIConfig;
