import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_EDITION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { libraryEditions, libraryEditorialCoverages } from "@/api/db/schema";
import {
  libraryEditionParamsSchema,
  setLibraryEditorialCoveragesBodySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { normalizeLibraryEli } from "@/api/lib/library/extract-citations";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Replaces human-reviewed editorial coverage rows for a single library edition.",
  },
  description:
    "Update the human-reviewed editorial provision coverage mappings for a library edition.",
  permissions: { libraryWork: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryEditionParamsSchema,
  body: setLibraryEditorialCoveragesBodySchema,
} satisfies HandlerConfig;

const setLibraryEditorialCoverages = createSafeRootHandler(
  config,
  async function* ({ body, params, recordAuditEvent, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const { editionId } = params;

    const editionExists = yield* Result.await(
      safeDb(async (tx) => {
        const [row] = await tx
          .select({ id: libraryEditions.id })
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.id, editionId),
              eq(libraryEditions.organizationId, organizationId),
            ),
          )
          .limit(1);
        return row !== undefined;
      }),
    );

    if (!editionExists) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_EDITION_NOT_FOUND_CODE,
          message: "Library edition not found",
        }),
      );
    }

    const deduped = new Map<
      string,
      {
        sectionSlug: string;
        targetJurisdiction: string;
        targetEli: string;
        targetProvisionAnchor: string;
        rangeLabel: string | null;
      }
    >();
    for (const item of body.items) {
      const normalizedEli = normalizeLibraryEli(item.targetEli);
      const jurisdiction = item.targetJurisdiction.toUpperCase();
      const key = `${item.sectionSlug}|${jurisdiction}|${normalizedEli}|${item.targetProvisionAnchor}`;
      deduped.set(key, {
        sectionSlug: item.sectionSlug,
        targetJurisdiction: jurisdiction,
        targetEli: normalizedEli,
        targetProvisionAnchor: item.targetProvisionAnchor,
        rangeLabel: item.rangeLabel ?? null,
      });
    }

    const rows = [...deduped.values()];

    yield* Result.await(
      safeDb(async (tx) => {
        await tx
          .delete(libraryEditorialCoverages)
          .where(
            and(
              eq(libraryEditorialCoverages.organizationId, organizationId),
              eq(libraryEditorialCoverages.editionId, editionId),
            ),
          );

        if (rows.length > 0) {
          await tx.insert(libraryEditorialCoverages).values(
            rows.map((row) => ({
              id: createSafeId<"libraryEditorialCoverage">(),
              organizationId,
              editionId,
              sectionSlug: row.sectionSlug,
              targetJurisdiction: row.targetJurisdiction,
              targetEli: row.targetEli,
              targetProvisionAnchor: row.targetProvisionAnchor,
              coverageSource: "editorial_review" as const,
              rangeLabel: row.rangeLabel,
              reviewedBy: user.id,
            })),
          );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
          resourceId: editionId,
          metadata: { coverageCount: String(rows.length) },
        });
      }),
    );

    return Result.ok({ count: rows.length });
  },
);

export default setLibraryEditorialCoverages;
