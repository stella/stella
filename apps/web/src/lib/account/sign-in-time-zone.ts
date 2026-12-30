import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { authClientReportsCode } from "@/lib/account/auth-code-report";
import { isDocumentEnding, isPageHeld } from "@/lib/account/page-document";
import { updateUserResource } from "@/lib/account/update-user";
import type { fetchSession } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { COMMON_TIMEZONES } from "@/lib/timezones";

export const saveSignInTimeZone = async (
  queryClient: QueryClient,
  session: NonNullable<Awaited<ReturnType<typeof fetchSession>>>,
) => {
  const timezoneId = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const known: readonly string[] = COMMON_TIMEZONES;
  const current = queryClient.getQueryData(sessionOptions.queryKey);
  const organizationId = session.session.activeOrganizationId;
  if (
    !organizationId ||
    current?.session.id !== session.session.id ||
    current.user.id !== session.user.id ||
    current.session.activeOrganizationId !== organizationId ||
    current.user.timezoneId !== "UTC" ||
    isPageHeld() ||
    isDocumentEnding() ||
    timezoneId === current.user.timezoneId ||
    !known.includes(timezoneId)
  ) {
    return Result.ok();
  }

  const updated = await updateUserResource({
    queryClient,
    input: { timezoneId },
    owner: { userId: session.user.id, organizationId },
  });
  return updated.mapError((error) => ({
    cause: error,
    reported: authClientReportsCode(error),
  }));
};
