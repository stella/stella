import { useState } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type {
  InfiniteData,
  UseInfiniteQueryResult,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { compareByLocale } from "@stll/collation";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { toSearchQuery } from "@/components/collection-empty.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { IntelligenceLibraryView } from "@/features/knowledge/views/intelligence-library-view";
import type { LibraryKindStatus } from "@/features/knowledge/views/intelligence-library-view";
import { IntelligenceLibraryPendingView } from "@/features/knowledge/views/intelligence-library.pending";
import { libraryWorksOptions } from "@/features/library/library-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { useWorkflowsPreviewEnabled } from "@/hooks/use-workflows-preview";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { languagePickerLabel } from "@/i18n/language-picker-options.logic";
import { useMessageLocale } from "@/i18n/message-locale";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { localizeStarterSkill } from "@/lib/knowledge/built-in-skills";
import {
  buildLibraryView,
  nextLibrarySortOnTab,
} from "@/lib/knowledge/intelligence-library-view.logic";
import {
  creatableLibraryKinds,
  DEFAULT_LIBRARY_SORT,
  LIBRARY_KIND_CREATE_PERMISSION,
  libraryKindsForSections,
  librarySortFromSearch,
} from "@/lib/knowledge/intelligence-library.logic";
import type {
  LibraryEntry,
  LibraryKind,
  LibraryKindRead,
  LibrarySort,
  LibrarySortKey,
  LibraryTab,
} from "@/lib/knowledge/intelligence-library.logic";
import { memberLandingSections } from "@/lib/knowledge/landing-sections.logic";
import {
  libraryClausesOptions,
  libraryPlaybooksOptions,
  librarySkillsOptions,
  libraryStyleSetsOptions,
  libraryTemplatesOptions,
} from "@/lib/knowledge/library-queries";
import type { LibraryBatch } from "@/lib/knowledge/library-queries";
import { catalogueOptions } from "@/lib/knowledge/queries/catalogue";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { useConfigStore } from "@/stores/config-store";

const routeApi = getRouteApi("/knowledge/");

const BUILT_IN_STYLE_ID = "stella";

/** A kind's collection read, as the library reads its every batch. */
type LibraryRead<TItem> = UseInfiniteQueryResult<
  InfiniteData<LibraryBatch<TItem>>
>;

/**
 * What one kind's read came to, for the library's model, and what its group
 * says beyond its rows: a failure in place of rows, with its own retry, and
 * the next batch of a collection longer than one read.
 */
const libraryKindRead = <TItem,>(
  read: LibraryRead<TItem>,
  toEntry: (item: TItem) => LibraryEntry,
  /** Names the kind whose read failed. */
  failedMessage: string,
): { read: LibraryKindRead; status: LibraryKindStatus } => {
  const view = queryView(read);
  // The first read, a refresh or the next batch: any failure is the
  // group's to say, after whatever rows it still holds.
  const failed =
    view.type === "error" ||
    (view.type === "items" && view.refetchError !== undefined);
  const status: LibraryKindStatus = {
    failure: failed ? (
      <QueryViewFeedback
        message={failedMessage}
        // A failed next batch retries that batch, not the ones already in.
        onRetry={read.isFetchNextPageError ? read.fetchNextPage : undefined}
        view={view}
      />
    ) : null,
    loadingMore: read.isFetchingNextPage,
    onLoadMore: () => {
      detached(read.fetchNextPage(), "knowledge-landing.load-more");
    },
  };
  const items =
    view.type === "items"
      ? view.items.pages.flatMap((batch) => batch.items)
      : [];
  return {
    read: {
      entries: view.type === "items" ? items.map(toEntry) : [],
      complete: view.type === "items" && !read.hasNextPage,
      failed,
    },
    status,
  };
};

/** A member's Knowledge landing: the organization's library. */
export const MemberKnowledgeLanding = () => {
  const t = useTranslations();
  // Titles order by the reader's formatting locale; a clause's language is
  // named in the UI language.
  const formattingLocale = useFormattingLocale();
  const messageLocale = useMessageLocale();
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const workflowsEnabled = useWorkflowsPreviewEnabled();
  const styleSetsGranted = usePermissions({ styleSet: ["use"] });
  const sections = memberLandingSections({
    styleSetsGranted,
    workflowsEnabled,
  });
  const kinds = libraryKindsForSections(sections);
  // Each kind's create action follows its own section's create button.
  const createGranted = {
    skills: usePermissions(LIBRARY_KIND_CREATE_PERMISSION.skills),
    templates: usePermissions(LIBRARY_KIND_CREATE_PERMISSION.templates),
    styles: usePermissions(LIBRARY_KIND_CREATE_PERMISSION.styles),
    clauses: usePermissions(LIBRARY_KIND_CREATE_PERMISSION.clauses),
    playbooks: usePermissions(LIBRARY_KIND_CREATE_PERMISSION.playbooks),
  } satisfies Record<LibraryKind, boolean>;
  const creatableKinds = creatableLibraryKinds(kinds, createGranted);

  // The groups a cold load draws next time are the ones drawn now: keep the
  // sections in this browser.
  const rememberKnowledgeLanding = useConfigStore(
    (state) => state.rememberKnowledgeLanding,
  );
  const sectionKeys = sections.map((section) => section.key);
  const rememberSections = useLatestCallback(() => {
    rememberKnowledgeLanding(sectionKeys);
  });
  const sectionsKey = sectionKeys.join(",");
  useExternalSyncEffect(() => {
    rememberSections();
  }, [sectionsKey, rememberSections]);

  // A kind this member's library does not show (styles without the grant,
  // say, from a shared link) opens on All rather than an empty tab.
  const requestedTab = routeApi.useSearch({
    select: (search): LibraryTab => search.type ?? "all",
  });
  const tab: LibraryTab =
    requestedTab === "all" || kinds.includes(requestedTab)
      ? requestedTab
      : "all";
  // The order as this tab shows it, and the one the address keeps for every
  // tab, which a choice on this tab changes.
  const sort = routeApi.useSearch({
    select: (search): LibrarySort => librarySortFromSearch(search),
  });
  const keptSort = routeApi.useSearch({
    select: ({ by, desc }): LibrarySort => librarySortFromSearch({ by, desc }),
  });
  const navigate = routeApi.useNavigate();
  const [query, setQuery] = useState("");

  // Each kind's whole collection: the library counts, searches and orders
  // every item, not a first page.
  const skillsQuery = useInfiniteQuery(
    librarySkillsOptions(organizationId, userId),
  );
  const templatesQuery = useInfiniteQuery(
    libraryTemplatesOptions(organizationId),
  );
  const styleSetsQuery = useInfiniteQuery({
    ...libraryStyleSetsOptions(organizationId),
    enabled: styleSetsGranted,
  });
  const clausesQuery = useInfiniteQuery(libraryClausesOptions(organizationId));
  const playbooksQuery = useInfiniteQuery(
    libraryPlaybooksOptions(organizationId),
  );
  const worksView = queryView(useQuery(libraryWorksOptions(organizationId)));
  const catalogueView = queryView(
    useQuery(
      // The integrations row counts what the catalogue says is connected.
      resourceQueryOptions(catalogueOptions(organizationId, userId), {
        resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.MCP_CONNECTOR],
        scope: { type: "organization", organizationId, userId },
      }),
    ),
  );
  useQueryViewError(queryView(skillsQuery), "MemberKnowledgeLanding:skills");
  useQueryViewError(
    queryView(templatesQuery),
    "MemberKnowledgeLanding:templates",
  );
  useQueryViewError(
    queryView(styleSetsQuery),
    "MemberKnowledgeLanding:styleSets",
  );
  useQueryViewError(queryView(clausesQuery), "MemberKnowledgeLanding:clauses");
  useQueryViewError(
    queryView(playbooksQuery),
    "MemberKnowledgeLanding:playbooks",
  );
  useQueryViewError(catalogueView, "MemberKnowledgeLanding:catalogue");

  const loading =
    skillsQuery.status === "pending" ||
    templatesQuery.status === "pending" ||
    (styleSetsGranted && styleSetsQuery.status === "pending") ||
    clausesQuery.status === "pending" ||
    playbooksQuery.status === "pending";
  if (loading) {
    return (
      <IntelligenceLibraryPendingView
        canCreate={creatableKinds.length > 0}
        kinds={kinds}
        sort={sort}
        tab={tab}
      />
    );
  }
  const catalogue =
    catalogueView.type === "items" ? catalogueView.items : undefined;

  const skills = libraryKindRead(
    skillsQuery,
    (skill): LibraryEntry => {
      const localized = localizeStarterSkill(
        {
          description: skill.description,
          name: skill.name,
          slug: skill.slug,
        },
        t,
      );
      return {
        kind: "skills",
        id: skill.id,
        title: localized.name,
        description: localized.description,
        detail: null,
        updatedAt: skill.updatedAt,
        updatedBy: skill.updatedBy,
        usage: skill.usage,
        meta: null,
      };
    },
    t("knowledge.library.kinds.skills.loadFailed"),
  );
  const templates = libraryKindRead(
    templatesQuery,
    (template): LibraryEntry => {
      const described =
        template.whenToUse !== null && template.whenToUse !== "";
      return {
        kind: "templates",
        id: template.id,
        title: template.name,
        description: template.whenToUse,
        // Without a description, the line says what filling it involves.
        detail: t("templates.fieldCount", { count: template.fieldCount }),
        updatedAt: template.updatedAt,
        updatedBy: template.updatedBy,
        usage: template.usage,
        meta: described ? { type: "fields", count: template.fieldCount } : null,
      };
    },
    t("knowledge.library.kinds.templates.loadFailed"),
  );
  const styles = libraryKindRead(
    styleSetsQuery,
    (item): LibraryEntry => {
      switch (item.type) {
        case "built-in": {
          return {
            kind: "styles",
            id: BUILT_IN_STYLE_ID,
            title: t("styleSets.stellaStyle"),
            description: t("styleSets.stellaDescription"),
            detail: null,
            updatedAt: null,
            updatedBy: null,
            usage: item.usage,
            meta: { type: "default" },
            builtIn: true,
          };
        }
        case "saved": {
          // A style set carries no description: its row is its name alone.
          return {
            kind: "styles",
            id: item.styleSet.id,
            title: item.styleSet.name,
            description: null,
            detail: null,
            updatedAt: item.styleSet.updatedAt,
            updatedBy: item.styleSet.updatedBy,
            usage: item.styleSet.usage,
            meta: null,
          };
        }
        default: {
          item satisfies never;
          return panic(`Unhandled library style set: ${String(item)}`);
        }
      }
    },
    t("knowledge.library.kinds.styles.loadFailed"),
  );
  const clauses = libraryKindRead(
    clausesQuery,
    (clause): LibraryEntry => ({
      kind: "clauses",
      id: clause.id,
      title: clause.title,
      description: clause.description,
      detail:
        clause.language === null
          ? null
          : languagePickerLabel(clause.language, messageLocale),
      updatedAt: clause.updatedAt,
      updatedBy: clause.updatedBy,
      // No server event marks a clause as used.
      usage: null,
      meta: null,
    }),
    t("knowledge.library.kinds.clauses.loadFailed"),
  );
  const playbooks = libraryKindRead(
    playbooksQuery,
    (playbook): LibraryEntry => ({
      kind: "playbooks",
      id: playbook.id,
      title: playbook.name,
      description: playbook.description,
      // The list carries no other words for a playbook.
      detail: null,
      updatedAt: playbook.updatedAt,
      updatedBy: playbook.updatedBy,
      usage: playbook.usage,
      meta: playbook.status === "draft" ? { type: "draft" } : null,
    }),
    t("knowledge.library.kinds.playbooks.loadFailed"),
  );

  const view = buildLibraryView({
    compareText: compareByLocale(formattingLocale),
    kinds,
    query: toSearchQuery(query),
    reads: {
      skills: skills.read,
      templates: templates.read,
      styles: styles.read,
      clauses: clauses.read,
      playbooks: playbooks.read,
    },
    sort,
    tab,
  });
  const connected =
    catalogue?.entries.filter(
      (entry) => entry.kind === "mcp" && entry.installState === "installed",
    ).length ?? null;

  const changeTab = (next: LibraryTab) => {
    detached(
      navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          type: next === "all" ? undefined : next,
        }),
      }),
      "knowledge-landing.change-tab",
    );
  };

  const changeSort = (key: LibrarySortKey) => {
    const next = nextLibrarySortOnTab(keptSort, key, tab);
    detached(
      navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          by: next.key === DEFAULT_LIBRARY_SORT.key ? undefined : next.key,
          desc:
            next.desc === librarySortFromSearch({ by: next.key }).desc
              ? undefined
              : next.desc,
        }),
      }),
      "knowledge-landing.change-sort",
    );
  };

  return (
    <IntelligenceLibraryView
      booksCount={
        worksView.type === "items" && !worksView.items.truncated
          ? worksView.items.items.length
          : null
      }
      creatableKinds={creatableKinds}
      integrations={connected === null ? null : { connected }}
      kinds={kinds}
      onQueryChange={setQuery}
      onSortChange={changeSort}
      onTabChange={changeTab}
      query={query}
      sort={sort}
      statuses={{
        skills: skills.status,
        templates: templates.status,
        styles: styles.status,
        clauses: clauses.status,
        playbooks: playbooks.status,
      }}
      tab={tab}
      view={view}
    />
  );
};
