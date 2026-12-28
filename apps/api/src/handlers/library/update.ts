import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_WORK_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  libraryPeopleColumns,
  withContributors,
} from "@/api/lib/library/contributors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import {
  libraryWorkParamsSchema,
  updateLibraryWorkBodySchema,
} from "./schemas";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Updates bibliographic metadata on a single internal library work row.",
  },
  description:
    "Update bibliographic metadata (title, people with their roles, kind, language, jurisdiction, primary act ELI) for an internal library work.",
  permissions: { libraryWork: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryWorkParamsSchema,
  body: updateLibraryWorkBodySchema,
} satisfies HandlerConfig;

const updateLibraryWork = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { workId } = params;

    const updated = yield* Result.await(
      safeDb(async (tx) => {
        const [existing] = await tx
          .select()
          .from(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!existing) {
          return null;
        }

        const [row] = await tx
          .update(libraryWorks)
          .set({
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...libraryPeopleColumns(body),
            ...(body.workKind !== undefined ? { workKind: body.workKind } : {}),
            ...(body.language !== undefined ? { language: body.language } : {}),
            ...(body.jurisdiction !== undefined
              ? { jurisdiction: body.jurisdiction }
              : {}),
            ...(body.primaryActEli !== undefined
              ? { primaryActEli: body.primaryActEli }
              : {}),
            ...libraryEdit(user.id),
          })
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .returning();

        if (!row) {
          return null;
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: row.id,
          changes: {
            title: { old: existing.title, new: row.title },
            contributors: {
              old: withContributors(existing).contributors,
              new: withContributors(row).contributors,
            },
            workKind: { old: existing.workKind, new: row.workKind },
            primaryActEli: {
              old: existing.primaryActEli,
              new: row.primaryActEli,
            },
          },
        });

        return row;
      }),
    );

    if (!updated) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }

    return Result.ok(withContributors(updated));
  },
);

export default updateLibraryWork;
