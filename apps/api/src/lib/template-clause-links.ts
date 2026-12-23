import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
/** Shared template-clause link operations used by the clause and template slices. */
import * as v from "valibot";

import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { isClauseSlotName } from "@stll/template-conditions";

import { anyOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { clauseVersions, templateClauses } from "@/api/db/schema";
import { status } from "@/api/http/status";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { validateClauseBodyDirectives } from "@/api/lib/clauses/clause-directives";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";

// ── Schemas ─────────────────────────────────────────

export const linkClauseBodySchema = v.object({
  clauseId: resourceIdSchema("clause"),
  variantId: v.optional(resourceIdSchema("clauseVariant")),
  slotName: v.optional(displayNameSchema({ maxLength: 128, allowEmpty: true })),
});

type LinkClauseBody = v.InferOutput<typeof linkClauseBodySchema>;

// ── Helpers ─────────────────────────────────────────

const verifyTemplateOwnership = async (
  scopedDb: ScopedDb,
  templateId: SafeId<"template">,
  organizationId: SafeId<"organization">,
) => {
  const template = await scopedDb((tx) =>
    tx.query.templates.findFirst({
      where: {
        id: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true },
    }),
  );

  return template;
};

type OutdatedCheckLink = {
  clause: { currentVersion: number } | null;
  clauseVersion: { version: number } | null;
};

/** A link is outdated when it pins a version older than the
 *  clause's current one. Deleted clauses are never outdated. */
export const isOutdatedLink = (link: OutdatedCheckLink): boolean =>
  link.clause !== null &&
  link.clauseVersion !== null &&
  link.clauseVersion.version < link.clause.currentVersion;

type VariantTombstoneLink = {
  clauseVariantId: SafeId<"clauseVariant"> | null;
  clauseVariantLabel: string | null;
};

/** The linked variant was deleted: the FK nulled `clauseVariantId`
 *  but the label snapshot taken at link time remains. */
export const isVariantDeleted = (link: VariantTombstoneLink): boolean =>
  link.clauseVariantId === null && link.clauseVariantLabel !== null;

// ── List linked clauses ─────────────────────────────

type ListTemplateClausesProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
};

export const listTemplateClausesHandler = async ({
  scopedDb,
  organizationId,
  templateId,
}: ListTemplateClausesProps) => {
  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, { message: "Template not found" });
  }

  const links = await scopedDb((tx) =>
    tx.query.templateClauses.findMany({
      where: {
        templateId: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: {
        id: true,
        clauseId: true,
        clauseVariantId: true,
        clauseVariantLabel: true,
        clauseVersionId: true,
        slotName: true,
        sortOrder: true,
        insertedAt: true,
      },
      with: {
        clause: {
          columns: {
            id: true,
            title: true,
            currentVersion: true,
          },
        },
        clauseVersion: {
          columns: {
            id: true,
            version: true,
          },
        },
        clauseVariant: {
          columns: {
            id: true,
            label: true,
          },
        },
      },
      orderBy: { sortOrder: "asc" },
      limit: LIMITS.templateClausesPerTemplate,
    }),
  );

  return {
    links: links.map((link) => ({
      id: link.id,
      clauseId: link.clauseId,
      clauseVariantId: link.clauseVariantId,
      clauseVariantLabel: link.clauseVariantLabel,
      clauseVersionId: link.clauseVersionId,
      slotName: link.slotName,
      sortOrder: link.sortOrder,
      insertedAt: link.insertedAt,
      clause: link.clause,
      clauseVersion: link.clauseVersion,
      clauseVariant: link.clauseVariant,
      isOutdated: isOutdatedLink(link),
      variantDeleted: isVariantDeleted(link),
    })),
  };
};

// ── Link clause to template ─────────────────────────

type LinkClauseProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  body: LinkClauseBody;
  recordAuditEvent: AuditRecorder;
};

export const linkClauseHandler = async ({
  scopedDb,
  organizationId,
  templateId,
  body,
  recordAuditEvent,
}: LinkClauseProps) => {
  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, { message: "Template not found" });
  }

  // Verify clause belongs to same organization
  const clause = await scopedDb((tx) =>
    tx.query.clauses.findFirst({
      where: {
        id: { eq: body.clauseId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true, currentVersion: true },
    }),
  );

  if (!clause) {
    return status(404, { message: "Clause not found" });
  }

  // Verify variant if specified; snapshot its label so a later
  // variant deletion leaves a detectable tombstone on the link.
  let variantLabel: string | null = null;
  const variantId = body.variantId;
  if (variantId) {
    const variant = await scopedDb((tx) =>
      tx.query.clauseVariants.findFirst({
        where: {
          id: { eq: variantId },
          clauseId: { eq: body.clauseId },
          organizationId: { eq: organizationId },
        },
        columns: { id: true, label: true },
      }),
    );

    if (!variant) {
      return status(404, {
        message: "Variant not found",
      });
    }

    variantLabel = variant.label;
  }

  // Find the current version snapshot
  const currentVersion = await scopedDb((tx) =>
    tx.query.clauseVersions.findFirst({
      where: {
        clauseId: { eq: body.clauseId },
        version: clause.currentVersion,
        organizationId: { eq: organizationId },
      },
      columns: { id: true },
    }),
  );

  // Advisory lock + count + insert in one transaction to
  // prevent TOCTOU race on the limit and duplicate sortOrder.
  const result = await scopedDb(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${templateId}))`,
    );

    const linkCount = await tx.$count(
      templateClauses,
      eq(templateClauses.templateId, templateId),
    );

    if (linkCount >= LIMITS.templateClausesPerTemplate) {
      return null;
    }

    const [row] = await tx
      .insert(templateClauses)
      .values({
        id: createSafeId<"templateClause">(),
        organizationId,
        templateId,
        clauseId: body.clauseId,
        clauseVariantId: body.variantId ?? null,
        clauseVariantLabel: variantLabel,
        clauseVersionId: currentVersion?.id ?? null,
        slotName: body.slotName ?? null,
        sortOrder: linkCount,
      })
      .returning({
        id: templateClauses.id,
        clauseId: templateClauses.clauseId,
        clauseVariantId: templateClauses.clauseVariantId,
        clauseVersionId: templateClauses.clauseVersionId,
        slotName: templateClauses.slotName,
        sortOrder: templateClauses.sortOrder,
        insertedAt: templateClauses.insertedAt,
      });

    if (row) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK,
        resourceId: row.id,
        changes: {
          created: {
            old: null,
            new: {
              templateId,
              clauseId: row.clauseId,
              clauseVariantId: row.clauseVariantId,
              clauseVersionId: row.clauseVersionId,
              slotName: row.slotName,
            },
          },
        },
      });
    }

    return row;
  });

  if (!result) {
    return status(400, {
      message: "Template clause limit reached",
    });
  }

  return result;
};

// ── Unlink ──────────────────────────────────────────

/** Names the link itself, so a client can tell it from a missing template. */
const linkNotFound = () =>
  status(404, {
    code: "template_clause_link_not_found" satisfies ApiRefusalCode,
    message: "Link not found",
  });

type UnlinkClauseProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  linkId: SafeId<"templateClause">;
  recordAuditEvent: AuditRecorder;
};

export const unlinkClauseHandler = async ({
  scopedDb,
  organizationId,
  templateId,
  linkId,
  recordAuditEvent,
}: UnlinkClauseProps) => {
  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, { message: "Template not found" });
  }

  const existing = await scopedDb((tx) =>
    tx.query.templateClauses.findFirst({
      where: {
        id: { eq: linkId },
        templateId: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: {
        id: true,
        clauseId: true,
        clauseVariantId: true,
        clauseVersionId: true,
        slotName: true,
      },
    }),
  );

  if (!existing) {
    return linkNotFound();
  }

  await scopedDb(async (tx) => {
    await tx
      .delete(templateClauses)
      .where(
        and(
          eq(templateClauses.id, linkId),
          eq(templateClauses.templateId, templateId),
        ),
      );

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK,
      resourceId: linkId,
      changes: {
        deleted: {
          old: {
            templateId,
            clauseId: existing.clauseId,
            clauseVariantId: existing.clauseVariantId,
            clauseVersionId: existing.clauseVersionId,
            slotName: existing.slotName,
          },
          new: null,
        },
      },
    });
  });

  return {};
};

// ── Sync to latest version ──────────────────────────

type SyncClauseProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  linkId: SafeId<"templateClause">;
  recordAuditEvent: AuditRecorder;
};

export const syncClauseHandler = async ({
  scopedDb,
  organizationId,
  templateId,
  linkId,
  recordAuditEvent,
}: SyncClauseProps) => {
  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, { message: "Template not found" });
  }

  const link = await scopedDb((tx) =>
    tx.query.templateClauses.findFirst({
      where: {
        id: { eq: linkId },
        templateId: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: {
        id: true,
        clauseId: true,
        clauseVersionId: true,
      },
    }),
  );

  if (!link) {
    return status(404, { message: "Link not found" });
  }

  const clauseId = link.clauseId;
  if (!clauseId) {
    return status(400, {
      message: "Clause has been deleted",
    });
  }

  // Verify clause still belongs to organization
  const clause = await scopedDb((tx) =>
    tx.query.clauses.findFirst({
      where: {
        id: { eq: clauseId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true, currentVersion: true },
    }),
  );

  if (!clause) {
    return status(404, { message: "Clause not found" });
  }

  const latestVersion = await scopedDb((tx) =>
    tx.query.clauseVersions.findFirst({
      where: {
        clauseId: { eq: clauseId },
        version: clause.currentVersion,
        organizationId: { eq: organizationId },
      },
      columns: { id: true, version: true, body: true },
    }),
  );

  if (!latestVersion) {
    return status(404, {
      message: "Version not found",
    });
  }

  const validation = validateClauseBodyDirectives(latestVersion.body);
  if (Result.isError(validation)) {
    const { code, message, hint, issues, retryable } = validation.error;
    return status(422, { code, message, hint, issues, retryable });
  }

  const updated = await scopedDb(async (tx) => {
    const [row] = await tx
      .update(templateClauses)
      .set({ clauseVersionId: latestVersion.id })
      .where(
        and(
          eq(templateClauses.id, linkId),
          eq(templateClauses.templateId, templateId),
        ),
      )
      .returning({
        id: templateClauses.id,
        clauseVersionId: templateClauses.clauseVersionId,
      });

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK,
      resourceId: linkId,
      changes: {
        clauseVersionId: {
          old: link.clauseVersionId,
          new: latestVersion.id,
        },
      },
      metadata: { syncedToVersion: latestVersion.version },
    });

    return row;
  });

  if (!updated) {
    panic("Failed to sync template clause link");
  }

  return updated;
};

// ── Rename slot ─────────────────────────────────────

type UpdateClauseSlotProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  linkId: SafeId<"templateClause">;
  slotName: string | null;
  recordAuditEvent: AuditRecorder;
};

/**
 * Rename (or clear) a link's `slotName`. The slot name is validated against
 * the `{{ clause("NAME") }}` marker grammar and must stay unique per template
 * (mirrors the partial unique index `template_clauses_template_slot_uidx`).
 */
export const updateClauseSlotHandler = async ({
  scopedDb,
  organizationId,
  templateId,
  linkId,
  slotName,
  recordAuditEvent,
}: UpdateClauseSlotProps) => {
  if (slotName !== null && !isClauseSlotName(slotName)) {
    return status(400, { message: "Invalid slot name" });
  }

  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, { message: "Template not found" });
  }

  const link = await scopedDb((tx) =>
    tx.query.templateClauses.findFirst({
      where: {
        id: { eq: linkId },
        templateId: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: {
        id: true,
        slotName: true,
      },
    }),
  );

  if (!link) {
    return linkNotFound();
  }

  // Enforce per-template slot uniqueness (matches the partial unique index).
  if (slotName !== null) {
    const conflicting = await scopedDb((tx) =>
      tx.query.templateClauses.findFirst({
        where: {
          templateId: { eq: templateId },
          slotName: { eq: slotName },
          organizationId: { eq: organizationId },
          id: { ne: linkId },
        },
        columns: { id: true },
      }),
    );

    if (conflicting) {
      return status(409, { message: "Slot name already in use" });
    }
  }

  let updated: { id: string; slotName: string | null } | undefined;
  try {
    updated = await scopedDb(async (tx) => {
      const [row] = await tx
        .update(templateClauses)
        .set({ slotName })
        .where(
          and(
            eq(templateClauses.id, linkId),
            eq(templateClauses.templateId, templateId),
          ),
        )
        .returning({
          id: templateClauses.id,
          slotName: templateClauses.slotName,
        });

      // A concurrent unlink between the read and this write leaves zero rows;
      // do not record an audit UPDATE for a link that no longer exists.
      if (!row) {
        return undefined;
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK,
        resourceId: linkId,
        changes: {
          slotName: {
            old: link.slotName,
            new: slotName,
          },
        },
      });

      return row;
    });
  } catch (error) {
    // A concurrent rename can slip past the pre-check above and land on the
    // partial unique index (templateId, slotName); surface it as the same
    // conflict the pre-check reports instead of a 500.
    if (getPgErrorCode(error) === PG_ERROR.UNIQUE_VIOLATION) {
      return status(409, { message: "Slot name already in use" });
    }
    throw error;
  }

  if (!updated) {
    return linkNotFound();
  }

  return updated;
};

// ── Sync all outdated links ─────────────────────────

type SyncAllClausesProps = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Re-pin every outdated link of a template to its clause's current
 * version. Runs in a single transaction (one `scopedDb` call) and
 * records the same audit event as the single-link sync, including
 * the synced version number, for each updated link.
 */
export const syncAllClausesHandler = async ({
  scopedDb,
  organizationId,
  templateId,
  recordAuditEvent,
}: SyncAllClausesProps) => {
  const template = await verifyTemplateOwnership(
    scopedDb,
    templateId,
    organizationId,
  );

  if (!template) {
    return status(404, { message: "Template not found" });
  }

  const syncedLinkIds = await scopedDb(async (tx) => {
    const links = await tx.query.templateClauses.findMany({
      where: {
        templateId: { eq: templateId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true, clauseId: true, clauseVersionId: true },
      with: {
        clause: { columns: { id: true, currentVersion: true } },
        clauseVersion: { columns: { version: true } },
      },
      limit: LIMITS.templateClausesPerTemplate,
    });

    const targetVersionByClauseId = new Map<SafeId<"clause">, number>();
    for (const link of links) {
      if (isOutdatedLink(link) && link.clauseId && link.clause) {
        targetVersionByClauseId.set(link.clauseId, link.clause.currentVersion);
      }
    }
    if (targetVersionByClauseId.size === 0) {
      return [];
    }

    const targetPredicates = [...targetVersionByClauseId].map(
      ([clauseId, version]) =>
        and(
          eq(clauseVersions.clauseId, clauseId),
          eq(clauseVersions.version, version),
        ),
    );
    const currentVersions = await tx
      .select({
        clauseId: clauseVersions.clauseId,
        id: clauseVersions.id,
        version: clauseVersions.version,
        body: clauseVersions.body,
      })
      .from(clauseVersions)
      .where(
        and(
          eq(clauseVersions.organizationId, organizationId),
          anyOf(targetPredicates),
        ),
      )
      .limit(targetVersionByClauseId.size);
    for (const { body } of currentVersions) {
      const validation = validateClauseBodyDirectives(body);
      if (Result.isError(validation)) {
        const { code, message, hint, issues, retryable } = validation.error;
        return status(422, { code, message, hint, issues, retryable });
      }
    }
    const currentVersionByClauseId = new Map(
      currentVersions.map((version) => [version.clauseId, version]),
    );

    const synced: SafeId<"templateClause">[] = [];
    // One bulk sync is one audit group: the events are recorded together
    // after the loop so they share a single groupId.
    const auditEvents: AuditEvent[] = [];
    const repointed: { link_id: string; clause_version_id: string }[] = [];

    for (const link of links) {
      if (!isOutdatedLink(link) || !link.clauseId || !link.clause) {
        continue;
      }

      const latestVersion = currentVersionByClauseId.get(link.clauseId);

      if (!latestVersion) {
        continue;
      }

      repointed.push({ link_id: link.id, clause_version_id: latestVersion.id });

      auditEvents.push({
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK,
        resourceId: link.id,
        changes: {
          clauseVersionId: {
            old: link.clauseVersionId,
            new: latestVersion.id,
          },
        },
        metadata: { syncedToVersion: latestVersion.version, bulkSync: true },
      });

      synced.push(link.id);
    }

    // Every outdated link is repointed by one statement: the new version ids
    // are already in hand, so a values join carries them in rather than the
    // sync costing a round trip per link. The template check stays on the
    // statement, so a link id from another template updates nothing.
    if (repointed.length > 0) {
      await tx.execute(sql`
        UPDATE ${templateClauses} AS target
           SET clause_version_id = repoint.clause_version_id
          FROM jsonb_to_recordset(${JSON.stringify(repointed)}::text::jsonb)
               AS repoint(link_id uuid, clause_version_id uuid)
         WHERE target.id = repoint.link_id
           AND target.template_id = ${templateId}`);
    }

    if (auditEvents.length > 0) {
      await recordAuditEvent(tx, auditEvents);
    }

    return synced;
  });

  if (!Array.isArray(syncedLinkIds)) {
    return syncedLinkIds;
  }
  return { syncedCount: syncedLinkIds.length };
};
