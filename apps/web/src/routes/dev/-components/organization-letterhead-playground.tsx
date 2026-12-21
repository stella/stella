import { useState } from "react";

import { QueryClientProvider } from "@tanstack/react-query";

import type { WebApiRoutes } from "@/lib/api-contract";
import { roleOptions } from "@/lib/auth-queries";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { createAppQueryClient } from "@/lib/react-query";
import { letterheadOptions } from "@/queries/organization-settings";
import { OrganizationLetterheadCard } from "@/routes/_protected.settings/organization/-components/organization/letterhead-card";

type LetterheadStatus =
  WebApiRoutes["organization-settings"]["letterhead"]["get"]["response"][200];

const owner = {
  id: "fixture-letterhead-owner",
  email: "owner@example.test",
  image: null,
  name: "Owner",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies Omit<AuthenticatedUser, "activeOrganizationId">;

const states = [
  { configured: false, revision: "fixture-empty" },
  { configured: true, revision: "fixture-configured" },
] as const satisfies readonly LetterheadStatus[];

export const OrganizationLetterheadPlayground = () => {
  const [client] = useState(() => {
    const queryClient = createAppQueryClient();
    queryClient.setDefaultOptions({
      queries: {
        enabled: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: false,
        gcTime: Infinity,
      },
    });
    queryClient.setQueryData(roleOptions.queryKey, "owner");
    for (const status of states) {
      queryClient.setQueryData(
        letterheadOptions({
          organizationId: status.revision,
          userId: owner.id,
        }).queryKey,
        status,
      );
    }
    return queryClient;
  });

  // Render both settings states without letting a fixture open a file picker
  // or submit a change against the browser session.
  return (
    <QueryClientProvider client={client}>
      <div className="mx-auto flex max-w-3xl flex-col gap-8 p-6" inert>
        {states.map((status) => (
          <AuthenticatedUserProvider
            key={status.revision}
            user={{ ...owner, activeOrganizationId: status.revision }}
          >
            <OrganizationLetterheadCard />
          </AuthenticatedUserProvider>
        ))}
      </div>
    </QueryClientProvider>
  );
};
