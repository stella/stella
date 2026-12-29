import { Result } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";

type DeepLSettings = {
  deeplApiKeyEncrypted: Buffer | null;
  deeplApiKeyIv: Buffer | null;
};

export const readDeepLCredential = async (
  organizationId: SafeId<"organization">,
  settings: DeepLSettings | null | undefined,
) => {
  const ciphertext = settings?.deeplApiKeyEncrypted;
  const iv = settings?.deeplApiKeyIv;
  if (!ciphertext || !iv) {
    return Result.ok(null);
  }
  return await Result.tryPromise({
    try: async () => {
      const key = await decryptContent(organizationId, ciphertext, iv);
      return key.trim() === "" ? null : key;
    },
    catch: (cause) => cause,
  });
};

export const hasReadableTranslationKey = async (
  organizationId: SafeId<"organization">,
  settings: DeepLSettings | null | undefined,
) =>
  (await readDeepLCredential(organizationId, settings)).unwrapOr(null) !== null;
