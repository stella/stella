import { queryOptions } from "@tanstack/react-query";

import { rootKeys } from "@/lib/account/auth-query-keys.logic";
import { STALE_TIME } from "@/lib/consts";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export { rootKeys };

// Public SSR shortcut readers share the typed key without loading auth modules.
export const sessionOptions = resourceQueryOptions(
  queryOptions({
    retry: false,
    queryKey: rootKeys.session,
    queryFn: async ({ client }) => {
      const { readPageSession } = await import("@/lib/auth-queries");
      return await readPageSession(client);
    },
    staleTime: STALE_TIME.FIVE.MINUTES,
  }),
  // No resource event refreshes the session: tabs tell each other when it
  // changed, and each reads it again.
  { type: "independent" },
);
