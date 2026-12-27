import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE, type SkillState } from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { STALE_TIME } from "@/lib/consts";
import {
  APIError,
  shouldRetryAPIRequest,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { fetchStorageArrayBuffer } from "@/lib/files/storage-fetch";
import { visitCursorPages } from "@/lib/infinite-query";
import { memberKnowledgeKeys } from "@/lib/knowledge/knowledge-cache";
import {
  chatSkillAvailabilityKey,
  type ChatSkillAvailabilityQuery,
} from "@/lib/prompts/chat-skill-availability.logic";
import type { QueryOptionsInput } from "@/lib/react-query";
import {
  agentSkillsQueryRoot,
  mcpQueryRoot,
} from "@/lib/resource-query-roots.logic";
import type { SafeId } from "@/lib/safe-id";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

// ── Key factory ─────────────────────────────────────

const SKILLS_PAGE_SIZE = 100;
const TEMPLATES_PAGE_SIZE = 50;

type SkillsPageKey = {
  limit: number;
};

type PlaybooksPageKey = {
  limit: number;
};

type TemplatesPageKey = {
  categoryId: string | null;
  limit: number;
};

type FlowsPageKey = {
  limit: number;
};

/** The clauses page's filter: one category (or the uncategorized ones), and
 *  the search. */
export type ClauseListFilter = {
  categoryId: string | null;
  search: string;
};

type ClausesListKey = {
  categoryId?: string | null | undefined;
  search?: string | undefined;
  limit?: number | undefined;
};

const PLAYBOOK_DETAIL_KEY_SEGMENT = "detail";

// An organization's Knowledge rows sit under one audience + org prefix, so no
// other source of Knowledge data can share a cache entry with them.
const memberKnowledgeKey = (organizationId: string, section: string) => [
  ...memberKnowledgeKeys.all(),
  organizationId,
  section,
];

export const knowledgeKeys = {
  skills: {
    root: agentSkillsQueryRoot(),
    all: (organizationId: string) => [
      ...knowledgeKeys.skills.root,
      organizationId,
    ],
    user: (organizationId: string, userId: string) => [
      ...knowledgeKeys.skills.all(organizationId),
      userId,
    ],
    list: (
      organizationId: string,
      userId: string,
      { limit }: SkillsPageKey,
    ) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      "list",
      { limit },
    ],
    detail: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "detail",
    ],
    // Under `all`, so saving a skill from a chat refreshes its build too.
    builds: (organizationId: string, userId: string) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      "builds",
    ],
    build: (organizationId: string, userId: string, threadId: string) => [
      ...knowledgeKeys.skills.builds(organizationId, userId),
      threadId,
    ],
    // Apart from the skill itself: a running test is read again and again,
    // and saving the skill changes no test.
    blindTests: (organizationId: string, userId: string) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      "blind-tests",
    ],
    blindTestLists: (organizationId: string, userId: string) => [
      ...knowledgeKeys.skills.blindTests(organizationId, userId),
      "of-skill",
    ],
    blindTestsOf: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.blindTestLists(organizationId, userId),
      skillId,
    ],
    blindTest: (organizationId: string, userId: string, testId: string) => [
      ...knowledgeKeys.skills.blindTests(organizationId, userId),
      "test",
      testId,
    ],
    citationCheck: (
      organizationId: string,
      userId: string,
      skillId: string,
    ) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "citation-check",
    ],
    // Under `detail`, so whatever refreshes the skill refreshes both.
    published: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.detail(organizationId, userId, skillId),
      "published",
    ],
    review: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.detail(organizationId, userId, skillId),
      "review",
    ],
    /** A text under review, named by its version: nothing refreshes it. */
    reviewedFile: (
      organizationId: string,
      userId: string,
      skillId: string,
      file: { key: string; version: string },
    ) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "reviewed-files",
      file.key,
      file.version,
    ],
    monitor: (
      organizationId: string,
      userId: string,
      skillId: string,
      days: 7 | 30 | 90,
    ) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "monitor",
      days,
    ],
    // Under `all` so every skill change refreshes it with the list.
    chatUnavailable: (
      organizationId: string,
      userId: string,
      chat?: ChatSkillAvailabilityQuery,
    ) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      "chat-unavailable",
      chatSkillAvailabilityKey(chat),
    ],
    revisions: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "revisions",
    ],
    // `revisionId` is null while nothing is selected for comparison; the
    // option factory disables the query for that key rather than inventing a
    // placeholder id that would collide across skills.
    revision: (
      organizationId: string,
      userId: string,
      skillId: string,
      revisionId: string | null,
    ) => [
      ...knowledgeKeys.skills.revisions(organizationId, userId, skillId),
      revisionId,
    ],
    proposals: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "proposals",
    ],
    proposal: (
      organizationId: string,
      userId: string,
      skillId: string,
      proposalId: string | null,
    ) => [
      ...knowledgeKeys.skills.proposals(organizationId, userId, skillId),
      proposalId,
    ],
    comments: (organizationId: string, userId: string, skillId: string) => [
      ...knowledgeKeys.skills.user(organizationId, userId),
      skillId,
      "comments",
    ],
  },
  templates: {
    all: (organizationId: string) =>
      memberKnowledgeKey(organizationId, "templates"),
    list: (organizationId: string, { categoryId, limit }: TemplatesPageKey) => [
      ...knowledgeKeys.templates.all(organizationId),
      "list",
      { categoryId, limit },
    ],
    detail: (organizationId: string, templateId: string) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "detail",
    ],
    preview: (organizationId: string, templateId: string) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "preview",
    ],
    versions: (organizationId: string, templateId: string) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "versions",
    ],
    clauses: (organizationId: string, templateId: string) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "clauses",
    ],
    // Resolved plain text of each linked clause slot, for the Fill subtab's
    // live in-document preview.
    clausePreview: (organizationId: string, templateId: string) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "clause-preview",
    ],
    check: (organizationId: string, templateId: string) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "check",
    ],
    docxBuffer: (
      organizationId: string,
      templateId: string,
      sha256: string,
    ) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "docx-buffer",
      sha256,
    ],
    // Server re-discovered fill schema for the saved document, keyed on the
    // stable template and clause/link stamps: the presigned URL rotates on
    // detail refetch and must not be part of the cache identity.
    fillDiscover: (
      organizationId: string,
      templateId: string,
      sourceStamp: string,
    ) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "fill-discover",
      sourceStamp,
    ],
    // What the decision model makes of the values entered so far. `valuesHash`
    // is the request values' stable TanStack hash, so one entry per distinct
    // form state: re-entering a value the user just undid hits the cache
    // instead of the model.
    decideConditions: (
      organizationId: string,
      templateId: string,
      valuesHash: string,
    ) => [
      ...knowledgeKeys.templates.all(organizationId),
      templateId,
      "decide-conditions",
      valuesHash,
    ],
  },
  templateCategories: {
    all: (organizationId: string) =>
      memberKnowledgeKey(organizationId, "template-categories"),
  },
  templateRecipes: {
    all: (organizationId: string) =>
      memberKnowledgeKey(organizationId, "template-recipes"),
  },
  clauses: {
    all: (organizationId: string) => ["clauses", organizationId],
    /** Every clause, read page after page. */
    whole: (organizationId: string) => [
      ...knowledgeKeys.clauses.all(organizationId),
      "whole",
    ],
    list: (
      organizationId: string,
      { categoryId, search, limit }: ClausesListKey,
    ) => [
      ...knowledgeKeys.clauses.all(organizationId),
      "list",
      { categoryId: categoryId ?? null, search, limit },
    ],
    detail: (organizationId: string, clauseId: string) => [
      ...knowledgeKeys.clauses.all(organizationId),
      clauseId,
      "detail",
    ],
    /** The clauses page's list, page after page, for one filter. */
    pages: (
      organizationId: string,
      { categoryId, search }: ClauseListFilter,
    ) => [
      ...knowledgeKeys.clauses.all(organizationId),
      "pages",
      { categoryId, search },
    ],
  },
  clauseCategories: {
    all: (organizationId: string) => ["clause-categories", organizationId],
  },
  // The settings editor and the playbook editor's Type picker read the same
  // taxonomy, so the editor's mutations invalidate `root` and refresh both.
  documentTypes: {
    root: ["document-types"],
    all: (organizationId: string) => [
      ...knowledgeKeys.documentTypes.root,
      organizationId,
    ],
  },
  playbooks: {
    all: (organizationId: string) =>
      memberKnowledgeKey(organizationId, "playbooks"),
    list: (organizationId: string, { limit }: PlaybooksPageKey) => [
      ...knowledgeKeys.playbooks.all(organizationId),
      "list",
      { limit },
    ],
    recent: (
      organizationId: string,
      userId: string,
      { limit }: PlaybooksPageKey,
    ) => [
      ...knowledgeKeys.playbooks.all(organizationId),
      userId,
      "recent",
      { limit },
    ],
    detail: (organizationId: string, playbookId: string) => [
      ...knowledgeKeys.playbooks.all(organizationId),
      playbookId,
      PLAYBOOK_DETAIL_KEY_SEGMENT,
    ],
    /** Whether a key under `all` is one playbook's detail, not a list. */
    isDetail: (queryKey: readonly unknown[]) =>
      queryKey.at(-1) === PLAYBOOK_DETAIL_KEY_SEGMENT,
    versions: (organizationId: string, playbookId: string) => [
      ...knowledgeKeys.playbooks.all(organizationId),
      playbookId,
      "versions",
    ],
  },
  playbookStarters: {
    all: (organizationId: string) =>
      memberKnowledgeKey(organizationId, "playbook-starters"),
  },
  flows: {
    all: (organizationId: string) => ["flows", organizationId],
    list: (organizationId: string, { limit }: FlowsPageKey) => [
      ...knowledgeKeys.flows.all(organizationId),
      "list",
      { limit },
    ],
    detail: (organizationId: string, flowId: string) => [
      ...knowledgeKeys.flows.all(organizationId),
      flowId,
      "detail",
    ],
  },
  mcp: {
    root: mcpQueryRoot(),
    all: (organizationId: string) => [
      ...knowledgeKeys.mcp.root,
      organizationId,
    ],
    connectors: (organizationId: string) => [
      ...knowledgeKeys.mcp.all(organizationId),
      "connectors",
    ],
    connections: (organizationId: string, userId: string) => [
      ...knowledgeKeys.mcp.all(organizationId),
      userId,
      "connections",
    ],
  },
};

// ── Template queries ────────────────────────────────

export const templatesOptions = (
  organizationId: string,
  categoryId?: string | null,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: knowledgeKeys.templates.list(organizationId, {
        categoryId: categoryId ?? null,
        limit: TEMPLATES_PAGE_SIZE,
      }),
      queryFn: async ({ pageParam, signal }) => {
        const query: {
          categoryId?: SafeId<"templateCategory"> | "uncategorized";
          limit: number;
          cursor?: string;
        } = { limit: TEMPLATES_PAGE_SIZE };
        if (categoryId === "uncategorized") {
          query.categoryId = "uncategorized";
        } else if (categoryId) {
          query.categoryId = toSafeId<"templateCategory">(categoryId);
        }
        if (pageParam !== "") {
          query.cursor = pageParam;
        }
        const response = await api.templates.get({
          query,
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      initialPageParam: "",
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.TEMPLATE],
      scope: { type: "organization", organizationId },
    },
  );

export const templateDetailOptions = (
  organizationId: string,
  templateId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templates.detail(organizationId, templateId),
      queryFn: async ({ signal }) => {
        const response = await api
          .templates({ templateId: toSafeId<"template">(templateId) })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      // A template id that is not this org's never becomes one: fail the 404
      // straight away so a stale `?template=` link falls back to the list
      // instead of retrying through the default backoff first.
      retry: shouldRetryAPIRequest,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.TEMPLATE],
      scope: { type: "organization", organizationId },
    },
  );

export const templatePreviewOptions = (
  organizationId: string,
  templateId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templates.preview(organizationId, templateId),
      queryFn: async ({ signal }) => {
        const response = await api
          .templates({ templateId: toSafeId<"template">(templateId) })
          .preview.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.TEMPLATE_VERSION],
      scope: { type: "organization", organizationId },
    },
  );

// Fetches the template's source .docx bytes via the expiring delivery URL
// from templateDetailOptions, for a full-fidelity Folio preview. Keyed on the
// file's hash: a rotated URL finds the bytes already read, and a saved
// document is a new entry, so the bytes of an earlier version never stand in.
export const templateDocxBufferOptions = (
  organizationId: string,
  templateId: string,
  { downloadUrl, sha256 }: { downloadUrl: string; sha256: string },
) =>
  resourceQueryOptions(
    // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- the delivery URL rotates; the hash identifies the bytes it serves.
    queryOptions({
      queryKey: knowledgeKeys.templates.docxBuffer(
        organizationId,
        templateId,
        sha256,
      ),
      queryFn: async ({ signal }) =>
        await fetchStorageArrayBuffer(downloadUrl, {
          signal,
          purpose: "display",
          deadlineMs: 15_000,
        }),
      staleTime: Infinity,
    }),
    { type: "independent" },
  );

// Re-parses a *saved* template's stored .docx server-side to recover the
// fillable field schema (the same merge the fill endpoint applies, so
// `{% for %}` array fields and manifest metadata are both present). Shared by
// the Studio fill tab and any host that renders the fill form standalone, so
// both dedupe on one cache entry. Keyed on template and source stamps (see the
// `fillDiscover` key comment): the presigned URL and file name are runtime-only
// context, never cache identity.
type TemplateFillDiscoverKey = {
  organizationId: string;
  templateId: string;
  sourceStamp: string;
};

type TemplateFillDiscoverContext = {
  presignedUrl: string | undefined;
  fileName: string | undefined;
};

type TemplateFillDiscoverOptionsInput = QueryOptionsInput<
  TemplateFillDiscoverKey,
  TemplateFillDiscoverContext
>;

export const templateFillDiscoverOptions = ({
  key,
  context,
}: TemplateFillDiscoverOptionsInput) =>
  resourceQueryOptions(
    // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- presignedUrl/fileName are runtime-only context; source stamps identify stored content; signed URL rotation must not evict discovery.
    queryOptions({
      queryKey: knowledgeKeys.templates.fillDiscover(
        key.organizationId,
        key.templateId,
        key.sourceStamp,
      ),
      queryFn: async ({ signal }) => {
        if (
          context.presignedUrl === undefined ||
          context.fileName === undefined
        ) {
          panic("template fill: saved template document is unavailable");
        }
        const response = await api.templates.discover.post(
          { templateId: toSafeId<"template">(key.templateId) },
          { fetch: { signal } },
        );
        if (response.error) {
          throw toAPIError(response.error);
        }
        if (response.data instanceof Response) {
          panic("template fill: discover returned a raw response");
        }
        return response.data;
      },
      enabled:
        context.presignedUrl !== undefined && context.fileName !== undefined,
    }),
    {
      resources: [
        RESOURCE_TYPE.TEMPLATE_VERSION,
        RESOURCE_TYPE.TEMPLATE_CLAUSE,
        RESOURCE_TYPE.CLAUSE_VARIANT,
        RESOURCE_TYPE.CLAUSE_VERSION,
      ],
      scope: { type: "organization", organizationId: key.organizationId },
    },
  );

const TEMPLATE_VERSIONS_PAGE_SIZE = 20;

export const templateVersionsOptions = (
  organizationId: string,
  templateId: string,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: knowledgeKeys.templates.versions(organizationId, templateId),
      queryFn: async ({ pageParam, signal }) => {
        const query: { limit: number; cursor?: string } = {
          limit: TEMPLATE_VERSIONS_PAGE_SIZE,
        };
        if (pageParam !== "") {
          query.cursor = pageParam;
        }
        const response = await api
          .templates({ templateId: toSafeId<"template">(templateId) })
          .versions.get({ query, fetch: { signal } });

        const page = unwrapApiResponse(response);
        if (!("items" in page)) {
          // 404 body shape; the error channel already covers real 404s.
          throw new APIError({ status: 404, message: "Template not found" });
        }
        return page;
      },
      initialPageParam: "",
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.TEMPLATE_VERSION],
      scope: { type: "organization", organizationId },
    },
  );

export const templateClausesOptions = (
  organizationId: string,
  templateId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templates.clauses(organizationId, templateId),
      queryFn: async ({ signal }) => {
        const response = await api
          .templates({ templateId: toSafeId<"template">(templateId) })
          .clauses.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      // A link shows the clause's title and versions, never its working text:
      // a rename changes the links, a deletion the versions.
      resources: [
        RESOURCE_TYPE.TEMPLATE_CLAUSE,
        RESOURCE_TYPE.CLAUSE_VARIANT,
        RESOURCE_TYPE.CLAUSE_VERSION,
      ],
      scope: { type: "organization", organizationId },
    },
  );

// Resolved plain text for each linked clause slot (slotName -> text). The
// Fill subtab merges this into its preview values map so linked clause slots
// preview their clause body, mirroring what download/fill produces.
export const templateClausePreviewOptions = (
  organizationId: string,
  templateId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templates.clausePreview(
        organizationId,
        templateId,
      ),
      queryFn: async ({ signal }) => {
        const response = await api.clauses["template-slot-preview"]({
          templateId: toSafeId<"template">(templateId),
        }).get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.TEMPLATE_VERSION,
        RESOURCE_TYPE.TEMPLATE_CLAUSE,
        RESOURCE_TYPE.CLAUSE_VARIANT,
        RESOURCE_TYPE.CLAUSE_VERSION,
      ],
      scope: { type: "organization", organizationId },
    },
  );

// Pre-flight validation findings. No staleTime: the author typically edits
// the template and re-opens the check, so each mount refetches.
export const templateCheckOptions = (
  organizationId: string,
  templateId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templates.check(organizationId, templateId),
      queryFn: async ({ signal }) => {
        const response = await api
          .templates({ templateId: toSafeId<"template">(templateId) })
          .check.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [
        RESOURCE_TYPE.TEMPLATE_VERSION,
        RESOURCE_TYPE.TEMPLATE_CLAUSE,
        RESOURCE_TYPE.CLAUSE_VARIANT,
        RESOURCE_TYPE.CLAUSE_VERSION,
      ],
      scope: { type: "organization", organizationId },
    },
  );

// ── Recipe queries ──────────────────────────────────

// The full org-wide recipe set: bounded server-side, no pagination.
export const templateRecipesOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templateRecipes.all(organizationId),
      queryFn: async ({ signal }) => {
        const response = await api["template-recipes"].get({
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.TEMPLATE_RECIPE],
      scope: { type: "organization", organizationId },
    },
  );

// ── Category queries ────────────────────────────────

export const templateCategoriesOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.templateCategories.all(organizationId),
      queryFn: async ({ signal }) => {
        const response = await api["template-categories"].get({
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.TEMPLATE_CATEGORY],
      scope: { type: "organization", organizationId },
    },
  );

export const clauseCategoriesOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.clauseCategories.all(organizationId),
      queryFn: async ({ signal }) => {
        const response = await api["clause-categories"].get({
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.CLAUSE_CATEGORY],
      scope: { type: "organization", organizationId },
    },
  );

// ── Clause queries ──────────────────────────────────

export const clausesOptions = (
  organizationId: string,
  params: ClausesListKey,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.clauses.list(organizationId, params),
      queryFn: async ({ signal }) => {
        const query: {
          categoryId?: SafeId<"clauseCategory">;
          uncategorized?: boolean;
          q?: string;
          limit?: number;
        } = { limit: params.limit ?? 50 };

        if (params.categoryId === "uncategorized") {
          query.uncategorized = true;
        } else if (params.categoryId) {
          query.categoryId = toSafeId<"clauseCategory">(params.categoryId);
        }

        if (params.search) {
          query.q = params.search;
        }

        const response = await api.clauses.get({
          query,
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.CLAUSE],
      scope: { type: "organization", organizationId },
    },
  );

const CLAUSE_READ_PAGE_LIMIT = 200;

/** Every clause of the organization, for a picker that searches in the browser. */
export const allClausesOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.clauses.whole(organizationId),
      queryFn: async ({ signal }) => {
        const readPage = async (cursor: string | undefined) =>
          unwrapApiResponse(
            await api.clauses.get({
              query: {
                limit: CLAUSE_READ_PAGE_LIMIT,
                ...(cursor !== undefined && { cursor }),
              },
              fetch: { signal },
            }),
          );
        const items: Awaited<ReturnType<typeof readPage>>["items"] = [];
        await visitCursorPages({
          getPage: readPage,
          visit: (page) => {
            pushEach(items, page.items);
          },
        });
        return { items };
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.CLAUSE],
      scope: { type: "organization", organizationId },
    },
  );

/** How many clauses one page of the clauses page's list holds. */
const CLAUSE_LIST_PAGE_LIMIT = 50;

/**
 * The clauses page's list: every page read so far under one query, so a
 * refresh (after any clause write) reads the pages again in order and the
 * list never holds a page from before it beside one from after.
 */
export const clauseListOptions = (
  organizationId: string,
  filter: ClauseListFilter,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: knowledgeKeys.clauses.pages(organizationId, filter),
      queryFn: async ({ pageParam, signal }) => {
        const query: {
          categoryId?: SafeId<"clauseCategory">;
          uncategorized?: boolean;
          q?: string;
          cursor?: string;
          limit: number;
        } = { limit: CLAUSE_LIST_PAGE_LIMIT };
        if (filter.categoryId === "uncategorized") {
          query.uncategorized = true;
        } else if (filter.categoryId !== null) {
          query.categoryId = toSafeId<"clauseCategory">(filter.categoryId);
        }
        if (filter.search !== "") {
          query.q = filter.search;
        }
        if (pageParam !== "") {
          query.cursor = pageParam;
        }
        return unwrapApiResponse(
          await api.clauses.get({ query, fetch: { signal } }),
        );
      },
      // The first page starts at no cursor.
      initialPageParam: "",
      getNextPageParam: (page) => page.nextCursor,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.CLAUSE],
      scope: { type: "organization", organizationId },
    },
  );

export const clauseDetailOptions = (organizationId: string, clauseId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.clauses.detail(organizationId, clauseId),
      queryFn: async ({ signal }) => {
        const response = await api.clauses({ clauseId }).get({
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.CLAUSE,
        RESOURCE_TYPE.CLAUSE_VARIANT,
        RESOURCE_TYPE.CLAUSE_VERSION,
      ],
      scope: { type: "organization", organizationId },
      keptCurrentBy: ["saveClauseBody", "deleteClause"],
    },
  );

// ── Playbook queries ────────────────────────────────

// The org playbook cap equals the API's max page size, so one request returns
// every playbook unless a deployment serves smaller pages.
const PLAYBOOKS_LIMIT = 100;
const RECENT_PLAYBOOKS_LIMIT = 4;

const readPlaybooksPage = async (signal: AbortSignal, cursor?: string) =>
  unwrapApiResponse(
    await api.playbooks.get({
      query: {
        limit: PLAYBOOKS_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
      fetch: { signal },
    }),
  );

type PlaybookItems = Awaited<ReturnType<typeof readPlaybooksPage>>["items"];

const readPlaybooks = async (
  signal: AbortSignal,
  cursor?: string,
): Promise<PlaybookItems> => {
  const { items, nextCursor } = await readPlaybooksPage(signal, cursor);
  return nextCursor === null
    ? items
    : [...items, ...(await readPlaybooks(signal, nextCursor))];
};

export const playbooksOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.playbooks.list(organizationId, {
        limit: PLAYBOOKS_LIMIT,
      }),
      // Every playbook: the page searches them all, and the pickers that launch
      // one (review facet, files-table run menu) offer them all.
      queryFn: async ({ signal }) => ({ items: await readPlaybooks(signal) }),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      // The list names who changed each playbook last.
      resources: [RESOURCE_TYPE.PLAYBOOK, RESOURCE_TYPE.USER],
      scope: { type: "organization", organizationId },
    },
  );

export const recentPlaybooksOptions = (
  organizationId: string,
  userId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.playbooks.recent(organizationId, userId, {
        limit: RECENT_PLAYBOOKS_LIMIT,
      }),
      queryFn: async ({ signal }) => {
        const response = await api.playbooks.recent.get({
          query: { limit: RECENT_PLAYBOOKS_LIMIT },
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.PLAYBOOK],
      scope: { type: "organization", organizationId, userId },
    },
  );

// Org-owned document-type taxonomy, used to scope a playbook to a document type
// in the editor. Root-scoped API (keyed off the active org); keyed by org so a
// switch doesn't serve a stale taxonomy.
export const documentTypesOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.documentTypes.all(organizationId),
      queryFn: async ({ signal }) => {
        const response = await api["document-types"].get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.DOCUMENT_TYPE],
      scope: { type: "organization", organizationId },
    },
  );

// Ready-made starter playbooks (NDA, DPA, MSA) a user can instantiate into
// their org in one click. Minimal metadata only — the gallery does not need
// the full position bodies.
export const playbookStartersOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.playbookStarters.all(organizationId),
      queryFn: async ({ signal }) => {
        const response = await api.playbooks.starters.get({
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

export const playbookDetailOptions = (
  organizationId: string,
  playbookId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.playbooks.detail(organizationId, playbookId),
      queryFn: async ({ signal }) => {
        const response = await api
          .playbooks({
            playbookId: toSafeId<"playbookDefinition">(playbookId),
          })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      retry: shouldRetryAPIRequest,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.PLAYBOOK],
      scope: { type: "organization", organizationId },
    },
  );

// Approval-version history for a playbook: a small, bounded, per-parent
// collection (one row per approve call), so a plain list is enough — no
// cursor pagination, mirroring the backend's `list-versions` handler.
export const playbookVersionsOptions = (
  organizationId: string,
  playbookId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.playbooks.versions(organizationId, playbookId),
      queryFn: async ({ signal }) => {
        const response = await api
          .playbooks({ playbookId: toSafeId<"playbookDefinition">(playbookId) })
          .versions.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.PLAYBOOK, RESOURCE_TYPE.PLAYBOOK_VERSION],
      scope: { type: "organization", organizationId },
    },
  );

// ── Flow (Workflows) queries ────────────────────────

// The org flow cap equals the API's max page size, so a single request can
// return every enabled flow; the workspace run launcher needs them all
// selectable rather than the first default page.
export const FLOW_PICKER_LIMIT = 100;

const FLOWS_PAGE_SIZE = 50;

export const flowsOptions = (
  organizationId: string,
  limit: number = FLOWS_PAGE_SIZE,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.flows.list(organizationId, { limit }),
      queryFn: async ({ signal }) => {
        const response = await api.flows.get({
          query: { limit },
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.FLOW_DEFINITION],
      scope: { type: "organization", organizationId },
    },
  );

export const flowDetailOptions = (organizationId: string, flowId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.flows.detail(organizationId, flowId),
      queryFn: async ({ signal }) => {
        const response = await api
          .flows({ flowId: toSafeId<"flowDefinition">(flowId) })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.FLOW_DEFINITION],
      scope: { type: "organization", organizationId },
    },
  );

// ── Skills queries ───────────────────────────────────

type SkillListResponse = Awaited<ReturnType<typeof api.skills.get>>;

export type InstalledSkillListRow = Exclude<
  NonNullable<Extract<SkillListResponse, { data: unknown }>["data"]>,
  Response
>["installed"][number];

export const skillsOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: knowledgeKeys.skills.list(organizationId, userId, {
        limit: SKILLS_PAGE_SIZE,
      }),
      queryFn: async ({ pageParam, signal }) => {
        const query: { limit: number; cursor?: string } = {
          limit: SKILLS_PAGE_SIZE,
        };
        if (pageParam !== "") {
          query.cursor = pageParam;
        }
        const response = await api.skills.get({
          query,
          fetch: { signal },
        });
        return unwrapApiResponse(response);
      },
      initialPageParam: "",
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL],
      scope: { type: "organization", organizationId, userId },
    },
  );

/**
 * The caller's skills chat cannot offer, with the tools each lacks. The
 * server decides this over chat's own tool set; the composer menus only read
 * it. Without `chat` it answers for the widest chat the caller could open;
 * with it, also which skills that chat cannot run and what it lacks. Cached
 * per chat, so flipping a switch back reuses the earlier answer.
 */
export const chatUnavailableSkillsOptions = (
  organizationId: string,
  userId: string,
  chat?: ChatSkillAvailabilityQuery,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.chatUnavailable(
        organizationId,
        userId,
        chat,
      ),
      queryFn: async ({ signal }) =>
        await invokeAppOnlyWrite("chat.skill-availability.read", async () => {
          const response = await api.chat["skill-availability"].post(
            chat ?? {},
            { fetch: { signal } },
          );
          return unwrapApiResponse(response);
        }),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.MCP_CONNECTOR],
      scope: { type: "organization", organizationId, userId },
    },
  );

/**
 * One skill with its files. `draft` is the skill as its editors see it: with
 * the unpublished changes, or as published when there are none. Read through
 * `useSkillView` where it matters which of the two a person is shown.
 */
export const skillDetailOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
  state: SkillState = "draft",
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey:
        state === "draft"
          ? knowledgeKeys.skills.detail(organizationId, userId, skillId)
          : knowledgeKeys.skills.published(organizationId, userId, skillId),
      queryFn: async ({ signal }) => {
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .get({ query: { state }, fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      // The detail carries the skill and its files.
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

/** What publishing a skill would change, without the texts of its files. */
export const skillReviewOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.review(organizationId, userId, skillId),
      queryFn: async ({ signal }) => {
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .draft.get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

// Revision history of a skill's instruction body, newest first and without
// bodies. Bounded server-side (one row per body change), so a plain list is
// enough.
export const skillMonitorOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
  days: 7 | 30 | 90,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.monitor(
        organizationId,
        userId,
        skillId,
        days,
      ),
      queryFn: async ({ signal }) => {
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .monitor.get({ query: { days: String(days) }, fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.ONE.MINUTE,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

export const skillRevisionsOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.revisions(organizationId, userId, skillId),
      queryFn: async ({ signal }) => {
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .revisions.get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_REVISION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

// One recorded revision in full. `revisionId` is null while the history menu
// has no selection, which disables the query instead of fetching.
export const skillRevisionOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
  revisionId: string | null,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.revision(
        organizationId,
        userId,
        skillId,
        revisionId,
      ),
      queryFn: async ({ signal }) => {
        if (revisionId === null) {
          panic("skill revision: query ran without a selected revision");
        }
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .revisions({ revisionId: toSafeId<"agentSkillRevision">(revisionId) })
          .get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      enabled: revisionId !== null,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_REVISION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

// Every proposal raised against the skill, newest first and without bodies.
// Unfiltered: the toolbar counts the open ones and renders the decided ones
// from the same list, so a per-status cache entry would only fan out requests.
export const skillProposalsOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.proposals(organizationId, userId, skillId),
      queryFn: async ({ signal }) => {
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .proposals.get({ query: {}, fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

// One proposal with its body and the body of the revision it branched from.
// `proposalId` is null while no proposal is open, which disables the query.
export const skillProposalOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
  proposalId: string | null,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.proposal(
        organizationId,
        userId,
        skillId,
        proposalId,
      ),
      queryFn: async ({ signal }) => {
        if (proposalId === null) {
          panic("skill proposal: query ran without an open proposal");
        }
        const response = await api
          .skills({ skillId: toSafeId<"agentSkill">(skillId) })
          .proposals({
            proposalId: toSafeId<"agentSkillProposal">(proposalId),
          })
          .get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      enabled: proposalId !== null,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.AGENT_SKILL,
        RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

// Every comment anchored to the skill, across its revisions and proposals.
// No staleTime: the review view is opened to act on comments, so each mount
// should see the current set.
export const skillCommentsOptions = (
  organizationId: string,
  userId: string,
  skillId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.skills.comments(organizationId, userId, skillId),
      queryFn: async ({ signal }) => {
        const readPage = async (cursor: string | undefined) =>
          unwrapApiResponse(
            await api
              .skills({ skillId: toSafeId<"agentSkill">(skillId) })
              .comments.get({
                query: cursor === undefined ? {} : { cursor },
                fetch: { signal },
              }),
          );
        const items: Awaited<ReturnType<typeof readPage>>["items"] = [];
        await visitCursorPages({
          getPage: readPage,
          visit: (page) => {
            pushEach(items, page.items);
          },
        });
        return { items };
      },
    }),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL, RESOURCE_TYPE.AGENT_SKILL_COMMENT],
      scope: { type: "organization", organizationId, userId },
    },
  );

// ── MCP queries ─────────────────────────────────────

export const mcpConnectorsOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.mcp.connectors(organizationId),
      queryFn: async ({ signal }) => {
        const response = await api.mcp.connectors.get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.MCP_CONNECTOR],
      scope: { type: "organization", organizationId },
    },
  );

export type McpConnectorsResponse = Awaited<
  ReturnType<NonNullable<ReturnType<typeof mcpConnectorsOptions>["queryFn"]>>
>;

export const mcpConnectionsOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: knowledgeKeys.mcp.connections(organizationId, userId),
      queryFn: async ({ signal }) => {
        const response = await api.mcp.connections.get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.MCP_CONNECTOR],
      scope: { type: "organization", organizationId },
    },
  );

export type McpConnectionsResponse = Awaited<
  ReturnType<NonNullable<ReturnType<typeof mcpConnectionsOptions>["queryFn"]>>
>;

type ClauseSourceLink = {
  id: string;
  clauseVersionId: string | null;
  clauseVariantId: string | null;
  slotName: string | null;
  clause: { currentVersion: number } | null;
};
export const templateClauseSourceStamp = (links: readonly ClauseSourceLink[]) =>
  JSON.stringify(
    links.map((link) => [
      link.id,
      link.slotName,
      link.clauseVariantId,
      link.clauseVersionId,
      link.clause?.currentVersion,
    ]),
  );
