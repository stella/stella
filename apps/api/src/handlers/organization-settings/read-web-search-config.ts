import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { webSearchDeployConfigFromEnv } from "@/api/lib/web-search/select-provider";

import { SAVED_SERVICE_KEY_MASK } from "./service-key-mask";

type WebSearchKeyState =
  | { configured: false; platformFallback: boolean }
  | { configured: true; apiKeyMasked: string; platformFallback: boolean };

type WebSearchKeysConfig = {
  search: WebSearchKeyState;
  fetch: WebSearchKeyState;
};

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
} satisfies HandlerConfig;

const buildKeyState = ({
  ciphertext,
  iv,
  platformFallback,
}: {
  ciphertext: Buffer | null | undefined;
  iv: Buffer | null | undefined;
  platformFallback: boolean;
}): WebSearchKeyState => {
  if (!ciphertext || !iv) {
    return { configured: false, platformFallback };
  }
  return {
    configured: true,
    apiKeyMasked: SAVED_SERVICE_KEY_MASK,
    platformFallback,
  };
};

/**
 * Admin-only view of the org's web-search BYOK keys: a saved-key indicator
 * per kind plus whether the deployment already provides a working
 * fallback (so the card can explain when adding a key is optional).
 */
const readWebSearchConfig = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const organizationId = session.activeOrganizationId;
    const row = yield* Result.await(
      safeDb((tx) =>
        tx.query.organizationSettings.findFirst({
          where: { organizationId: { eq: organizationId } },
          columns: {
            webSearchApiKeyEncrypted: true,
            webSearchApiKeyIv: true,
            urlFetchApiKeyEncrypted: true,
            urlFetchApiKeyIv: true,
          },
        }),
      ),
    );

    const deploy = webSearchDeployConfigFromEnv();
    // Tavily needs a key, so the platform fallback exists only when the
    // deploy supplied its own. Jina works keyless, so a fetch fallback
    // exists whenever the provider is selected.
    const searchPlatformFallback =
      deploy.featureEnabled &&
      deploy.searchProvider === "tavily" &&
      Boolean(deploy.platformSearchApiKey);
    const fetchPlatformFallback =
      deploy.featureEnabled && deploy.fetchProvider === "jina";

    const search = buildKeyState({
      ciphertext: row?.webSearchApiKeyEncrypted,
      iv: row?.webSearchApiKeyIv,
      platformFallback: searchPlatformFallback,
    });
    const fetch = buildKeyState({
      ciphertext: row?.urlFetchApiKeyEncrypted,
      iv: row?.urlFetchApiKeyIv,
      platformFallback: fetchPlatformFallback,
    });

    return Result.ok<WebSearchKeysConfig>({ search, fetch });
  },
);

export default readWebSearchConfig;
