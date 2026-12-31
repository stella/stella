import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { chatSendModeSchema } from "@stll/anonymize-chat";
import {
  ENTITY_KINDS,
  RESOURCE_TYPE,
  resourceRef,
  toChatResourceHref,
} from "@stll/api-contract";
import { apiDateTimeSchema } from "@stll/api-contract/api-date";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { classifyFailure } from "@stll/errors";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import {
  chatMessages,
  chatThreads,
  contactSearchDocuments,
  searchDocuments,
  workspaceSearchDocuments,
} from "@/api/db/schema";
import {
  searchProvenanceAnswer,
  searchProvenanceError,
} from "@/api/handlers/search/provenance-error";
import { resolveSelectedWorkspaceIds } from "@/api/handlers/search/search";
import { status } from "@/api/http/status";
import { resolveCaching } from "@/api/lib/ai-config";
import type { CachingDecision, OrgAIConfig } from "@/api/lib/ai-config";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { aiErrorStatusBody } from "@/api/lib/ai-error";
import {
  createCompletionSession,
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerObjectDeps,
  generateCustomerObject,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import {
  createTanStackAIAnalyticsCallbacks,
  type TanStackAIAnalyticsCallbacks,
} from "@/api/lib/analytics/tanstack-ai";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import { proveTextOnlyPersistedChatMessageContent } from "@/api/lib/chat/persisted-message-content";
import { storedChatRunTarget } from "@/api/lib/chat/run-target";
import { readMemoryInAnswers } from "@/api/lib/db/account-row";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import { resolveOrganizationMemoryExtractionConsent } from "@/api/lib/memory/memory-access";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  brandPersistedContactId,
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { searchFilterFields } from "@/api/lib/search/filter-schema";
import { searchGlobalHits } from "@/api/lib/search/index-global";
import {
  flushChatThreadSearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import {
  buildSearchTsQuery,
  validateStellaSearchQuery,
} from "@/api/lib/search/query";
import {
  GLOBAL_SEARCH_RESULT_TYPES,
  type GlobalSearchHit,
  type GlobalSearchResultType,
} from "@/api/lib/search/types";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter } from "@/api/lib/usage/usage-attribution";

const SEARCH_REFINE_FAILED = failureSink({
  event: "search.refine_failed",
  expected: [],
});
const SEARCH_SUMMARY_FAILED = failureSink({
  event: "search.summary_failed",
  expected: [],
});
const SEARCH_SUMMARY_CHAT_FAILED = failureSink({
  event: "search.summary_chat_failed",
  expected: [],
});

/** A model answer the search route cannot use, after it parsed. */
const unusableModelAnswer = (message: string) =>
  classifyFailure(
    new HandlerError({ status: 502, code: "model_output_invalid", message }),
    "model_output_invalid",
  );

const SEARCH_SUMMARY_RESULT_LIMIT = 5;
const SEARCH_CONTEXT_CHARS_PER_RESULT = 3000;
const SEARCH_CONTEXT_TOTAL_CHARS = 14_000;
const SEARCH_REFINE_MAX_ATTEMPTS = 3;
const SEARCH_SUMMARY_CITATION_LIMIT = 5;
const SEARCH_SUMMARY_PROVENANCE = {
  type: "search-summary",
  version: 1,
} as const;

type SearchSummaryCitationPolicy = "cite" | "exclude";

// This total map is the admission boundary for AI summary sources. A new
// global result kind must make an explicit citation decision here; citable
// kinds must also satisfy the exhaustive href switch below.
const SEARCH_SUMMARY_CITATION_POLICY = {
  matter: "cite",
  contact: "cite",
  // Global search answers no case-law hits (the palette asks the corpus
  // search engine for them), so there is no case-law context to cite.
  "case-law": "exclude",
  document: "cite",
  folder: "cite",
  task: "cite",
  message: "cite",
  link: "cite",
  chat: "exclude",
} as const satisfies Record<
  GlobalSearchResultType,
  SearchSummaryCitationPolicy
>;

type CitableSearchResultType = {
  [
    TType in GlobalSearchResultType
  ]: (typeof SEARCH_SUMMARY_CITATION_POLICY)[TType] extends "exclude"
    ? never
    : TType;
}[GlobalSearchResultType];

type CitableSearchHit = Extract<
  GlobalSearchHit,
  { type: CitableSearchResultType }
>;

const isCitableSearchResultType = (
  type: GlobalSearchResultType,
): type is CitableSearchResultType =>
  SEARCH_SUMMARY_CITATION_POLICY[type] !== "exclude";

const isCitableSearchHit = (hit: GlobalSearchHit): hit is CitableSearchHit =>
  isCitableSearchResultType(hit.type);

const CITABLE_SEARCH_RESULT_TYPES = GLOBAL_SEARCH_RESULT_TYPES.filter(
  isCitableSearchResultType,
);

export const refineSearchOutputSchema = v.strictObject({
  query: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(LIMITS.searchQueryMaxLength),
  ),
});

export const searchSummaryOutputSchema = v.strictObject({
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  summary: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)),
  citations: v.pipe(
    v.array(
      v.strictObject({
        number: v.pipe(v.number(), v.integer(), v.minValue(1)),
        reason: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
      }),
    ),
    v.maxLength(SEARCH_SUMMARY_CITATION_LIMIT),
  ),
});

export const refineSearchBodySchema = v.object({
  query: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(LIMITS.searchQueryMaxLength),
  ),
  locale: v.optional(v.pipe(v.string(), v.maxLength(16))),
});

const isoDateTime = apiDateTimeSchema;

export const summarizeSearchBodySchema = v.object({
  query: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(LIMITS.searchQueryMaxLength),
  ),
  originalQuery: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(LIMITS.searchQueryMaxLength),
    ),
  ),
  locale: v.optional(v.pipe(v.string(), v.maxLength(16))),
  workspaceIds: searchFilterFields.workspaceIds,
  types: searchFilterFields.types,
  editedByUserIds: searchFilterFields.editedByUserIds,
  mimeTypes: searchFilterFields.mimeTypes,
  updatedFrom: v.optional(isoDateTime),
  updatedTo: v.optional(isoDateTime),
  limit: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(SEARCH_SUMMARY_RESULT_LIMIT),
    ),
    SEARCH_SUMMARY_RESULT_LIMIT,
  ),
});

export const searchSummaryChatBodySchema = v.object({
  query: summarizeSearchBodySchema.entries.query,
  originalQuery: summarizeSearchBodySchema.entries.originalQuery,
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  summary: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)),
  citations: v.pipe(
    v.array(
      v.object({
        number: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(SEARCH_SUMMARY_RESULT_LIMIT),
        ),
      }),
    ),
    v.maxLength(SEARCH_SUMMARY_CITATION_LIMIT),
  ),
  workspaceIds: summarizeSearchBodySchema.entries.workspaceIds,
  types: summarizeSearchBodySchema.entries.types,
  editedByUserIds: summarizeSearchBodySchema.entries.editedByUserIds,
  mimeTypes: summarizeSearchBodySchema.entries.mimeTypes,
  updatedFrom: summarizeSearchBodySchema.entries.updatedFrom,
  updatedTo: summarizeSearchBodySchema.entries.updatedTo,
  limit: summarizeSearchBodySchema.entries.limit,
  /** How the member's chats send by default, which this one then does. */
  sendMode: chatSendModeSchema,
});

type RefineSearchBody = v.InferOutput<typeof refineSearchBodySchema>;
type SummarizeSearchBody = v.InferOutput<typeof summarizeSearchBodySchema>;
type SearchSummaryChatBody = v.InferOutput<typeof searchSummaryChatBodySchema>;

type SearchCompletionDeps = (
  safeDb: SafeDb,
) => CustomerCompletionDeps &
  Partial<Pick<CustomerObjectDeps, "generateObject">>;

type SearchAIContext = {
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  orgAIConfigStatus: OrgAIConfigStatus;
  promptCachingEnabled: boolean;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  userId: SafeId<"user">;
  completionDeps?: SearchCompletionDeps | undefined;
};

type SearchSummaryContext = SearchAIContext & {
  accessibleWorkspaceIds: SafeId<"workspace">[];
  /** The caller's access-token scopes; `undefined` for a browser session. */
  grantedScopes: readonly string[] | undefined;
};

type SearchResultContext = {
  id: string;
  number: number;
  title: string;
  type: string;
  headline: string | null;
  content: string;
  hit: CitableSearchHit;
};

type SearchSummaryCitation = {
  href: string | null;
  id: string;
  number: number;
  title: string;
  type: string;
  reason: string;
};

const citableSummaryTypes = (
  types: readonly GlobalSearchResultType[],
): readonly GlobalSearchResultType[] => {
  if (types.length === 0) {
    return CITABLE_SEARCH_RESULT_TYPES;
  }

  return types.filter(isCitableSearchResultType);
};

type SearchSummaryChatContext = {
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  accessibleWorkspaceIds: SafeId<"workspace">[];
  /** The caller's access-token scopes; `undefined` for a browser session. */
  grantedScopes: readonly string[] | undefined;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

const SEARCH_REFINE_SYSTEM = `You rewrite a legal workspace search request into stella's boolean search syntax.

Supported syntax:
- AND, OR, NOT must be uppercase.
- Parentheses group clauses.
- Double quotes force exact phrases.
- A leading minus is shorthand for NOT.
- A trailing * searches a shorter word root, useful for inflection. Example: lhůt* matches lhůta, lhůtou, lhůty.
- The search engine already performs prefix matching and diacritic normalization.

Rules:
- Return a concise query, not SQL.
- Preserve the user's intent and do not invent factual constraints.
- Keep the user's language. Do not add English translations unless the user used English or explicitly asks for multilingual results.
- Add useful variants only when they are likely legal/search terms, synonyms, abbreviations, file names, party aliases, or morphology roots in the same language.
- Conversational requests are allowed. For example, "chci najít nejpřísnější smluvní pokuty" can become: smluv* AND pokut* AND (nejpřísnější OR nejvyšší OR nepřiměřen*).
- Prefer boolean recall over long exact phrases for inflected languages. For example, "lhůta pro odvolání" can become: (lhůt* AND odvol*) OR "odvolací lhůta".
- Prefer OR groups for true same-language variants, for example: předběž* AND opatřen* OR "interimní opatření".
- For file searches, consider file-name and title variants, for example: ("share purchase agreement" OR SPA OR "term sheet").
- Do not add diacritic-only variants; unaccent normalization already handles them.
- Keep the output under 500 characters.`;

const SEARCH_SUMMARY_SYSTEM = `You summarize legal search results for a lawyer.

Use only the provided result titles, snippets, and content extracts. Do not invent facts.
If the evidence is thin, say so.
Write in the requested locale.
Return a practical summary with enough detail to be useful: normally 2-4 short paragraphs.
Use inline bracket citations in the summary, for example [1] or [1][3].
Return citations as result numbers from the provided results only, with a short reason for each citation.
Prefer citing the decisions/documents that directly support the answer.`;

const compactContent = (value: unknown): string => {
  if (typeof value !== "string") {
    return "";
  }
  return value.replace(/\s+/gu, " ").trim();
};

const truncate = (text: string, maxLength: number): string =>
  text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;

type GenerateRefinedSearchQueryOptions = {
  analytics: TanStackAIAnalyticsCallbacks;
  attempt: number;
  body: RefineSearchBody;
  caching: CachingDecision;
  lastValidationError: string | null;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  orgAIConfigStatus: OrgAIConfigStatus;
  managedAIResidency: ManagedAIResidency;
  resolvedCompletionDeps: ReturnType<SearchCompletionDeps>;
};

type SearchQueryValidation =
  { type: "valid" } | { type: "invalid" } | { type: "failed"; cause: unknown };

export const validateSearchQueryWithPostgres = async ({
  query,
  scopedDb,
}: {
  query: string;
  scopedDb: ScopedDb;
}): Promise<SearchQueryValidation> => {
  const validation = await Result.tryPromise({
    try: async () => {
      await scopedDb((tx) =>
        tx.execute(sql`SELECT ${buildSearchTsQuery(query)}::text AS query`),
      );
    },
    catch: (error: unknown) => error,
  });
  if (validation.isOk()) {
    return { type: "valid" };
  }
  if (isPgError(validation.error, PG_ERROR.SYNTAX_ERROR)) {
    return { type: "invalid" };
  }
  return { type: "failed", cause: validation.error };
};

const generateRefinedSearchQuery = async ({
  analytics,
  attempt,
  body,
  caching,
  lastValidationError,
  organizationId,
  admission,
  orgAIConfig,
  orgAIConfigStatus,
  managedAIResidency,
  resolvedCompletionDeps,
}: GenerateRefinedSearchQueryOptions) =>
  await Result.tryPromise({
    try: async () =>
      await generateCustomerObject(
        {
          userId: admission.userId,
          dataClass: "customer",
          task: "short-text",
          serviceTier: "standard",
          orgAIConfig,
          orgAIConfigStatus,
          storedChat: null,
          managedAIResidency,
          organizationId,
          admission,
          // No workspace id is threaded through SearchAIContext at this call site.
          tenantWorkspaceIds: [],
          analytics,
          caching,
          system: SEARCH_REFINE_SYSTEM,
          prompt: JSON.stringify({
            attempt,
            locale: body.locale ?? null,
            query: body.query,
            previousValidationError: lastValidationError,
          }),
          outputSchema: refineSearchOutputSchema,
          maxOutputTokens: 180,
          deadlineMs: 20_000,
        },
        {
          generateObject: async (cloud) =>
            await generateTanStackObjectForTask(cloud),
          ...resolvedCompletionDeps,
        },
      ),
    catch: (error: unknown) => error,
  });

export const refineSearchQuery = async ({
  body,
  organizationId,
  admission,
  orgAIConfig,
  orgAIConfigStatus,
  managedAIResidency,
  promptCachingEnabled,
  safeDb,
  scopedDb,
  userId,
  completionDeps = customerCompletionDeps,
}: SearchAIContext & {
  body: RefineSearchBody;
}) => {
  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "chat",
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId,
      workspaceId: noMatter("unscoped_request"),
    },
    feature: "search.refine",
    modelTask: "short-text",
    orgAIConfig,
    modelTier: admission.modelTier,
    properties: { organization_id: organizationId },
    traceId: Bun.randomUUIDv7(),
  });

  const completionSession = createCompletionSession();
  const resolvedCompletionDeps = {
    session: completionSession,
    ...completionDeps(safeDb),
  };
  let lastValidationError: string | null = null;

  for (let attempt = 1; attempt <= SEARCH_REFINE_MAX_ATTEMPTS; attempt++) {
    const result = await generateRefinedSearchQuery({
      attempt,
      body,
      lastValidationError,
      organizationId,
      admission,
      orgAIConfig,
      orgAIConfigStatus,
      managedAIResidency,
      analytics: aiAnalytics,
      caching: resolveCaching({
        promptCachingEnabled,
        task: "short-text",
        scopeKey: null,
      }),
      resolvedCompletionDeps,
    });

    if (result.isErr()) {
      aiAnalytics.captureError(result.error);
      const mapped = aiErrorStatusBody(result.error, {
        status: 502,
        message: "Failed to improve search query",
      });
      return observedStatus(
        { sink: SEARCH_REFINE_FAILED, cause: result.error },
        mapped.status,
        mapped.body,
      );
    }

    const refinedQuery = result.value.object.query.trim();
    if (!refinedQuery) {
      lastValidationError = "AI returned an empty query.";
      continue;
    }

    const validation = validateStellaSearchQuery(refinedQuery);
    if (!validation.valid) {
      lastValidationError = validation.reason;
      continue;
    }

    const postgresValidation = await validateSearchQueryWithPostgres({
      query: refinedQuery,
      scopedDb,
    });

    switch (postgresValidation.type) {
      case "valid":
        return {
          query: refinedQuery,
          ranOn: ranOnOf(result.value.execution),
        };
      case "failed":
        return observedStatus(
          { sink: SEARCH_REFINE_FAILED, cause: postgresValidation.cause },
          502,
          { message: "Failed to improve search query" },
        );
      case "invalid":
        lastValidationError =
          "PostgreSQL rejected the generated tsquery. Use valid stella syntax with balanced operators and searchable terms.";
        break;
      default: {
        postgresValidation satisfies never;
        return panic("Unhandled search query validation outcome");
      }
    }
  }

  return observedStatus(
    {
      sink: SEARCH_REFINE_FAILED,
      cause: unusableModelAnswer("No generated search query was valid"),
    },
    502,
    { message: "Failed to improve search query" },
  );
};

export const summarizeSearchResults = async ({
  body,
  organizationId,
  admission,
  userId,
  accessibleWorkspaceIds,
  grantedScopes,
  orgAIConfig,
  orgAIConfigStatus,
  managedAIResidency,
  promptCachingEnabled,
  safeDb,
  scopedDb,
  completionDeps = customerCompletionDeps,
}: SearchSummaryContext & {
  body: SummarizeSearchBody;
}) => {
  const resolved = await resolveSelectedWorkspaceIds({
    scopedDb,
    organizationId,
    accessibleWorkspaceIds,
    requestedWorkspaceIds: body.workspaceIds,
  });
  if (resolved.kind === "error") {
    return resolved.response;
  }

  const contextsResult = await loadSummaryContexts({
    accessibleWorkspaceIds,
    grantedScopes,
    filters: body,
    organizationId,
    userId,
    selectedWorkspaceIds: resolved.ids,
    scopedDb,
  });

  if (!Array.isArray(contextsResult)) {
    return contextsResult;
  }

  if (contextsResult.length === 0) {
    return status(404, { message: "No results to summarize" });
  }

  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "chat",
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId,
      workspaceId:
        (resolved.ids.length === 1 ? resolved.ids.at(0) : null) ??
        noMatter("multiple_matters"),
    },
    feature: "search.summary",
    modelTask: "short-text",
    orgAIConfig,
    modelTier: admission.modelTier,
    properties: {
      organization_id: organizationId,
      result_count: String(contextsResult.length),
    },
    traceId: Bun.randomUUIDv7(),
  });

  const result = await Result.tryPromise({
    try: async () =>
      await generateCustomerObject(
        {
          userId: admission.userId,
          dataClass: "customer",
          task: "short-text",
          serviceTier: "standard",
          orgAIConfig,
          orgAIConfigStatus,
          storedChat: null,
          managedAIResidency,
          organizationId,
          admission,
          tenantWorkspaceIds: resolved.ids,
          analytics: aiAnalytics,
          caching: resolveCaching({
            promptCachingEnabled,
            task: "short-text",
            scopeKey: null,
          }),
          system: SEARCH_SUMMARY_SYSTEM,
          prompt: JSON.stringify({
            locale: body.locale ?? "en",
            originalQuery: body.originalQuery ?? body.query,
            searchQuery: body.query,
            results: contextsResult.map(toModelSearchResultContext),
          }),
          outputSchema: searchSummaryOutputSchema,
          maxOutputTokens: 700,
          deadlineMs: 30_000,
        },
        {
          generateObject: async (cloud) =>
            await generateTanStackObjectForTask(cloud),
          ...completionDeps(safeDb),
        },
      ),
    catch: (error: unknown) => error,
  });

  if (result.isErr()) {
    aiAnalytics.captureError(result.error);
    const mapped = aiErrorStatusBody(result.error, {
      status: 502,
      message: "Failed to summarize search results",
    });
    return observedStatus(
      {
        sink: SEARCH_SUMMARY_FAILED,
        cause: result.error,
        ctx: { feature: "search.summary", organizationId },
      },
      mapped.status,
      mapped.body,
    );
  }

  const title = result.value.object.title.trim();
  const summary = result.value.object.summary.trim();
  if (!title || !summary) {
    return observedStatus(
      {
        sink: SEARCH_SUMMARY_FAILED,
        cause: unusableModelAnswer("The generated summary was empty"),
      },
      502,
      { message: "Failed to summarize search results" },
    );
  }

  return {
    title,
    summary,
    citations: resolveSummaryCitations({
      contexts: contextsResult,
      citations: result.value.object.citations,
    }),
    ranOn: ranOnOf(result.value.execution),
  };
};

const resolveSummaryCitations = ({
  contexts,
  citations,
}: {
  contexts: readonly SearchResultContext[];
  citations: readonly { number: number; reason: string }[];
}): SearchSummaryCitation[] => {
  const contextByNumber = new Map<number, SearchResultContext>();
  for (const context of contexts) {
    contextByNumber.set(context.number, context);
  }
  const resolved: SearchSummaryCitation[] = [];
  const seen = new Set<number>();

  for (const citation of citations) {
    const context = contextByNumber.get(citation.number);
    const reason = citation.reason.trim();
    if (!context || !reason || seen.has(context.number)) {
      continue;
    }
    seen.add(context.number);
    resolved.push({
      href: citationHref(context),
      id: context.id,
      number: context.number,
      title: context.title,
      type: context.type,
      reason,
    });
  }

  if (resolved.length > 0) {
    return resolved;
  }

  return contexts.slice(0, 3).map((context) => ({
    href: citationHref(context),
    id: context.id,
    number: context.number,
    title: context.title,
    type: context.type,
    reason: context.headline
      ? compactContent(context.headline)
      : "Relevant search result.",
  }));
};

export const createSearchSummaryChatThread = async ({
  featureAccessSnapshot,
  accessibleWorkspaceIds,
  grantedScopes,
  body,
  organizationId,
  runTarget,
  safeDb,
  scopedDb,
  search = searchGlobalHits,
  flushSearchRepairs = flushChatThreadSearchRepairs,
  userId,
  recordAuditEvent,
}: SearchSummaryChatContext & {
  body: SearchSummaryChatBody;
  /** Where the chat starts: it holds messages at once, so it keeps this. */
  runTarget: ChatRunTarget;
  search?: typeof searchGlobalHits;
  flushSearchRepairs?: typeof flushChatThreadSearchRepairs;
}) => {
  const resolved = await resolveSelectedWorkspaceIds({
    scopedDb,
    organizationId,
    accessibleWorkspaceIds,
    requestedWorkspaceIds: body.workspaceIds,
  });
  if (resolved.kind === "error") {
    return resolved.response;
  }

  const contextsResult = await loadSummaryContexts({
    accessibleWorkspaceIds,
    grantedScopes,
    filters: body,
    organizationId,
    userId,
    selectedWorkspaceIds: resolved.ids,
    scopedDb,
    search,
  });

  if (!Array.isArray(contextsResult)) {
    return contextsResult;
  }

  const citations = resolveSummaryCitations({
    contexts: contextsResult,
    citations: body.citations.map((citation) => ({
      number: citation.number,
      reason: "Cited in the search summary.",
    })),
  });
  const citedNumberSet = new Set(citations.map((citation) => citation.number));
  const citedContexts = contextsResult.filter((context) =>
    citedNumberSet.has(context.number),
  );
  const threadId = createSafeId<"chatThread">();
  const userMessageId = createSafeId<"chatMessage">();
  const assistantMessageId = createSafeId<"chatMessage">();
  const now = new Date();
  const userText = [
    body.originalQuery ?? body.query,
    body.originalQuery ? `\nStella query: ${body.query}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const assistantText = buildChatSummaryText({
    title: body.title,
    summary: body.summary,
    citations,
    contexts: citedContexts,
  });

  // Derive the embedded data scope from the actual cited and
  // ranked context. The AI summary draws from every context, not
  // only those it explicitly cited, so include all of them. Org-
  // scoped hit types (contact) have no workspaceId and
  // are correctly excluded — RLS for those is enforced elsewhere.
  const dataWorkspaceIds = uniqueWorkspaceIds(
    contextsResult
      .map((context) => extractHitWorkspaceId(context.hit))
      .filter((id): id is SafeId<"workspace"> => id !== null),
  );

  const insertResult = await safeDb(async (tx) => {
    await tx.insert(chatThreads).values({
      id: threadId,
      organizationId,
      title: body.title,
      userId,
      // Search summaries can span multiple workspaces, so the
      // thread's own workspaceId stays null. Tenant gating happens
      // via dataWorkspaceIds — the row is invisible (RLS) the
      // moment the user loses access to any contributing matter.
      workspaceId: null,
      dataWorkspaceIds,
      ...storedChatRunTarget(runTarget),
      createdAt: now,
      updatedAt: now,
    });
    const memoryFeatureEnabled =
      featureAccessSnapshot !== undefined &&
      isFeatureEnabled(featureAccessSnapshot, AI_MEMORY_FEATURE_ID, {
        organizationId,
        userId,
      }) &&
      (await readMemoryInAnswers(tx, userId));
    const memoryEnabled =
      memoryFeatureEnabled &&
      (
        await resolveOrganizationMemoryExtractionConsent({
          tx,
          organizationId,
        })
      ).enabled;
    await tx.insert(chatMessages).values([
      {
        id: userMessageId,
        threadId,
        workspaceId: null,
        userId,
        role: "user",
        content: proveTextOnlyPersistedChatMessageContent({
          version: 3,
          data: [{ type: "text", content: userText }],
        }),
        memoryExtractionEligible: memoryEnabled,
        createdAt: now,
      },
      {
        id: assistantMessageId,
        threadId,
        workspaceId: null,
        userId,
        role: "assistant",
        content: proveTextOnlyPersistedChatMessageContent({
          version: 3,
          data: [{ type: "text", content: assistantText }],
          metadata: {
            serverProvenance: SEARCH_SUMMARY_PROVENANCE,
            sourceDocuments: citedContexts.flatMap(toChatSourceDocuments),
          },
        }),
        memoryExtractionEligible: memoryEnabled,
        createdAt: new Date(now.getTime() + 1),
      },
    ]);
    await enqueueChatThreadSearchRepairs(tx, [threadId]);

    await recordAuditEvent(tx, [
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
        resourceId: threadId,
        workspaceId: null,
        changes: {
          created: { old: null, new: storedChatRunTarget(runTarget) },
        },
        metadata: {
          source: "search-summary",
          dataWorkspaceIds,
        },
      },
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: userMessageId,
        workspaceId: null,
        metadata: { threadId, role: "user" },
      },
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: assistantMessageId,
        workspaceId: null,
        metadata: { threadId, role: "assistant" },
      },
    ]);
  });

  if (insertResult.isErr()) {
    return observedStatus(
      {
        sink: SEARCH_SUMMARY_CHAT_FAILED,
        cause: insertResult.error,
        ctx: { feature: "search.summary.chat", organizationId },
      },
      500,
      { message: "Failed to create chat thread" },
    );
  }

  flushSearchRepairsAfterCommit({
    flush: flushSearchRepairs,
    ids: [threadId],
    context: handlerErrorContext(
      "createSearchSummaryChatThread.flushSearchRepairs",
    ),
  });

  return { threadId };
};

type SummaryContextsOptions = {
  accessibleWorkspaceIds: SafeId<"workspace">[];
  grantedScopes: readonly string[] | undefined;
  filters: Pick<
    SummarizeSearchBody,
    | "editedByUserIds"
    | "limit"
    | "mimeTypes"
    | "query"
    | "types"
    | "updatedFrom"
    | "updatedTo"
  >;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  search?: typeof searchGlobalHits;
  selectedWorkspaceIds: readonly SafeId<"workspace">[];
  scopedDb: ScopedDb;
};

/**
 * The search summary's ranked, budgeted sources, or the provenance error
 * that left a hit unreadable.
 */
const searchSummaryContexts = async ({
  accessibleWorkspaceIds,
  grantedScopes,
  filters,
  organizationId,
  userId,
  search = searchGlobalHits,
  selectedWorkspaceIds,
  scopedDb,
}: SummaryContextsOptions): Promise<
  Result<SearchResultContext[], ArtefactProvenanceDecodeError>
> => {
  const types = citableSummaryTypes(filters.types);
  if (filters.types.length > 0 && types.length === 0) {
    return Result.ok([]);
  }

  const searchResult = await search(
    {
      query: filters.query,
      organizationId,
      userId,
      accessibleWorkspaceIds,
      selectedWorkspaceIds,
      types,
      grantedScopes,
      editedByUserIds: filters.editedByUserIds,
      mimeTypes: filters.mimeTypes,
      updatedFrom: filters.updatedFrom,
      updatedTo: filters.updatedTo,
      limit: normalizeTenantPageLimit(filters.limit),
    },
    { scopedDb },
  );

  if (searchResult.isErr()) {
    return Result.err(searchResult.error);
  }
  return Result.ok(
    await buildSearchResultContexts({
      hits: searchResult.value.hits,
      organizationId,
      accessibleWorkspaceIds,
      scopedDb,
    }),
  );
};

const loadSummaryContexts = async (options: SummaryContextsOptions) => {
  const contexts = await searchSummaryContexts(options);
  if (contexts.isErr()) {
    return searchProvenanceAnswer(contexts.error);
  }
  return contexts.value;
};

/** A matter search hit with the clipped content the search summary reads. */
export type MatterSearchContext = SearchResultContext;

/**
 * The search summary's sources, scoped to one matter the caller already
 * holds: the same ranked search and the same content budget, limited to the
 * matter's own files. Callers authorize `workspaceId` before calling.
 */
export const loadMatterSearchContexts = async ({
  accessibleWorkspaceIds,
  grantedScopes,
  organizationId,
  query,
  scopedDb,
  userId,
  workspaceId,
  search = searchGlobalHits,
}: {
  accessibleWorkspaceIds: SafeId<"workspace">[];
  grantedScopes: readonly string[] | undefined;
  organizationId: SafeId<"organization">;
  query: string;
  scopedDb: ScopedDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  search?: typeof searchGlobalHits;
}): Promise<Result<MatterSearchContext[], HandlerError>> =>
  (
    await searchSummaryContexts({
      accessibleWorkspaceIds,
      grantedScopes,
      filters: {
        editedByUserIds: [],
        limit: SEARCH_SUMMARY_RESULT_LIMIT,
        mimeTypes: [],
        query: query.slice(0, LIMITS.searchQueryMaxLength),
        // Only the matter's own files: a contact or the matter record must not
        // take a slot of the result limit before a document that answers.
        types: [...ENTITY_KINDS],
        updatedFrom: undefined,
        updatedTo: undefined,
      },
      organizationId,
      userId,
      search,
      selectedWorkspaceIds: [workspaceId],
      scopedDb,
    })
  ).mapError(searchProvenanceError);

const toModelSearchResultContext = (context: SearchResultContext) => ({
  number: context.number,
  id: context.id,
  title: context.title,
  type: context.type,
  headline: context.headline,
  content: context.content,
});

const citationHref = (context: SearchResultContext): string | null => {
  const hit = context.hit;
  switch (hit.type) {
    case "matter":
      return toChatResourceHref({
        type: RESOURCE_TYPE.WORKSPACE,
        resource: hit.resource,
      });
    case "contact":
      return null;
    case "document":
    case "folder":
    case "task":
    case "message":
    case "link":
      return toChatResourceHref({
        type: RESOURCE_TYPE.ENTITY,
        resource: hit.resource,
        location: {
          type: "workspace",
          workspace: resourceRef({
            type: RESOURCE_TYPE.WORKSPACE,
            id: brandPersistedWorkspaceId(hit.workspaceId),
          }),
        },
      });
    default:
      return hit;
  }
};

const buildChatSummaryText = ({
  citations,
  contexts,
  summary,
  title,
}: {
  citations: readonly SearchSummaryCitation[];
  contexts: readonly SearchResultContext[];
  summary: string;
  title: string;
}): string => {
  const contextByNumber = new Map<number, SearchResultContext>();
  for (const context of contexts) {
    contextByNumber.set(context.number, context);
  }
  const sourceLines = citations.map((citation) => {
    const label = `[${citation.number}] ${citation.title}`;
    const linked = citation.href ? `[${label}](${citation.href})` : label;
    const excerpt = contextByNumber.get(citation.number)?.content;
    return `- ${linked}: ${citation.reason}${
      excerpt ? `\n  Excerpt: ${truncate(excerpt, 1200)}` : ""
    }`;
  });

  return [`## ${title}`, summary, "### Sources", ...sourceLines].join("\n\n");
};

const extractHitWorkspaceId = (
  hit: CitableSearchHit,
): SafeId<"workspace"> | null => {
  if (hit.type === "contact") {
    return null;
  }
  return brandPersistedWorkspaceId(hit.workspaceId);
};

const uniqueWorkspaceIds = (
  ids: readonly SafeId<"workspace">[],
): SafeId<"workspace">[] => Array.from(new Set(ids));

const toChatSourceDocuments = (context: SearchResultContext) => {
  const hit = context.hit;
  if (hit.type === "contact" || hit.type === "matter") {
    return [];
  }

  return [
    {
      entityId: hit.entityId,
      kind: hit.type,
      mimeType: hit.mimeType,
      title: hit.title,
      workspaceId: hit.workspaceId,
    },
  ];
};

type BuildSearchResultContextsOptions = {
  hits: readonly GlobalSearchHit[];
  organizationId: SafeId<"organization">;
  accessibleWorkspaceIds: SafeId<"workspace">[];
  scopedDb: ScopedDb;
};

const buildSearchResultContexts = async ({
  hits,
  organizationId,
  accessibleWorkspaceIds,
  scopedDb,
}: BuildSearchResultContextsOptions): Promise<SearchResultContext[]> => {
  const citableHits = hits.filter(isCitableSearchHit);
  if (citableHits.length === 0) {
    return [];
  }

  const accessibleSet = new Set(accessibleWorkspaceIds);
  const contactIds = new Set<SafeId<"contact">>();
  const matterWorkspaceIds = new Set<SafeId<"workspace">>();
  const entityWorkspaceIds = new Set<SafeId<"workspace">>();
  const entityIds = new Set<SafeId<"entity">>();

  for (const hit of citableHits) {
    if (hit.type === "contact") {
      contactIds.add(brandPersistedContactId(hit.contactId));
      continue;
    }
    const hitWorkspaceId = brandPersistedWorkspaceId(hit.workspaceId);
    if (!accessibleSet.has(hitWorkspaceId)) {
      continue;
    }
    if (hit.type === "matter") {
      matterWorkspaceIds.add(hitWorkspaceId);
    } else {
      entityWorkspaceIds.add(hitWorkspaceId);
      entityIds.add(brandPersistedEntityId(hit.entityId));
    }
  }

  const contactIdList = [...contactIds];
  const matterWorkspaceIdList = [...matterWorkspaceIds];
  const entityWorkspaceIdList = [...entityWorkspaceIds];
  const entityIdList = [...entityIds];

  const [contactRows, matterRows, entityRows] =
    contactIdList.length === 0 &&
    matterWorkspaceIdList.length === 0 &&
    entityIdList.length === 0
      ? [[], [], []]
      : await scopedDb(async (tx) => {
          const [contacts, matters, entities] = await Promise.all([
            contactIdList.length === 0
              ? []
              : tx
                  .select({
                    contactId: contactSearchDocuments.contactId,
                    searchableText: contactSearchDocuments.searchableText,
                  })
                  .from(contactSearchDocuments)
                  .where(
                    and(
                      eq(contactSearchDocuments.organizationId, organizationId),
                      inArray(contactSearchDocuments.contactId, contactIdList),
                    ),
                  )
                  .limit(contactIdList.length),
            matterWorkspaceIdList.length === 0
              ? []
              : tx
                  .select({
                    workspaceId: workspaceSearchDocuments.workspaceId,
                    searchableText: workspaceSearchDocuments.searchableText,
                  })
                  .from(workspaceSearchDocuments)
                  .where(
                    and(
                      eq(
                        workspaceSearchDocuments.organizationId,
                        organizationId,
                      ),
                      inArray(
                        workspaceSearchDocuments.workspaceId,
                        matterWorkspaceIdList,
                      ),
                    ),
                  )
                  .limit(matterWorkspaceIdList.length),
            entityIdList.length === 0
              ? []
              : tx
                  .select({
                    workspaceId: searchDocuments.workspaceId,
                    entityId: searchDocuments.entityId,
                    searchableText: searchDocuments.searchableText,
                  })
                  .from(searchDocuments)
                  .where(
                    and(
                      eq(searchDocuments.organizationId, organizationId),
                      inArray(
                        searchDocuments.workspaceId,
                        entityWorkspaceIdList,
                      ),
                      inArray(searchDocuments.entityId, entityIdList),
                    ),
                  )
                  .limit(entityIdList.length),
          ]);
          return [contacts, matters, entities] as const;
        });

  const contactTextById = new Map(
    contactRows.map((row) => [
      row.contactId,
      compactContent(row.searchableText),
    ]),
  );
  const matterTextById = new Map(
    matterRows.map((row) => [
      row.workspaceId,
      compactContent(row.searchableText),
    ]),
  );
  const entityTextByKey = new Map(
    entityRows.map((row) => [
      `${row.workspaceId}:${row.entityId}`,
      compactContent(row.searchableText),
    ]),
  );

  const contexts: SearchResultContext[] = [];
  let remainingChars = SEARCH_CONTEXT_TOTAL_CHARS;
  let contextNumber = 0;

  for (const hit of citableHits) {
    if (remainingChars <= 0) {
      break;
    }

    let content = "";
    if (hit.type === "contact") {
      content =
        contactTextById.get(brandPersistedContactId(hit.contactId)) ?? "";
    } else {
      const hitWorkspaceId = brandPersistedWorkspaceId(hit.workspaceId);
      if (accessibleSet.has(hitWorkspaceId)) {
        content =
          hit.type === "matter"
            ? (matterTextById.get(hitWorkspaceId) ?? "")
            : (entityTextByKey.get(
                `${hitWorkspaceId}:${brandPersistedEntityId(hit.entityId)}`,
              ) ?? "");
      }
    }

    const clipped = truncate(
      content,
      Math.min(remainingChars, SEARCH_CONTEXT_CHARS_PER_RESULT),
    );
    if (!clipped) {
      continue;
    }

    contextNumber += 1;
    contexts.push({
      id: hit.id,
      number: contextNumber,
      title: hit.title,
      type: hit.type,
      headline: hit.headline,
      content: clipped,
      hit,
    });
    remainingChars -= clipped.length;
  }

  return contexts;
};
