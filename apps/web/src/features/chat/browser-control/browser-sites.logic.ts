import type { BrowserSiteGrant } from "@/features/chat/browser-control/browser-site-grants";
import type {
  BrowserSiteNote,
  NotedBrowserSite,
} from "@/features/chat/browser-control/browser-site-notes";
import type { QueryView } from "@/lib/query-view.logic";

/**
 * One website chat's browser works on for the member: its standing approval,
 * when they gave one, and the research notes the agent keeps about how it
 * works. Either may exist without the other.
 */
export type BrowserSite = {
  origin: string;
  grant: BrowserSiteGrant | null;
  notes: readonly BrowserSiteNote[];
};

type BrowserSitesOptions = {
  grants: QueryView<{ grants: readonly BrowserSiteGrant[] }, Error>;
  notes: QueryView<{ sites: readonly NotedBrowserSite[] }, Error>;
};

/** The member's websites, as far as their approvals and notes are read. */
export const browserSites = ({
  grants,
  notes,
}: BrowserSitesOptions): readonly BrowserSite[] => {
  const sites = new Map<string, BrowserSite>();
  for (const grant of grants.type === "items" ? grants.items.grants : []) {
    sites.set(grant.origin, { origin: grant.origin, grant, notes: [] });
  }
  for (const site of notes.type === "items" ? notes.items.sites : []) {
    sites.set(site.origin, {
      origin: site.origin,
      grant: sites.get(site.origin)?.grant ?? null,
      notes: site.notes,
    });
  }
  return [...sites.values()].toSorted((a, b) => (a.origin < b.origin ? -1 : 1));
};
