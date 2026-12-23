import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { clauses, clauseVariants } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { escapeCSV } from "@/api/lib/csv";
import { resourceIdSchema, uniqueItems } from "@/api/lib/custom-schema";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { LIMITS } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { isRecord } from "@/api/lib/type-guards";

import { buildClauseCategoryPath } from "./category-path";
import { deriveClauseSlug, serializeClauseTags } from "./clause-csv";
import type {
  ClauseExportItem,
  ClauseExportPayload,
  ClauseExportVariant,
} from "./import-export-schema";
import { normalizeClauseMetadata } from "./metadata";

const CLAUSE_LIBRARY_AUDIT_RESOURCE_ID = "clause-library";

/**
 * What to export. A selection names up to the export's row cap of clauses,
 * which no URL carries, so the request is a POST with the selection in its
 * body.
 */
const exportBodySchema = v.object({
  ids: v.optional(
    v.pipe(
      v.array(resourceIdSchema("clause")),
      v.minLength(1),
      v.maxLength(LIMITS.clausesPerOrganization),
      uniqueItems(),
    ),
  ),
  format: v.optional(v.picklist(["csv", "json"])),
});

type ExportProps = {
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  organizationId: SafeId<"organization">;
  body: v.InferOutput<typeof exportBodySchema>;
};

export const exportHandler = async function* ({
  safeDb,
  recordAuditEvent,
  organizationId,
  body,
}: ExportProps) {
  const conditions = [eq(clauses.organizationId, organizationId)];

  if (body.ids !== undefined) {
    conditions.push(inArray(clauses.id, body.ids));
  }

  const rows = yield* Result.await(
    safeDb(async (tx) =>
      boundedAll({
        invariant:
          "LIMITS.clausesPerOrganization (handlers/clauses/capacity.ts)",
        max: LIMITS.clausesPerOrganization,
        table: "clauses",
        query: (limit) =>
          tx
            .select({
              id: clauses.id,
              title: clauses.title,
              description: clauses.description,
              usageNotes: clauses.usageNotes,
              language: clauses.language,
              body: clauses.body,
              metadata: clauses.metadata,
              categoryId: clauses.categoryId,
            })
            .from(clauses)
            .where(allOf(conditions))
            .limit(limit),
      }),
    ),
  );

  const format = body.format ?? "json";
  yield* Result.await(
    safeDb(async (tx) => {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        resourceId: CLAUSE_LIBRARY_AUDIT_RESOURCE_ID,
        metadata: { format, count: rows.length },
      });
    }),
  );

  if (format === "csv") {
    const csvRows = ["slug,title,body,tags"];

    for (const row of rows) {
      let slug = "";
      let tags: string[] = [];
      const custom = isRecord(row.metadata) ? row.metadata.custom : undefined;
      if (isRecord(custom)) {
        slug = typeof custom["slug"] === "string" ? custom["slug"] : "";
        if (Array.isArray(custom["tags"])) {
          tags = custom["tags"].filter(
            (tag): tag is string => typeof tag === "string",
          );
        }
      }

      slug = deriveClauseSlug(row.title, row.id, slug);

      const bodyText = row.body.map(({ text }) => text).join("\n");

      csvRows.push(
        [
          escapeCSV(slug),
          escapeCSV(row.title),
          escapeCSV(bodyText),
          escapeCSV(serializeClauseTags(tags)),
        ].join(","),
      );
    }

    const csvContent = csvRows.join("\n");

    return Result.ok(
      secureDocumentResponse({
        body: csvContent,
        contentType: "text/csv",
        disposition: "attachment",
        fileName: sanitizeFilename("clauses-export.csv"),
      }),
    );
  }

  // Original JSON export format
  const allCategories = yield* Result.await(
    safeDb(async (tx) =>
      boundedAll({
        invariant: "LIMITS.clauseCategoriesCount (lib/db/category-creation.ts)",
        max: LIMITS.clauseCategoriesCount,
        table: "clause_categories",
        query: (limit) =>
          tx.query.clauseCategories.findMany({
            where: { organizationId: { eq: organizationId } },
            columns: { id: true, name: true, parentId: true },
            limit,
          }),
      }),
    ),
  );

  const clauseIds = rows.map((row) => row.id);
  const variantRows =
    clauseIds.length > 0
      ? yield* Result.await(
          safeDb((tx) =>
            tx
              .select({
                clauseId: clauseVariants.clauseId,
                label: clauseVariants.label,
                body: clauseVariants.body,
                sortOrder: clauseVariants.sortOrder,
              })
              .from(clauseVariants)
              .where(
                and(
                  eq(clauseVariants.organizationId, organizationId),
                  inArray(clauseVariants.clauseId, clauseIds),
                ),
              ),
          ),
        )
      : [];

  const variantsByClause = new Map<SafeId<"clause">, ClauseExportVariant[]>();
  for (const variant of variantRows.toSorted(
    (a, b) => a.sortOrder - b.sortOrder,
  )) {
    const storedVariants = variantsByClause.get(variant.clauseId);
    const list = arrayOrEmpty(storedVariants);
    list.push({ label: variant.label, body: variant.body });
    variantsByClause.set(variant.clauseId, list);
  }

  const categoryMap = new Map(allCategories.map((c) => [c.id, c]));

  const items: ClauseExportItem[] = rows.map((row) => ({
    title: row.title,
    description: row.description,
    usageNotes: row.usageNotes,
    language: row.language,
    body: row.body,
    variants: (() => {
      const storedVariants = variantsByClause.get(row.id);
      return arrayOrEmpty(storedVariants);
    })(),
    metadata: normalizeClauseMetadata(row.metadata) ?? null,
    categoryName: row.categoryId
      ? (categoryMap.get(row.categoryId)?.name ?? null)
      : null,
    categoryPath: buildClauseCategoryPath(categoryMap, row.categoryId),
  }));

  const payload: ClauseExportPayload = {
    version: 1,
    exportedAt: Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
    clauses: items,
  };

  return Result.ok(
    secureDocumentResponse({
      body: config.encodeJsonFile(payload),
      contentType: "application/json",
      disposition: "attachment",
      fileName: sanitizeFilename("clauses-export.json"),
    }),
  );
};

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Download the organization's clauses as a single file: JSON by default, " +
    "carrying each clause with its variants, metadata, and category path, or " +
    "CSV with slug, title, body text, and tags per clause. Pass ids, a list " +
    "of clause ids, to export a subset; the number of rows is capped. " +
    "The JSON form is exactly what clauses.import reads back.",
  permissions: { workspace: ["read"] },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  access: "read",
  encodeJsonFile: (payload: ClauseExportPayload) =>
    JSON.stringify(payload, null, 2),
  transport: {
    type: "file-response",
    response: { mediaTypes: ["text/csv", "application/json"] as const },
    alternative: {
      type: "partial",
      via: ["clauses.list", "clauses.get"],
      limitation:
        "returns the same clause data page by page; the single downloadable export file is not produced",
    },
  },
  aggregateMutation: {
    type: "independent",
    reason:
      "Reads the organization's clauses; writes only the export's audit record.",
  },
  body: exportBodySchema,
} satisfies HandlerConfig;

const exportClauses = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    return yield* exportHandler({
      safeDb,
      recordAuditEvent,
      organizationId: session.activeOrganizationId,
      body,
    });
  },
);

export default exportClauses;
