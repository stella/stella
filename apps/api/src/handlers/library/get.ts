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
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { libraryWorkParamsSchema } from "./schemas";

const MAX_EDITIONS_PER_WORK = 100;
const MAX_REVISIONS_PER_WORK = 500;
const MAX_JOBS_PER_WORK = 1000;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one internal library work with all editions, revisions, and durable ingestion job status.",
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
          .select()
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

        const editionsRead = await readBounded(
          tx
            .select()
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
          editionsRead.type === "complete" ? editionsRead.rows : [];

        if (editions.length === 0) {
          return { work, editions: [], revisions: [], jobs: [] };
        }

        const editionIds = editions.map((edition) => edition.id);
        const revisionsRead = await readBounded(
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
        const revisions =
          revisionsRead.type === "complete" ? revisionsRead.rows : [];

        const jobsRead = await readBounded(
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
        const jobs = jobsRead.type === "complete" ? jobsRead.rows : [];

        return { work, editions, revisions, jobs };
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
      ...data.work,
      editions: data.editions.map((edition) => ({
        ...edition,
        revisions: arrayOrEmpty(revisionsByEdition.get(edition.id)),
      })),
    });
  },
);

export default getLibraryWork;
