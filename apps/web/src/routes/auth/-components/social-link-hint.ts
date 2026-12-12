import { Result } from "better-result";
import * as v from "valibot";

import { socialProviderSchema } from "@/components/auth/access-reset.logic";
import { SOCIAL_LINK_HINT_PATH } from "@/lib/account/auth-code-report";
import { toAuthClientError } from "@/lib/errors/auth";

const hintSchema = v.object({
  method: v.nullable(socialProviderSchema),
  provider: v.nullable(socialProviderSchema),
});
export const NO_SOCIAL_LINK_HINT = { method: null, provider: null };

/**
 * Consumes the single-use hint behind a refused social sign-in. The hint only
 * tailors the recovery copy, so a failed read is reported and the email proof
 * continues without it.
 */
export const loadSocialLinkHint = async (
  captureError: (error: unknown) => void,
) => {
  const response = await Result.tryPromise(async () => {
    const { authClient } = await import("@/lib/auth-client");
    return await authClient.$fetch(SOCIAL_LINK_HINT_PATH, {
      method: "POST",
      // An explicit JSON body fixes the content type before fetch plugins
      // that append to the body run.
      body: {},
    });
  });
  const hint = response.andThen(({ data, error }) =>
    error ? Result.err(toAuthClientError(error)) : Result.ok(data),
  );
  if (Result.isError(hint)) {
    captureError(hint.error);
    return NO_SOCIAL_LINK_HINT;
  }
  const parsed = v.safeParse(hintSchema, hint.value);
  return parsed.success ? parsed.output : NO_SOCIAL_LINK_HINT;
};
