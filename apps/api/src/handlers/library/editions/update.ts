import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_EDITION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { lockLibraryWork } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  libraryPeopleColumns,
  withContributors,
} from "@/api/lib/library/contributors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import {
  libraryEditionParamsSchema,
  updateLibraryEditionBodySchema,
} from "../schemas";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Updates bibliographic columns of one edition and of its work in one transaction, under the lock of the work.",
  },
  description:
    "Correct what the library says of a book: its title and people with their roles, and the edition's label, year, publisher, place of publication and ISBN. Fields left out stay as they are.",
  permissions: { libraryWork: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryEditionParamsSchema,
  body: updateLibraryEditionBodySchema,
} satisfies HandlerConfig;

const updateLibraryEdition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { title, contributors } = body;
    const inOrganization = and(
      eq(libraryEditions.id, params.editionId),
      eq(libraryEditions.organizationId, organizationId),
    );

    const updated = yield* Result.await(
      safeDb(async (tx) => {
        const [target] = await tx
          .select({ workId: libraryEditions.workId })
          .from(libraryEditions)
          .where(inOrganization)
          .limit(1);
        if (
          !target ||
          !(await lockLibraryWork(tx, {
            organizationId,
            workId: target.workId,
          }))
        ) {
          return null;
        }
        const [before] = await tx
          .select({ edition: libraryEditions, work: libraryWorks })
          .from(libraryEditions)
          .innerJoin(
            libraryWorks,
            and(
              eq(libraryWorks.id, libraryEditions.workId),
              eq(libraryWorks.organizationId, libraryEditions.organizationId),
            ),
          )
          .where(inOrganization)
          .limit(1);
        if (!before) {
          return null;
        }

        const stamp = libraryEdit(user.id);
        // The list is ordered by the work's last change, so a change of the
        // edition alone counts as one of the work.
        const [work] = await tx
          .update(libraryWorks)
          .set({
            ...(title === undefined ? {} : { title }),
            ...libraryPeopleColumns({ contributors }),
            ...stamp,
          })
          .where(
            and(
              eq(libraryWorks.id, before.work.id),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .returning();
        const [edition] = await tx
          .update(libraryEditions)
          .set({
            ...(body.editionLabel === undefined
              ? {}
              : { editionLabel: body.editionLabel }),
            ...(body.publicationYear === undefined
              ? {}
              : { publicationYear: body.publicationYear }),
            ...(body.publisher === undefined
              ? {}
              : { publisher: body.publisher }),
            ...(body.publicationPlace === undefined
              ? {}
              : { publicationPlace: body.publicationPlace }),
            ...(body.isbn === undefined ? {} : { isbn: body.isbn }),
            updatedAt: stamp.updatedAt,
            updatedBy: stamp.updatedBy,
          })
          .where(inOrganization)
          .returning();
        if (!work || !edition) {
          return panic("A locked library edition was not updated");
        }

        const described = ({
          edition: { editionLabel, publicationYear, publisher, ...of },
          work: book,
        }: typeof before) => ({
          title: book.title,
          contributors: withContributors(book).contributors,
          editionLabel,
          publicationYear,
          publisher,
          publicationPlace: of.publicationPlace,
          isbn: of.isbn,
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
          resourceId: edition.id,
          changes: {
            details: {
              old: described(before),
              new: described({ edition, work }),
            },
          },
        });
        return { edition, work: withContributors(work) };
      }),
    );

    if (!updated) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_EDITION_NOT_FOUND_CODE,
          message: "Library edition not found",
        }),
      );
    }
    return Result.ok(updated);
  },
);

export default updateLibraryEdition;
