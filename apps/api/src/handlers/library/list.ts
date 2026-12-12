import { Result } from "better-result";
import { and, desc, eq, ilike, inArray } from "drizzle-orm";

import {
  libraryEditions,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { escapeLike } from "@/api/lib/escape-like";

import { listLibraryWorksQuerySchema } from "./schemas";

const MAX_WORKS_PER_PAGE = 200;
const MAX_EDITIONS_PER_PAGE = 1000;
const MAX_REVISIONS_PER_PAGE = 2000;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the organization's internal library works (commentaries, monographs, " +
    "textbooks, and manuals) with their editions and latest processing status.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  query: listLibraryWorksQuerySchema,
} satisfies HandlerConfig;

const listLibraryWorks = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const organizationId = session.activeOrganizationId;
    const search = query.q && query.q.length > 0 ? query.q : undefined;

    const works = yield* Result.await(
      safeDb(async (tx) => {
        const whereClause = search
          ? and(
              eq(libraryWorks.organizationId, organizationId),
              // sql-perf-allow: bounded by organization_id index and limit(200)
              ilike(libraryWorks.title, `%${escapeLike(search)}%`),
            )
          : eq(libraryWorks.organizationId, organizationId);

        return await tx
          .select()
          .from(libraryWorks)
          .where(whereClause)
          .orderBy(desc(libraryWorks.updatedAt), desc(libraryWorks.id))
          .limit(MAX_WORKS_PER_PAGE);
      }),
    );

    if (works.length === 0) {
      return Result.ok({ items: [] });
    }

    const workIds = works.map((work) => work.id);
    const { editions, revisions } = yield* Result.await(
      safeDb(async (tx) => {
        const editionRows = await tx
          .select()
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.organizationId, organizationId),
              inArray(libraryEditions.workId, workIds),
            ),
          )
          .orderBy(desc(libraryEditions.createdAt))
          .limit(MAX_EDITIONS_PER_PAGE);

        if (editionRows.length === 0) {
          return { editions: editionRows, revisions: [] };
        }

        const editionIds = editionRows.map((edition) => edition.id);
        const revisionRows = await tx
          .select({
            id: libraryRevisions.id,
            editionId: libraryRevisions.editionId,
            revisionNumber: libraryRevisions.revisionNumber,
            parseStatus: libraryRevisions.parseStatus,
            citationStatus: libraryRevisions.citationStatus,
            updatedAt: libraryRevisions.updatedAt,
          })
          .from(libraryRevisions)
          .where(
            and(
              eq(libraryRevisions.organizationId, organizationId),
              inArray(libraryRevisions.editionId, editionIds),
            ),
          )
          .orderBy(desc(libraryRevisions.revisionNumber))
          .limit(MAX_REVISIONS_PER_PAGE);

        return { editions: editionRows, revisions: revisionRows };
      }),
    );

    const latestRevisionByEdition = new Map<
      string,
      (typeof revisions)[number]
    >();
    for (const revision of revisions) {
      if (!latestRevisionByEdition.has(revision.editionId)) {
        latestRevisionByEdition.set(revision.editionId, revision);
      }
    }

    const editionsByWork = new Map<
      string,
      ((typeof editions)[number] & {
        latestRevision: (typeof revisions)[number] | null;
      })[]
    >();
    for (const edition of editions) {
      const bucket = arrayOrEmpty(editionsByWork.get(edition.workId));
      bucket.push({
        ...edition,
        latestRevision: latestRevisionByEdition.get(edition.id) ?? null,
      });
      editionsByWork.set(edition.workId, bucket);
    }

    return Result.ok({
      items: works.map((work) => ({
        ...work,
        editions: arrayOrEmpty(editionsByWork.get(work.id)),
      })),
    });
  },
);

export default listLibraryWorks;
