import * as v from "valibot";

export const providerKeySchema = {
  AI_CONFIG_ENCRYPTION_KEY: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^[0-9a-f]{64}$/iu, "Expected a 64-character hex key"),
    ),
  ),
  AI_CONFIG_WRITE_KEY: v.optional(
    v.picklist(["content", "provider"]),
    "content",
  ),
};

export const providerSettingsSchema = v.object(providerKeySchema);
export type ProviderKeySettings = v.InferOutput<typeof providerSettingsSchema>;

export const providerKeyViolation = (
  settings: ProviderKeySettings,
  contentKey: string | undefined,
): string | null => {
  const hex = settings.AI_CONFIG_ENCRYPTION_KEY;
  if (settings.AI_CONFIG_WRITE_KEY === "provider" && !hex) {
    return "Provider writes require AI_CONFIG_ENCRYPTION_KEY";
  }
  if (hex && hex.toLowerCase() === contentKey?.toLowerCase()) {
    return "AI_CONFIG_ENCRYPTION_KEY must be independent of CONTENT_ENCRYPTION_KEY";
  }
  return null;
};
