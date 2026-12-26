import type { OrgAIConfig } from "@/api/lib/ai-config";

type EnteredKey = { apiKey?: string | null | undefined };

type KeptKeyIdOptions = {
  /** The key a save stores, if any. */
  apiKey: string | undefined;
  /** Absent or blank keeps the stored key. */
  entered: EnteredKey | null | undefined;
  /** The entry of the same provider stored before. */
  stored: { apiKeyId?: string | undefined } | null | undefined;
};

const keptKeyId = ({
  apiKey,
  entered,
  stored,
}: KeptKeyIdOptions): { apiKeyId?: string } => {
  const apiKeyId = stored?.apiKeyId;
  return apiKeyId === undefined ||
    apiKey === undefined ||
    entered?.apiKey?.trim()
    ? {}
    : { apiKeyId };
};

type WithKeptKeyIdsOptions = {
  /** The configuration a save stores. */
  orgConfig: OrgAIConfig;
  body: {
    providers: readonly (EnteredKey & { provider: string })[];
    decision?: EnteredKey | null | undefined;
  };
  /** The configuration stored before. */
  existingConfig: OrgAIConfig | undefined;
};

/**
 * A kept key keeps the id it was stored under; an entered one is stored
 * without. This release reads ids and creates none, so that the next one can
 * write them and still be rolled back.
 */
export const withKeptKeyIds = ({
  orgConfig,
  body,
  existingConfig,
}: WithKeptKeyIdsOptions): OrgAIConfig => {
  const { decision } = orgConfig;
  return {
    ...orgConfig,
    providers: orgConfig.providers.map((entry) => ({
      ...entry,
      ...keptKeyId({
        apiKey: entry.apiKey,
        entered: body.providers.find(
          ({ provider }) => provider === entry.provider,
        ),
        stored: existingConfig?.providers.find(
          ({ provider }) => provider === entry.provider,
        ),
      }),
    })),
    decision: decision && {
      ...decision,
      ...keptKeyId({
        apiKey: decision.apiKey,
        entered: body.decision,
        stored:
          existingConfig?.decision?.provider === decision.provider
            ? existingConfig.decision
            : null,
      }),
    },
  };
};
