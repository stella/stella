import { Result } from "better-result";
import { and, desc, eq, inArray } from "drizzle-orm";

import { LIBRARY_WORK_NOT_FOUND_CODE } from "@stll/api-contract/library";

import {
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { withContributors } from "@/api/lib/library/contributors";
import {
  LIBRARY_EDITION_COLUMNS,
  LIBRARY_WORK_COLUMNS,
} from "@/api/lib/library/library-columns";

import { libraryWorkParamsSchema } from "./schemas";

const MAX_EDITIONS_PER_WORK = 100;
const MAX_REVISIONS_PER_WORK = 500;
const MAX_JOBS_PER_WORK = 1000;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one internal library work with its editions, revisions, and durable ingestion job status. editionsTruncated says that more exist than are listed.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  params: libraryWorkParamsSchema,
} satisfies HandlerConfig;

const getLibraryWork = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params }) {
    const organizationId = session.activeOrganizationId;
    const { workId } = params;

    const data = yield* Result.await(
      safeDb(async (tx) => {
        const [work] = await tx
          .select(LIBRARY_WORK_COLUMNS)
          .from(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!work) {
          return null;
        }

        const editionsRead = await readCapped(
          tx
            .select(LIBRARY_EDITION_COLUMNS)
            .from(libraryEditions)
            .where(
              and(
                eq(libraryEditions.organizationId, organizationId),
                eq(libraryEditions.workId, work.id),
              ),
            )
            .orderBy(desc(libraryEditions.createdAt)),
          MAX_EDITIONS_PER_WORK,
        );
        const editions =
          editionsRead.type === "complete"
            ? editionsRead.rows
            : editionsRead.shown;

        if (editions.length === 0) {
          return {
            work,
            editions: [],
            editionsTruncated: false,
            revisions: [],
            jobs: [],
          };
        }

        const editionIds = editions.map((edition) => edition.id);
        const revisionsRead = await readCapped(
          tx
            .select()
            .from(libraryRevisions)
            .where(
              and(
                eq(libraryRevisions.organizationId, organizationId),
                inArray(libraryRevisions.editionId, editionIds),
              ),
            )
            .orderBy(desc(libraryRevisions.revisionNumber)),
          MAX_REVISIONS_PER_WORK,
        );

        const jobsRead = await readCapped(
          tx
            .select()
            .from(libraryIngestionJobs)
            .where(
              and(
                eq(libraryIngestionJobs.organizationId, organizationId),
                inArray(libraryIngestionJobs.editionId, editionIds),
              ),
            )
            .orderBy(desc(libraryIngestionJobs.createdAt)),
          MAX_JOBS_PER_WORK,
        );

        return {
          work,
          editions,
          editionsTruncated:
            editionsRead.type === "partial" ||
            revisionsRead.type === "partial" ||
            jobsRead.type === "partial",
          revisions:
            revisionsRead.type === "complete"
              ? revisionsRead.rows
              : revisionsRead.shown,
          jobs: jobsRead.type === "complete" ? jobsRead.rows : jobsRead.shown,
        };
      }),
    );

    if (!data) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }

    const jobsByRevision = new Map<string, (typeof data.jobs)[number][]>();
    for (const job of data.jobs) {
      const bucket = arrayOrEmpty(jobsByRevision.get(job.revisionId));
      bucket.push(job);
      jobsByRevision.set(job.revisionId, bucket);
    }

    const revisionsByEdition = new Map<
      string,
      ((typeof data.revisions)[number] & {
        jobs: (typeof data.jobs)[number][];
      })[]
    >();
    for (const revision of data.revisions) {
      const bucket = arrayOrEmpty(revisionsByEdition.get(revision.editionId));
      bucket.push({
        ...revision,
        jobs: arrayOrEmpty(jobsByRevision.get(revision.id)),
      });
      revisionsByEdition.set(revision.editionId, bucket);
    }

    return Result.ok({
      ...withContributors(data.work),
      /** Whether the book has editions, revisions or imports beyond the read. */
      editionsTruncated: data.editionsTruncated,
      editions: data.editions.map((edition) => ({
        ...edition,
        revisions: arrayOrEmpty(revisionsByEdition.get(edition.id)),
      })),
    });
  },
);

export default getLibraryWork;
