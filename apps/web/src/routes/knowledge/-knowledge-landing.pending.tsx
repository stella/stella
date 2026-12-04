import { useSyncExternalStore } from "react";

import { useSearch } from "@tanstack/react-router";

import { usePendingCache } from "@/components/pending-cache";
import { env } from "@/env";
import { IntelligenceLibraryPendingView } from "@/features/knowledge/views/intelligence-library.pending";
import {
  creatableLibraryKinds,
  libraryCreateGrants,
  libraryKindsForSections,
} from "@/lib/knowledge/intelligence-library.logic";
import {
  keptLandingSections,
  memberLandingSections,
  pendingKnowledgeAudience,
} from "@/lib/knowledge/landing-sections.logic";
import type { KnowledgeSection } from "@/lib/knowledge/navigation";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { libraryAddress } from "@/routes/knowledge/-knowledge-landing-search.logic";
import { useConfigStore } from "@/stores/config-store";

const subscribeToConfig = (onChange: () => void) =>
  useConfigStore.subscribe(onChange);
const readKeptLanding = () => useConfigStore.getState().knowledgeLanding;
const notReadYet = () => null;

/**
 * The sections a member's landing last showed in this browser, once the
 * page can read it: never during the server's paint or the hydration pass
 * (the server has no browser storage), so the first paint claims no cards
 * it might take back.
 */
const useKeptLanding = (): string[] | null =>
  useSyncExternalStore(subscribeToConfig, readKeptLanding, notReadYet);

/**
 * The Knowledge landing while it loads. A member's cards are the ones this
 * browser's landing last showed, or, on a page that has read the role, the
 * ones the role opens. Where neither is known, and for a visitor without an
 * account (whose cards depend on reads the view cannot make), the grid stays
 * empty rather than guess.
 */
export const KnowledgeLandingPending = framePendingView(() => {
  const cache = usePendingCache();
  const kept = useKeptLanding();
  const audience = pendingKnowledgeAudience(cache);
  const tab = useSearch({
    strict: false,
    select: (search) => libraryAddress(search).tab,
  });
  const sortKey = useSearch({
    strict: false,
    select: (search) => libraryAddress(search).sort.key,
  });
  const sortDesc = useSearch({
    strict: false,
    select: (search) => libraryAddress(search).sort.desc,
  });
  let sections: readonly KnowledgeSection[] | null = null;
  if (audience === "member") {
    if (kept !== null) {
      sections = keptLandingSections(kept);
    } else if (cache !== null) {
      sections = memberLandingSections({
        styleSetsGranted: cachedRoleGrants(cache, { styleSet: ["use"] }),
        workflowsEnabled: env.VITE_WORKFLOWS_ENABLED,
      });
    }
  }
  // The role is read from the session the cache already holds, so the New
  // menu is drawn for exactly the members the page draws it for.
  // While which sections show is unknown, no kind is drawn.
  const kinds = sections === null ? [] : libraryKindsForSections(sections);
  const createGranted = libraryCreateGrants(
    (permissions) => cache !== null && cachedRoleGrants(cache, permissions),
  );
  return (
    <IntelligenceLibraryPendingView
      canCreate={creatableLibraryKinds(kinds, createGranted).length > 0}
      kinds={kinds}
      sort={{ key: sortKey, desc: sortDesc }}
      tab={tab}
    />
  );
});
