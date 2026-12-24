import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { resultTx } from "@/api/db/safe-db";
import {
  playbookDefinitions,
  type playbookDefinitionVersions,
} from "@/api/db/schema";
import { mapPlaybookDocumentTypeError } from "@/api/handlers/playbooks/assert-document-type";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { assertPositionsValid } from "@/api/lib/workflow/playbook-positions-validation";

type PlaybookVersionRow = typeof playbookDefinitionVersions.$inferSelect;

/** The version's content: what a restore copies back onto the definition. */
const RESTORED_VERSION_COLUMNS = {
  name: true,
  description: true,
  scope: true,
  positions: true,
} as const;

const UNRESTORED_VERSION_COLUMNS = [
  // The version's own identity and place in the history.
  "id",
  "organizationId",
  "playbookDefinitionId",
  "version",
  "source",
  // Who stored the version and when; the restore records its own editor.
  "createdAt",
  "createdBy",
] as const satisfies readonly (keyof PlaybookVersionRow)[];

type UnclassifiedVersionColumn = UnprojectedColumns<
  PlaybookVersionRow,
  typeof RESTORED_VERSION_COLUMNS,
  (typeof UNRESTORED_VERSION_COLUMNS)[number]
>;
type UnbackedRestoredColumn = UnbackedProjectionKeys<
  PlaybookVersionRow,
  typeof RESTORED_VERSION_COLUMNS,
  (typeof UNRESTORED_VERSION_COLUMNS)[number]
>;
true satisfies UnclassifiedVersionColumn extends never ? true : never;
true satisfies UnbackedRestoredColumn extends never ? true : never;

const restorePlaybookVersionParamsSchema = v.object({
  playbookId: resourceIdSchema("playbookDefinition"),
  version: numberFromString(v.pipe(v.number(), v.minValue(1))),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Restore a stored playbook version by copying its name, description, " +
    "scope, and positions back onto the definition. A restore counts as an " +
    "edit: the playbook returns to draft with its approval metadata cleared, " +
    "so it must be approved again before runs pick it up, and the stored " +
    "version itself is left untouched. The restored positions are validated " +
    "as an update would validate them, so a restore that would bring back a " +
    "source document the caller cannot read is refused.",
  permissions: { playbook: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: restorePlaybookVersionParamsSchema,
} satisfies HandlerConfig;

/**
 * Restore a stored approval-version snapshot: copy that version's
 * name/description/scope/positions back onto the definition. A restore is
 * itself an edit, so it always lands as a new `draft` (mirrors
 * `update-by-id.ts` reverting approval on any change) — it never re-approves
 * or reuses the source version's number. Because it is an edit, it gets the
 * same validation as an update: a source document that is in the snapshot but
 * not in the current definition counts as added by this caller, so the caller
 * must be able to read it. Otherwise the restore is refused.
 */
const restorePlaybookVersion = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    params,
    recordAuditEvent,
    getActiveWorkspaceIds,
  }) {
    const organizationId = session.activeOrganizationId;
    const playbookId = params.playbookId;

    const playbook = yield* Result.await(
      safeDb((tx) =>
        tx.query.playbookDefinitions.findFirst({
          where: {
            id: { eq: playbookId },
            organizationId: { eq: organizationId },
          },
          columns: { id: true, positions: true },
        }),
      ),
    );

    if (!playbook) {
      return Result.err(
        new HandlerError({ status: 404, message: "Playbook not found" }),
      );
    }

    const version = yield* Result.await(
      safeDb((tx) =>
        tx.query.playbookDefinitionVersions.findFirst({
          where: {
            playbookDefinitionId: { eq: playbookId },
            organizationId: { eq: organizationId },
            version: { eq: params.version },
          },
          columns: RESTORED_VERSION_COLUMNS,
        }),
      ),
    );

    if (!version) {
      return Result.err(
        new HandlerError({ status: 404, message: "Version not found" }),
      );
    }

    const accessibleWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    yield* Result.await(
      assertPositionsValid({
        safeDb,
        organizationId,
        accessibleWorkspaceIds,
        positions: version.positions,
        storedPositions: playbook.positions,
      }),
    );

    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const [restored] = await tx
          .update(playbookDefinitions)
          .set({
            ...version,
            // A restore produces a fresh draft; clear stale approval metadata
            // so it never carries the pre-restore approver/timestamp.
            status: "draft",
            approvedAt: null,
            approvedBy: null,
            ...libraryEdit(user.id),
          })
          .where(
            and(
              eq(playbookDefinitions.id, playbookId),
              eq(playbookDefinitions.organizationId, organizationId),
            ),
          )
          .returning({
            previousStatus: sql<
              (typeof playbookDefinitions.$inferSelect)["status"]
            >`old.status`,
          });
        if (!restored) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Playbook not found",
            }),
          );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
          resourceId: playbookId,
          changes: {
            status: { old: restored.previousStatus, new: "draft" },
            restoredFromVersion: { old: null, new: params.version },
          },
        });
        return Result.ok();
      }).then((result) => result.mapError(mapPlaybookDocumentTypeError)),
    );

    return Result.ok({ status: "draft" as const });
  },
);

export default restorePlaybookVersion;
