import type { readGatedDecisionCitationDigest } from "@/api/handlers/case-law/decisions/citation-digest";
import type { readGatedDecisionCitations } from "@/api/handlers/case-law/decisions/citation-passages";
import type { readCaseLawCoverageHandler } from "@/api/handlers/case-law/decisions/coverage";
import type { readGatedDecisionWithDocument } from "@/api/handlers/case-law/decisions/get-deferred-document";
import type {
  CaseLawSearchHandlerAnswer,
  listCaseLawProvisionDecisions,
  searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import type {
  CaseLawSearchHit,
  CaseLawSearchResult,
} from "@/api/handlers/case-law/decisions/search-response";
import type {
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import type { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import type { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import type { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import type {
  LegislationSearchHandlerAnswer,
  LegislationSearchResult,
  searchLegislationHandler,
} from "@/api/handlers/legislation/search";
import type { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import type {
  LegalSearchDefaultProjection,
  LegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";

/**
 * The public-law read seams, in one place.
 *
 * Each entry is the production binding of a corpus handler, deferred to first
 * call so importing a tool module does not pull the handler graph in, and
 * overridable through `McpRequestContext.testDependencies`. They live here
 * rather than beside one tool module because three modules now reach the same
 * corpus (`stella-tools.ts`, `legislation-tools.ts`, and the
 * OpenAI-compatible pair in `compat-corpus.ts`): a second copy of a binding
 * is a second seam tests would have to know about.
 */
export const defaultReadCaseLawCoverageHandler: typeof readCaseLawCoverageHandler =
  async (caseLawDb) =>
    await (
      await import("@/api/handlers/case-law/decisions/coverage")
    ).readCaseLawCoverageHandler(caseLawDb);

export const defaultSearchDecisionsHandler: typeof searchDecisionsHandler =
  async (args) =>
    await (
      await import("@/api/handlers/case-law/decisions/search")
    ).searchDecisionsHandler(args);

export const defaultListCaseLawProvisionDecisions: typeof listCaseLawProvisionDecisions =
  async (args) =>
    await (
      await import("@/api/handlers/case-law/decisions/search")
    ).listCaseLawProvisionDecisions(args);

export const defaultReadGatedDecisionWithDocument: typeof readGatedDecisionWithDocument =
  async (input) =>
    await (
      await import("@/api/handlers/case-law/decisions/get-deferred-document")
    ).readGatedDecisionWithDocument(input);

export const defaultReadGatedDecisionCitations: typeof readGatedDecisionCitations =
  async (input) =>
    await (
      await import("@/api/handlers/case-law/decisions/citation-passages")
    ).readGatedDecisionCitations(input);

export const defaultReadGatedDecisionCitationDigest: typeof readGatedDecisionCitationDigest =
  async (input) =>
    await (
      await import("@/api/handlers/case-law/decisions/citation-digest")
    ).readGatedDecisionCitationDigest(input);

export const defaultSearchLegislationHandler: typeof searchLegislationHandler =
  async (body, legislationDb, observer) =>
    await (
      await import("@/api/handlers/legislation/search")
    ).searchLegislationHandler(body, legislationDb, observer, {
      loadSearchConfigs: async () =>
        await (
          await import("@/api/lib/case-law/public-case-law-config")
        ).loadPublicFtsSearchConfigs(),
      stageTool: "search_legislation",
    });

export const defaultResolveStatuteExpression: typeof resolveStatuteExpression =
  async (query, legislationDb, surface) =>
    await (
      await import("@/api/handlers/legislation/by-eli")
    ).resolveStatuteExpression(query, legislationDb, surface);

export const defaultResolveStatuteWorkVersion: typeof resolveStatuteWorkVersion =
  async (query, legislationDb, surface) =>
    await (
      await import("@/api/handlers/legislation/by-eli")
    ).resolveStatuteWorkVersion(query, legislationDb, surface);

export const defaultReadPublicLegislationHandler: typeof readPublicLegislationHandler =
  async (documentId, legislationDb, surface, options) =>
    await (
      await import("@/api/handlers/legislation/get")
    ).readPublicLegislationHandler(documentId, legislationDb, surface, options);

export const defaultListStatuteVersionsHandler: typeof listStatuteVersionsHandler =
  async (options) =>
    await (
      await import("@/api/handlers/legislation/versions")
    ).listStatuteVersionsHandler(options);

export const defaultReadProvisionHistoryHandler: typeof readProvisionHistoryHandler =
  async (options) =>
    await (
      await import("@/api/handlers/legislation/provision-history")
    ).readProvisionHistoryHandler(options);

export const defaultReadLegislationProvisionVersions: typeof readLegislationProvisionVersions =
  async (options) =>
    await (
      await import("@/api/handlers/legislation/provision-versions")
    ).readLegislationProvisionVersions(options);

/**
 * The shape guards over those seams' results.
 *
 * Each corpus handler answers either its payload or a status envelope, and
 * every caller has to tell the two apart the same way: a guard per seam, here,
 * so the compat pair and the named tools cannot disagree about what a success
 * looks like.
 */
export type SearchCaseLawSuccess<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = CaseLawSearchResult<Projection>;

/** A case-law search hit as a caller that named `Projection` receives it. */
export type SearchCaseLawHit<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = CaseLawSearchHit<Projection>;

/** A case-law search's answer as a caller that named `Projection` receives it. */
export type SearchCaseLawAnswer<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = CaseLawSearchHandlerAnswer<Projection>;

/** A case-law search's answer that is not a page: a status. */
export type SearchCaseLawRefusal = Exclude<
  CaseLawSearchHandlerAnswer,
  { hits: unknown }
>;

export const isSearchCaseLawSuccess = <
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
>(
  value: CaseLawSearchHandlerAnswer<Projection>,
): value is SearchCaseLawSuccess<Projection> =>
  typeof value === "object" && "hits" in value && Array.isArray(value.hits);

export type ReadCaseLawDecisionSuccess = Extract<
  NonNullable<Awaited<ReturnType<typeof readGatedDecisionWithDocument>>>,
  { caseNumber: string; citationsFrom: unknown[]; citationsTo: unknown[] }
>;

export const isReadCaseLawDecisionSuccess = (
  value: NonNullable<Awaited<ReturnType<typeof readGatedDecisionWithDocument>>>,
): value is ReadCaseLawDecisionSuccess =>
  typeof value === "object" &&
  "caseNumber" in value &&
  typeof value.caseNumber === "string" &&
  "citationsFrom" in value &&
  Array.isArray(value.citationsFrom) &&
  "citationsTo" in value &&
  Array.isArray(value.citationsTo);

export type LegislationSearchSuccess<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = LegislationSearchResult<Projection>;

export const isLegislationSearchSuccess = <
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
>(
  value: LegislationSearchHandlerAnswer<Projection>,
): value is LegislationSearchSuccess<Projection> =>
  typeof value === "object" && "items" in value && Array.isArray(value.items);

export type StatuteDocument = Extract<
  Awaited<ReturnType<typeof readPublicLegislationHandler>>,
  { eli: string }
>;

export const isStatuteDocument = (
  value: Awaited<ReturnType<typeof readPublicLegislationHandler>>,
): value is StatuteDocument =>
  typeof value === "object" && "eli" in value && typeof value.eli === "string";
