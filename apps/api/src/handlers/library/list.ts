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
import { readBounded } from "@/api/lib/db/read-bounded";
import { escapeLike } from "@/api/lib/escape-like";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

import { listLibraryWorksQuerySchema } from "./schemas";

type LibraryRevisionSummaryRow = typeof libraryRevisions.$inferSelect;
const UNPROJECTED_REVISION_SUMMARY_COLUMNS = [
  // Catalog listing exposes only status/number; heavy TOC/manifest/error fields load in edition detail.
  "organizationId",
  "processorVersion",
  "extractorVersion",
  "toc",
  "completenessManifest",
  "errorCode",
  "errorMessage",
  "createdAt",
] as const satisfies readonly (keyof LibraryRevisionSummaryRow)[];

const REVISION_SUMMARY_COLUMNS = {
  id: libraryRevisions.id,
  editionId: libraryRevisions.editionId,
  revisionNumber: libraryRevisions.revisionNumber,
  parseStatus: libraryRevisions.parseStatus,
  citationStatus: libraryRevisions.citationStatus,
  updatedAt: libraryRevisions.updatedAt,
};

type MissingRevisionSummaryColumn = UnprojectedColumns<
  LibraryRevisionSummaryRow,
  typeof REVISION_SUMMARY_COLUMNS,
  (typeof UNPROJECTED_REVISION_SUMMARY_COLUMNS)[number]
>;
type UnexpectedRevisionSummaryColumn = UnbackedProjectionKeys<
  LibraryRevisionSummaryRow,
  typeof REVISION_SUMMARY_COLUMNS,
  (typeof UNPROJECTED_REVISION_SUMMARY_COLUMNS)[number]
>;
true satisfies MissingRevisionSummaryColumn extends never ? true : never;
true satisfies UnexpectedRevisionSummaryColumn extends never ? true : never;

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
    const search =
      query.query && query.query.length > 0 ? query.query : undefined;

    const works = yield* Result.await(
      safeDb(async (tx) => {
        const whereClause = search
          ? and(
              eq(libraryWorks.organizationId, organizationId),
              // sql-perf-allow: bounded by organization_id index and limit(200)
              ilike(libraryWorks.title, `%${escapeLike(search)}%`),
            )
          : eq(libraryWorks.organizationId, organizationId);

        const worksRead = await readBounded(
          tx
            .select()
            .from(libraryWorks)
            .where(whereClause)
            .orderBy(desc(libraryWorks.updatedAt), desc(libraryWorks.id)),
          MAX_WORKS_PER_PAGE,
        );
        return worksRead.type === "complete" ? worksRead.rows : [];
      }),
    );

    if (works.length === 0) {
      return Result.ok({ items: [] });
    }

    const workIds = works.map((work) => work.id);
    const { editions, revisions } = yield* Result.await(
      safeDb(async (tx) => {
        const editionsRead = await readBounded(
          tx
            .select()
            .from(libraryEditions)
            .where(
              and(
                eq(libraryEditions.organizationId, organizationId),
                inArray(libraryEditions.workId, workIds),
              ),
            )
            .orderBy(desc(libraryEditions.createdAt)),
          MAX_EDITIONS_PER_PAGE,
        );
        const editionRows =
          editionsRead.type === "complete" ? editionsRead.rows : [];

        if (editionRows.length === 0) {
          return { editions: editionRows, revisions: [] };
        }

        const editionIds = editionRows.map((edition) => edition.id);
        const revisionsRead = await readBounded(
          tx
            .select(REVISION_SUMMARY_COLUMNS)
            .from(libraryRevisions)
            .where(
              and(
                eq(libraryRevisions.organizationId, organizationId),
                inArray(libraryRevisions.editionId, editionIds),
              ),
            )
            .orderBy(desc(libraryRevisions.revisionNumber)),
          MAX_REVISIONS_PER_PAGE,
        );
        const revisionRows =
          revisionsRead.type === "complete" ? revisionsRead.rows : [];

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
