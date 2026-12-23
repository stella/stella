import { panic, Result } from "better-result";

import { libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  libraryPeopleColumns,
  withContributors,
} from "@/api/lib/library/contributors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { createLibraryWorkBodySchema } from "./schemas";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Creates a standalone internal library work row scoped to the active organization.",
  },
  description:
    "Create an internal library work (statutory commentary, monograph, textbook, or manual) for the active organization.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  body: createLibraryWorkBodySchema,
} satisfies HandlerConfig;

const createLibraryWork = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const workId = createSafeId<"libraryWork">();

    const created = yield* Result.await(
      safeDb(async (tx) => {
        const [row] = await tx
          .insert(libraryWorks)
          .values({
            id: workId,
            organizationId,
            title: body.title,
            ...libraryPeopleColumns(body),
            workKind: body.workKind ?? "commentary",
            language: body.language ?? null,
            jurisdiction: body.jurisdiction ?? null,
            primaryActEli: body.primaryActEli ?? null,
            createdBy: user.id,
            updatedBy: user.id,
          })
          .returning();

        if (!row) {
          return panic("Library work insert returned no row");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: row.id,
          changes: {
            created: {
              old: null,
              new: {
                title: row.title,
                workKind: row.workKind,
                jurisdiction: row.jurisdiction,
                primaryActEli: row.primaryActEli,
              },
            },
          },
        });

        return row;
      }),
    );

    return Result.ok(withContributors(created));
  },
);

export default createLibraryWork;
