import { usePendingCache } from "@/components/pending-cache";
import {
  ToolsCataloguePageColumn,
  ToolsCataloguePending,
} from "@/features/knowledge/views/tools/tools-catalogue-view.pending";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The Tools page while its list loads: a placeholder of the page's
 *  geometry, which does not scroll, with the add action where the cached
 *  role may create skills. */
export const ToolsPending = framePendingView(() => {
  const cache = usePendingCache();
  return (
    <ToolsCataloguePageColumn>
      <ToolsCataloguePending
        addAction={
          cache !== null && cachedRoleGrants(cache, { agentSkill: ["create"] })
            ? "addCustom"
            : null
        }
      />
    </ToolsCataloguePageColumn>
  );
});
