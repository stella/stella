import { Result } from "better-result";
import * as v from "valibot";

import { anonymizationBlacklistEntries } from "@/api/db/schema";
import { workspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { normalizeAnonymizationBlacklistEntries } from "@/api/lib/anonymization-blacklist";
import { loadWorkspaceAnonymizationTermsForWrite } from "@/api/lib/anonymization-write-cap";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const termSchema = v.object({
  canonical: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  variants: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
      v.maxLength(LIMITS.anonymizationBlacklistVariantsPerEntry),
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add always-mask terms to a matter's anonymization gazetteer, each with " +
    "a canonical form, a label, and optional spelling variants. Idempotent " +
    "per canonical form: a term the matter already holds is left as it is " +
    "and not counted as inserted. Refused when the batch would push the " +
    "matter past its term limit. Organization-wide terms are managed " +
    "separately.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: workspaceRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "anonymization_admin",
    consumesServices: false,
  },
  body: v.object({
    entries: v.pipe(v.array(termSchema), v.minLength(1), v.maxLength(100)),
  }),
} satisfies WorkspaceHandlerConfig;

/**
 * Create one or more workspace-scoped anonymization terms.
 * On canonical conflict within the workspace the entry is
 * left alone (idempotent re-add). Returns the number of
 * newly inserted rows.
 */
const createWorkspaceAnonymizationTerms = createSafeHandler(
  config,
  async function* ({
    body,
    safeDb,
    session,
    user,
    workspaceId,
    recordAuditEvent,
  }) {
    const normalized = normalizeAnonymizationBlacklistEntries(body.entries);
    if (Result.isError(normalized)) {
      return Result.err(normalized.error);
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        // Locks the workspace's term set for the rest of this
        // transaction, so the cap decision below sees every committed
        // sibling insert instead of racing one.
        const existing = await loadWorkspaceAnonymizationTermsForWrite(
          tx,
          workspaceId,
        );

        const existingByCanonical = new Map(
          existing.map((row) => [row.canonical.toLocaleLowerCase(), row]),
        );

        const toInsert = normalized.value.filter(
          (entry) =>
            !existingByCanonical.has(entry.canonical.toLocaleLowerCase()),
        );

        if (toInsert.length === 0) {
          return { type: "ok" as const, inserted: 0 };
        }

        if (
          existing.length + toInsert.length >
          LIMITS.anonymizationBlacklistEntriesPerWorkspace
        ) {
          return { type: "limit-exceeded" as const };
        }

        const rows = toInsert.map((entry) => ({
          id: createSafeId<"anonymizationBlacklistEntry">(),
          organizationId: session.activeOrganizationId,
          workspaceId,
          label: entry.label,
          canonical: entry.canonical,
          variants: entry.variants,
          enabled: entry.enabled,
          createdBy: user.id,
          updatedBy: user.id,
        }));

        await tx.insert(anonymizationBlacklistEntries).values(rows);

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: workspaceId,
          changes: {
            anonymizationTerms: {
              old: null,
              new: {
                added: rows.map((r) => ({
                  id: r.id,
                  canonical: r.canonical,
                  label: r.label,
                  variantCount: r.variants.length,
                })),
              },
            },
          },
        });

        return { type: "ok" as const, inserted: toInsert.length };
      }),
    );

    if (result.type === "limit-exceeded") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Workspace anonymization term limit reached",
        }),
      );
    }

    return Result.ok({ inserted: result.inserted });
  },
);

export default createWorkspaceAnonymizationTerms;
