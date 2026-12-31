import type { QueryClient } from "@tanstack/react-query";
import { notFound, redirect } from "@tanstack/react-router";
import { panic } from "better-result";

import { isEligibleLegislationExpression } from "@stll/api-contract/legislation-expression";
import type { LegislationInconsistentVersion } from "@stll/api-contract/legislation-expression";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import {
  createStatutePath,
  createStatuteRouteParams,
  type StatuteRouteParams,
  toStatuteCountrySegment,
} from "@stll/api-contract/statute-route";

import {
  publicStatuteOptions,
  statuteBySlugOptions,
  statuteVersionsOptions,
} from "@/features/statutes/queries/statutes";
import type {
  PublicStatute,
  PublicStatuteHeader,
  PublicStatuteVersion,
  StatutePageSource,
} from "@/features/statutes/queries/statutes";
import { isStatuteWindowGap } from "@/features/statutes/statute-expression";
import type { PublicStatuteSearch } from "@/features/statutes/statute-page-search";
import { resolveStatuteRoute } from "@/features/statutes/statute-route-resolution";
import { pageTitleLiteral } from "@/lib/page-title";
import {
  createPublicLawCanonicalUrl,
  createPublicLawHead,
  createStatuteJsonLd,
} from "@/lib/public-law-seo";
import { ensureRouteQueryData } from "@/lib/react-query";

type PublicStatuteRouteParams = {
  country: string;
  slug: string;
  version?: string;
};

// The document stays in the query cache the loader filled, which is the
// one copy a server render dehydrates (see `StatutePageSource`).
const statuteHeader = ({
  documentAst: _documentAst,
  documentWindow: _documentWindow,
  fulltext: _fulltext,
  sections: _sections,
  ...header
}: PublicStatute): PublicStatuteHeader => header;

/**
 * What the reader renders. `statute` is null only when the reader asked for a
 * day no consolidation of the Work covers, which is an answer the reader
 * shows against the Work's chrome rather than a failure.
 *
 * `versions` is loaded here rather than in the viewer: the canonical address
 * depends on it, and a component suspending on it after the route resolved
 * would show the reader a second loading pass.
 *
 * The statute's document is not part of it: loader data is serialized into
 * the page beside the query cache, and the document is the one part of a
 * statute that grows with the act. `document` names the cache entry the
 * page reads it from; null exactly when `statute` is.
 */
export type PublicStatuteRouteData = {
  document: StatutePageSource | null;
  statute: PublicStatuteHeader | null;
  versions: readonly PublicStatuteVersion[];
  /**
   * The versions whose inconsistent publisher dates leave the requested day
   * without an in-force reading; null when that is not why `statute` is
   * null, or when it is not null at all.
   */
  windowGap: readonly LegislationInconsistentVersion[] | null;
  work: PublicStatuteHeader;
};

type LoadPublicStatuteRouteOptions = {
  /** The provision anchor the incoming URL carried, `#` included. */
  hash: string;
  params: PublicStatuteRouteParams;
  queryClient: QueryClient;
  search: PublicStatuteSearch;
};

/**
 * A dead statute link leaves the reader with nothing to show results for, so
 * they land where a new entry starts and the miss is named there (the same
 * rule the case-law detail route applies).
 */
const statuteNotFound = (): never => {
  redirect({
    to: "/law",
    search: { notFound: true },
    replace: true,
    throw: true,
  });
  return panic("TanStack Router did not throw a redirect response.");
};

/**
 * The address a consolidation is canonical at: the bare slug path for the
 * Work's default text, its own `/v/` path for every other one.
 *
 * Which text is the default is the API's rule (in force today, else the
 * latest), marked on its row of the version listing by the same query
 * `by-slug` resolves through. It is never re-derived here: the browser's
 * today and the database's can differ, and a copy of the rule would drift.
 */
const canonicalStatuteParams = ({
  statute,
  versions,
}: {
  statute: PublicStatuteHeader;
  versions: readonly PublicStatuteVersion[];
}): StatuteRouteParams => {
  const defaultVersion = versions.find((version) => version.isDefault);

  return statuteVersionRouteParams({
    isDefault: defaultVersion === undefined || defaultVersion.id === statute.id,
    version: statute,
  });
};

/**
 * The address one version of a Work is read at: the bare slug path for the
 * Work's default, its opening day's `/v/` path for any other version that
 * can apply, and the id form for one that cannot. A day is answered by the
 * version in force then, so it never names a version that was not; the
 * id names it directly.
 */
export const statuteVersionRouteParams = ({
  isDefault,
  version,
}: {
  isDefault: boolean;
  version: Pick<
    PublicStatute,
    | "country"
    | "eli"
    | "expressionKind"
    | "id"
    | "slug"
    | "versionValidFrom"
    | "windowDisposition"
  >;
}): StatuteRouteParams =>
  createStatuteRouteParams({
    country: version.country,
    documentId: version.id,
    eli: version.eli,
    slug:
      isDefault || isEligibleLegislationExpression(version)
        ? version.slug
        : null,
    version: isDefault ? null : version.versionValidFrom,
  });

const currentStatutePath = (params: PublicStatuteRouteParams): string =>
  createStatutePath({
    country: toStatuteCountrySegment(params.country),
    slug: params.slug,
    ...(params.version === undefined ? {} : { version: params.version }),
  });

type RedirectToCanonicalStatutePathOptions = {
  canonicalParams: StatuteRouteParams;
  hash: string;
  search: PublicStatuteSearch;
};

const redirectToCanonicalStatutePath = ({
  canonicalParams,
  hash,
  search,
}: RedirectToCanonicalStatutePathOptions): never => {
  // `asOf` is dropped: it has done its work by naming the consolidation, and
  // carrying it on would make the canonical address ambiguous again. `jump`
  // is where in the text to open, so it survives — and so does the anchor,
  // which is the same instruction spelled as a fragment. A comparison is
  // what to show of that text, so it survives too.
  const redirectSearch = {
    q: search.q,
    compare: search.compare,
    jump: search.jump,
    provision: search.provision,
    show: search.show,
    wordingDay: search.wordingDay,
  };
  const redirectHash = hash.startsWith("#") ? hash.slice(1) : hash;
  const anchor = redirectHash === "" ? {} : { hash: redirectHash };

  if (canonicalParams.version) {
    redirect({
      to: "/law/$country/statutes/$slug/v/$version",
      params: {
        country: canonicalParams.country,
        slug: canonicalParams.slug,
        version: canonicalParams.version,
      },
      replace: true,
      search: redirectSearch,
      ...anchor,
      throw: true,
    });
  }

  redirect({
    to: "/law/$country/statutes/$slug",
    params: {
      country: canonicalParams.country,
      slug: canonicalParams.slug,
    },
    replace: true,
    search: redirectSearch,
    ...anchor,
    throw: true,
  });

  return panic("TanStack Router did not throw a redirect response.");
};

type SettleStatuteRouteOptions = LoadPublicStatuteRouteOptions & {
  /** Where the statute's read sits; null exactly when `statute` is. */
  document: StatutePageSource | null;
  /** Null when no consolidation of the Work covered the requested day. */
  statute: PublicStatute | null;
  /** Why nothing covered it, when the publisher's own dates are the reason. */
  windowGap: readonly LegislationInconsistentVersion[] | null;
  /** A member of the Work, which carries its chrome while no text resolves. */
  work: PublicStatute;
};

/**
 * Send the reader to the address this text is canonical at, or render it when
 * they are already there.
 */
const settleStatuteRoute = async ({
  document,
  hash,
  params,
  queryClient,
  search,
  statute,
  windowGap,
  work,
}: SettleStatuteRouteOptions): Promise<PublicStatuteRouteData> => {
  const versions = await ensureRouteQueryData(
    queryClient,
    statuteVersionsOptions(work.id),
  );

  if (statute === null) {
    // A `/v/` opening that names no consolidation is not a page at all, so it
    // goes back to the act; a day picked in the reader stays on the act and
    // is answered there.
    if (params.version !== undefined) {
      redirectToCanonicalStatutePath({
        canonicalParams: canonicalStatuteParams({ statute: work, versions }),
        hash,
        search,
      });
    }

    return {
      document: null,
      statute: null,
      versions,
      windowGap,
      work: statuteHeader(work),
    };
  }

  const canonicalParams = canonicalStatuteParams({ statute, versions });
  if (
    search.asOf !== undefined ||
    currentStatutePath(params) !== createStatutePath(canonicalParams)
  ) {
    redirectToCanonicalStatutePath({ canonicalParams, hash, search });
  }

  const header = statuteHeader(statute);
  return {
    document,
    statute: header,
    versions,
    windowGap: null,
    work: header,
  };
};

/**
 * Resolve the statute a public URL names.
 *
 * Three addresses reach this loader and exactly one of them is canonical for
 * any given text: the readable segment (the Work's latest consolidation),
 * that segment plus a `/v/` opening (a superseded consolidation), and the
 * legacy document id. The first two carry a `?asOf` lookup as well.
 * Everything that is not the canonical address redirects to it, so the corpus
 * never offers a crawler two URLs for one text.
 */
export const loadPublicStatuteRoute = async ({
  hash,
  params,
  queryClient,
  search,
}: LoadPublicStatuteRouteOptions): Promise<PublicStatuteRouteData> => {
  // Which read answered with which statute, so the page reads the document
  // back from that cache entry rather than from the loader data.
  const sources = new Map<PublicStatute, StatutePageSource>();
  const resolution = await resolveStatuteRoute<PublicStatute>(
    { ...params, asOf: search.asOf },
    {
      byId: async (documentId) => {
        const read = await ensureRouteQueryData(
          queryClient,
          publicStatuteOptions(documentId),
        );
        if (read !== null) {
          sources.set(read, { kind: "id", documentId });
        }
        return read;
      },
      bySlug: async (key) => {
        const read = await ensureRouteQueryData(
          queryClient,
          statuteBySlugOptions(key),
        );
        if (read !== null && !isStatuteWindowGap(read)) {
          sources.set(read, { kind: "slug", key });
        }
        return read;
      },
    },
  );
  const documentOf = (statute: PublicStatute | null) =>
    statute === null
      ? null
      : (sources.get(statute) ??
        panic("A resolved statute came from no page read."));

  switch (resolution.type) {
    case "unserved":
      notFound({ throw: true });
      return panic("TanStack Router did not throw a not-found response.");
    case "missing":
      return statuteNotFound();
    case "found":
      return await settleStatuteRoute({
        document: documentOf(resolution.statute),
        hash,
        params,
        queryClient,
        search,
        statute: resolution.statute,
        windowGap: null,
        work: resolution.work,
      });
    case "window-gap":
      return await settleStatuteRoute({
        document: null,
        hash,
        params,
        queryClient,
        search,
        statute: null,
        windowGap: resolution.versions,
        work: resolution.work,
      });
    default:
      resolution satisfies never;
      return panic(`Unhandled resolution: ${String(resolution)}`);
  }
};

export const createPublicStatuteHead = ({
  statute,
  versions,
  work,
}: PublicStatuteRouteData) => {
  const header = statute ?? work;
  // The canonical URL names the consolidation on screen, which a dated
  // request need not be the one the path was entered with.
  const path = createStatutePath(
    canonicalStatuteParams({ statute: header, versions }),
  );
  const canonicalUrl = createPublicLawCanonicalUrl(path);
  const label = statuteDisplayLabel(header).text;

  return createPublicLawHead({
    // A withdrawn version stays readable at its own address, but a search
    // engine must not offer it as the act.
    indexing: header.windowDisposition === "withdrawn" ? "noindex" : "default",
    description: label,
    jsonLd: createStatuteJsonLd({
      canonicalUrl,
      country: header.country,
      documentType: header.documentType,
      eli: header.eli,
      language: header.language,
      sourceUrl: header.sourceUrl,
      title: label,
      versionValidFrom: header.versionValidFrom,
    }),
    path,
    title: pageTitleLiteral(label),
    type: "article",
  });
};
