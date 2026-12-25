import { useMutation, useQueryClient } from "@tanstack/react-query";

import { installCatalogueEntry } from "@/lib/catalogue-install";
import { detached } from "@/lib/detached";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { CatalogueDisplayEntry } from "@/lib/knowledge/catalogue-types";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import {
  agentSkillsQueryRoot,
  mcpQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { resourceMutation } from "@/lib/workspace-realtime";

/**
 * Installs a catalogue entry by routing to the right backend mutation
 * per kind (see `installCatalogueEntry`), then invalidates the affected
 * caches so the catalogue, MCP, and skills views refresh.
 */
export const useInstallEntry = (organizationId: string) => {
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit();

  return useMutation({
    mutationFn: resourceMutation({
      mutation: "installCatalogueEntry",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (entry: CatalogueDisplayEntry) =>
        await submit.run({
          operation: "catalogue.install",
          body: { kind: entry.kind, slug: entry.slug },
          send: async (_body, replay) =>
            await installCatalogueEntry(entry, replay),
        }),
    }),
    onSuccess: () => {
      detached(
        queryClient.invalidateQueries({
          queryKey: catalogueKeys.all(organizationId),
        }),
        "use-install-entry.invalidate",
      );
      detached(
        queryClient.invalidateQueries({ queryKey: mcpQueryRoot() }),
        "use-install-entry.invalidate",
      );
      detached(
        queryClient.invalidateQueries({ queryKey: agentSkillsQueryRoot() }),
        "use-install-entry.invalidate",
      );
    },
  });
};
