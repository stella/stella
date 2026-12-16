import { Result } from "better-result";

import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { isPublicLawEnabled } from "@/lib/public-law-launch";

type OpenPublicLawLinkOptions<Resolved> = {
  /** What the link names, or null when nothing answers to it. */
  resolve: () => Promise<Resolved | null> | Resolved | null;
  open: (resolved: Resolved) => Promise<void> | void;
};

/**
 * Follow a chat link to a public-law record (a decision, a statute). The
 * surface is gated, a link naming nothing is a failed action, and every
 * failure reaches the reader as a toast and analytics as an error.
 */
export const openPublicLawLink = async <Resolved>({
  open,
  resolve,
}: OpenPublicLawLinkOptions<Resolved>) => {
  const t = getCoreTranslator();
  if (!isPublicLawEnabled()) {
    stellaToast.add({ title: t("common.comingSoon"), type: "neutral" });
    return;
  }

  const result = await Result.tryPromise(async () => {
    const resolved = await resolve();
    if (resolved === null) {
      return false;
    }
    await open(resolved);
    return true;
  });

  if (Result.isError(result)) {
    getAnalytics().captureError(result.error.cause, {
      fingerprintKey: "openPublicLawLink:cause",
      scope: { type: "handler", handlerId: "openPublicLawLink:cause" },
    });
    notifyUserError(result.error.cause, t("errors.actionFailed"));
    return;
  }

  if (!result.value) {
    notifyUserProblem("public-law-open", t("errors.actionFailed"));
  }
};
