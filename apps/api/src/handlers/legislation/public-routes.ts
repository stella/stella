import { Result } from "better-result";
import * as v from "valibot";

import { documentWindowQuerySchema } from "@stll/legal-ast/document-window";

import {
  readStatuteByEliHandler,
  readStatuteByEliQuerySchema,
} from "@/api/handlers/legislation/by-eli";
import {
  readStatuteBySlugHandler,
  readStatuteBySlugParamsSchema,
  readStatuteBySlugQuerySchema,
} from "@/api/handlers/legislation/by-slug";
import {
  legislationFacetsSuccessResponseSchema,
  legislationShelfSuccessResponseSchema,
  listStatutesSuccessResponseSchema,
  publisherWindowInconsistentResponseSchema,
  resolveStatutesSuccessResponseSchema,
  statuteSitemapShardsSuccessResponseSchema,
  statuteSitemapStatutesSuccessResponseSchema,
} from "@/api/handlers/legislation/catalog-response";
import {
  legislationFacetsQuerySchema,
  readLegislationFacetsHandler,
} from "@/api/handlers/legislation/facets";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  listStatutesHandler,
  listStatutesQuerySchema,
} from "@/api/handlers/legislation/list";
import {
  provisionHistoryParamsSchema,
  provisionHistoryQuerySchema,
  readProvisionHistoryHandler,
} from "@/api/handlers/legislation/provision-history";
import readProvisionPreview from "@/api/handlers/legislation/provision-preview";
import searchPublicStatutes from "@/api/handlers/legislation/public-search";
import {
  provisionHistorySuccessResponseSchema,
  statuteReaderSuccessResponseSchema,
  statuteVersionsSuccessResponseSchema,
} from "@/api/handlers/legislation/reader-response";
import {
  resolveStatutesBodySchema,
  resolveStatutesHandler,
} from "@/api/handlers/legislation/resolve";
import {
  legislationShelfQuerySchema,
  readLegislationShelfHandler,
} from "@/api/handlers/legislation/shelf";
import {
  listStatuteSitemapShardsHandler,
  listStatuteSitemapStatutesHandler,
  sitemapShardStatutesQuerySchema,
} from "@/api/handlers/legislation/sitemap";
import {
  listStatuteVersionsHandler,
  listStatuteVersionsParamsSchema,
  listStatuteVersionsQuerySchema,
} from "@/api/handlers/legislation/versions";
import { routes } from "@/api/http/route";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withPublicCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { liveReadAdmissionOf } from "@/api/lib/rate-limit/public-corpus-live-read";
import { safePublicHandlerErrorOrStatusTextResponseSchema } from "@/api/lib/search/public-error-response";

const listStatutes = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        listStatutesSuccessResponseSchema,
      ),
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    query: listStatutesQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () => await listStatutesHandler(query, legislationPublicReadDb),
      ),
    );

    return Result.ok(response);
  },
);

const readLegislationShelf = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        legislationShelfSuccessResponseSchema,
      ),
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    query: legislationShelfQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readLegislationShelfHandler(query, legislationPublicReadDb),
      ),
    );

    return Result.ok(response);
  },
);

const readLegislationFacets = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        legislationFacetsSuccessResponseSchema,
      ),
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    query: legislationFacetsQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readLegislationFacetsHandler(query, legislationPublicReadDb),
      ),
    );

    return Result.ok(response);
  },
);

const resolveStatutes = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: safePublicHandlerResponseSchemasWithStatusText(
      resolveStatutesSuccessResponseSchema,
    ),
    // The batch form of `by-eli`: one read per Work is what `read_statute`
    // already answers, so an agent gains nothing from a second tool.
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "read_statute" },
    cache: { kind: "none" },
    body: resolveStatutesBodySchema,
  },
  async function* ({ body }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () => await resolveStatutesHandler(body, legislationPublicReadDb),
      ),
    );

    return Result.ok(response);
  },
);

const readStatuteBySlug = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: withPublicCountryUnavailable({
      ...safePublicHandlerResponseSchemasWithStatusText(
        statuteReaderSuccessResponseSchema,
      ),
      404: v.union([
        safePublicHandlerErrorOrStatusTextResponseSchema,
        publisherWindowInconsistentResponseSchema,
      ]),
    }),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    params: readStatuteBySlugParamsSchema,
    query: readStatuteBySlugQuerySchema,
  },
  async function* ({ params, query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readStatuteBySlugHandler({
            legislationDb: legislationPublicReadDb,
            params,
            query,
          }),
      ),
    );

    return Result.ok(response);
  },
);

const readStatute = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: safePublicHandlerResponseSchemasWithStatusText(
      statuteReaderSuccessResponseSchema,
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "read_statute" },
    cache: { kind: "none" },
    params: v.object({ documentId: resourceIdSchema("legislationDocument") }),
    query: v.object({ window: documentWindowQuerySchema }),
  },
  async function* ({ params: { documentId }, query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readPublicLegislationHandler(
            documentId,
            legislationPublicReadDb,
            "pages",
            query.window,
          ),
      ),
    );

    return Result.ok(response);
  },
);

const listStatuteVersions = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: safePublicHandlerResponseSchemasWithStatusText(
      statuteVersionsSuccessResponseSchema,
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "read_statute" },
    cache: { kind: "none" },
    params: listStatuteVersionsParamsSchema,
    query: listStatuteVersionsQuerySchema,
  },
  async function* ({ params: { documentId }, query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await listStatuteVersionsHandler({
            documentId,
            query,
            legislationDb: legislationPublicReadDb,
            surface: "pages",
          }),
      ),
    );

    return Result.ok(response);
  },
);

const readProvisionHistory = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: safePublicHandlerResponseSchemasWithStatusText(
      provisionHistorySuccessResponseSchema,
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "tool", name: "read_provision_history" },
    cache: { kind: "none" },
    params: provisionHistoryParamsSchema,
    query: provisionHistoryQuerySchema,
  },
  async function* ({ params: { documentId, anchor }, query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readProvisionHistoryHandler({
            documentId,
            anchor,
            query,
            legislationDb: legislationPublicReadDb,
            surface: "pages",
          }),
      ),
    );

    return Result.ok(response);
  },
);

const listStatuteSitemapShards = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: safePublicHandlerResponseSchemasWithStatusText(
      statuteSitemapShardsSuccessResponseSchema,
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
  },
  async function* () {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await listStatuteSitemapShardsHandler(legislationPublicReadDb),
      ),
    );

    return Result.ok(response);
  },
);

const listStatuteSitemapStatutes = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        statuteSitemapStatutesSuccessResponseSchema,
      ),
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    query: sitemapShardStatutesQuerySchema,
  },
  async function* ({ query, request }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await listStatuteSitemapStatutesHandler(
            query,
            legislationPublicReadDb,
            { admitLiveRead: liveReadAdmissionOf(request) },
          ),
      ),
    );

    return Result.ok(response);
  },
);

/**
 * Public-read routes: no auth, no session, no organization context.
 * Only sources cleared for redistribution are readable.
 */
export const createPublicLegislationRoute = (db: LegislationReadDb) => {
  const readStatuteByEli = createSafeBoundedPublicHandler(
    {
      effect: "unverified",
      contract: "patch",
      response: {
        ...safePublicHandlerResponseSchemasWithStatusText(
          statuteReaderSuccessResponseSchema,
        ),
        404: v.union([
          safePublicHandlerErrorOrStatusTextResponseSchema,
          publisherWindowInconsistentResponseSchema,
        ]),
      },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "covered", by: "read_statute" },
      cache: { kind: "none" },
      query: readStatuteByEliQuerySchema,
    },
    async function* ({ query }) {
      const response = yield* Result.await(
        Result.tryPromise(async () => await readStatuteByEliHandler(query, db)),
      );

      return Result.ok(response);
    },
  );

  return routes(
    {
      "/statutes": { GET: listStatutes },
      "/statutes/search": { POST: searchPublicStatutes },
      "/statutes/shelf": { GET: readLegislationShelf },
      "/statutes/facets": { GET: readLegislationFacets },
      "/statutes/by-eli": { GET: readStatuteByEli },
      "/statutes/resolve": { POST: resolveStatutes },
      "/statutes/by-slug/:slug": { GET: readStatuteBySlug },
      "/statutes/:documentId": { GET: readStatute },
      "/statutes/:documentId/versions": { GET: listStatuteVersions },
      "/statutes/:documentId/provisions/:anchor/preview": {
        GET: readProvisionPreview,
      },
      "/statutes/:documentId/provisions/:anchor/history": {
        GET: readProvisionHistory,
      },
      "/sitemap/shards": { GET: listStatuteSitemapShards },
      "/sitemap/statutes/shard": { GET: listStatuteSitemapStatutes },
    },
    {
      prefix: "/law",
      deployment: { type: "flag", flag: "FEATURE_PUBLIC_LAW" },
    },
  );
};
export const publicLegislationRoute = createPublicLegislationRoute(
  legislationPublicReadDb,
);
