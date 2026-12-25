import { Result } from "better-result";
import * as v from "valibot";

import { sessionFetch } from "@/lib/account/session-fetch";
import { browserApiRootUrl } from "@/lib/api-url";

const devOtpSchema = v.object({ otp: v.string() });

/**
 * Reads the email-OTP the dev API mirrors for an address so the
 * sign-in flow can prefill the code instead of making you copy it by hand. The
 * mirror endpoint only exists in dev, so this resolves to `null` in production
 * (and the fetch is tree-shaken out) and whenever no mirrored code is waiting.
 */
export const fetchDevOtp = async (email: string): Promise<string | null> => {
  if (!import.meta.env.DEV) {
    return null;
  }

  const result = await Result.tryPromise(async () => {
    const url = browserApiRootUrl("/dev-public/last-otp");
    const query = new URLSearchParams({ email });
    const response = await sessionFetch(`${url}?${query}`, {
      timeoutMs: 3000,
    });
    if (!response.ok) {
      return null;
    }
    const parsed = v.safeParse(devOtpSchema, await response.json());
    return parsed.success ? parsed.output.otp : null;
  });

  return Result.isOk(result) ? result.value : null;
};
