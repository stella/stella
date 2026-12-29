import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { decryptContent } from "@/api/lib/content-encryption";
import { resolveDeepLBaseUrl } from "@/api/lib/deepl/deepl";

import { SAVED_SERVICE_KEY_MASK } from "./service-key-mask";

const FREE_BASE_URL = "https://api-free.deepl.com";

type DeepLConfig =
  | { configured: false }
  | {
      configured: true;
      apiKeyMasked: string;
      tier: "free" | "pro";
    };

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
} satisfies HandlerConfig;

/**
 * Admin-only view of the org's DeepL key: saved-key indicator and tier.
 * Mirrors the read-ai-config split so anything that leaks bytes
 * of the secret is gated by organizationSettings:update.
 */
const readDeepLConfig = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const row = yield* Result.await(
      safeDb((tx) =>
        tx.query.organizationSettings.findFirst({
          where: {
            organizationId: { eq: session.activeOrganizationId },
          },
          columns: {
            deeplApiKeyEncrypted: true,
            deeplApiKeyIv: true,
          },
        }),
      ),
    );

    const ciphertext = row?.deeplApiKeyEncrypted;
    const iv = row?.deeplApiKeyIv;
    if (!ciphertext || !iv) {
      return Result.ok<DeepLConfig>({ configured: false });
    }

    const apiKey = await decryptContent(
      session.activeOrganizationId,
      ciphertext,
      iv,
    );

    return Result.ok<DeepLConfig>({
      configured: true,
      apiKeyMasked: SAVED_SERVICE_KEY_MASK,
      tier: resolveDeepLBaseUrl(apiKey) === FREE_BASE_URL ? "free" : "pro",
    });
  },
);

export default readDeepLConfig;
