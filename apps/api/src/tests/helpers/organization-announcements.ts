import {
  resourceSetUpdatedRealtimeEvent,
  type ResourceType,
} from "@stll/api-contract";

import type { SafeId } from "@/api/lib/branded-types";
import { subscribeUser } from "@/api/lib/sse";

type OpenTabOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * A member's open tab, which counts what its organization announces to it.
 * Hold it with `using`: a test that fails before it counts closes it too.
 */
export const openOrganizationTab = ({
  organizationId,
  userId,
}: OpenTabOptions) => {
  const tab = new AbortController();
  const events = subscribeUser({
    organizationId,
    holder: { id: `tab-${userId}`, kind: "session" },
    signal: tab.signal,
    userId,
  });
  let received: Promise<string> | undefined;
  return {
    [Symbol.dispose]: () => {
      tab.abort();
    },
    /** Closes the tab, then counts the announcements it received. */
    announcementsOf: async (resourceType: ResourceType) => {
      tab.abort();
      received ??= new Response(events).text();
      return (
        (await received).split(
          JSON.stringify(resourceSetUpdatedRealtimeEvent(resourceType)),
        ).length - 1
      );
    },
  };
};
