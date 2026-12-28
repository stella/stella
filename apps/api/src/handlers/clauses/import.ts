import { Result } from "better-result";
import * as v from "valibot";

import { CSV_PARSE_STATUS, parseCSV } from "@stll/spreadsheet/csv";

import type { SafeDb } from "@/api/db/safe-db";
import { resultTx } from "@/api/db/safe-db";
import { clauseCategories, clauses, clauseVersions } from "@/api/db/schema";
import { clauseAndCategoryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  inspectLegacyClauseDirectives,
  validateClauseBodyDirectives,
} from "@/api/lib/clauses/clause-directives";
import type { ClauseDirectiveWarning } from "@/api/lib/clauses/clause-directives";
import type { ClauseParagraph } from "@/api/lib/clauses/types";
import { fileSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";

import { lockClauseCapacity } from "./capacity";
import { deriveClauseSlug, parseClauseTags } from "./clause-csv";
import { isClauseExportPayload } from "./import-export-schema";
import { normalizeClauseMetadata } from "./metadata";
import { buildClauseSearchVector } from "./search-vector";
import { insertClauseVariants } from "./variant-insert";

const importBodySchema = v.object({
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.dataImport }),
});

const CLAUSE_CSV_TEXT_LIMIT = 256;

type ImportProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: { file: File };
  recordAuditEvent: AuditRecorder;
};

export const importHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  body: { file },
  recordAuditEvent,
}: ImportProps) {
  const text = await file.text();
  const clauseWarnings: ClauseDirectiveWarning[] = [];
  const errors: string[] = [];

  // Try parsing as JSON first
  const parseJsonResult = Result.try((): unknown => JSON.parse(text));
  if (!Result.isError(parseJsonResult)) {
    const parsed = parseJsonResult.value;
    if (!isClauseExportPayload(parsed)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invalid clause export format. Expected version 1.",
        }),
      );
    }

    if (parsed.clauses.length > LIMITS.clausesPerOrganization) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Too many clauses. Maximum ${LIMITS.clausesPerOrganization} per import.`,
        }),
      );
    }

    if (parsed.clauses.length === 0) {
      return Result.ok({ created: 0, skipped: 0, errors, clauseWarnings });
    }

    for (const item of parsed.clauses) {
      const warning = inspectLegacyClauseDirectives(item.body, {
        clauseName: item.title,
        version: 1,
      });
      if (warning !== undefined) {
        clauseWarnings.push(warning);
      }
      if (item.variants === undefined) {
        continue;
      }
      for (const variant of item.variants) {
        const variantWarning = inspectLegacyClauseDirectives(variant.body, {
          clauseName: `${item.title} (${variant.label})`,
          version: null,
        });
        if (variantWarning !== undefined) {
          clauseWarnings.push(variantWarning);
        }
      }
    }

    const result = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const capacity = await lockClauseCapacity(tx, organizationId);
        if (capacity.isErr()) {
          return capacity;
        }
        const allCategories = await tx.query.clauseCategories.findMany({
          where: { organizationId: { eq: organizationId } },
          columns: { id: true, name: true, parentId: true },
          limit: LIMITS.clauseCategoriesCount,
        });

        const toProcess = parsed.clauses.slice(0, capacity.value);
        const skipped = parsed.clauses.length - toProcess.length;
        const categoriesToInsert: ((typeof allCategories)[number] & {
          organizationId: SafeId<"organization">;
        })[] = [];
        const categoryAuditEvents: AuditEvent[] = [];

        const importErrors: string[] = [];

        const prepared = toProcess.map((item) => {
          const { categoryName, categoryPath, title } = item;
          // Older exports only identified a root by name. Never match a
          // namesake in another branch or create a partial path at capacity.
          const path = categoryPath ?? (categoryName ? [categoryName] : []);
          let parentId: SafeId<"clauseCategory"> | null = null;
          for (const [index, name] of path.entries()) {
            const key = name.toLowerCase();
            const branch: SafeId<"clauseCategory"> | null = parentId;
            const matches: typeof allCategories = allCategories.filter(
              (category) =>
                category.parentId === branch &&
                category.name.toLowerCase() === key,
            );
            if (matches.length > 1) {
              importErrors.push(
                `Clause "${title}": imported without a category because the path is ambiguous.`,
              );
              parentId = null;
              break;
            }
            const existing = matches.at(0);
            if (existing) {
              parentId = existing.id;
              continue;
            }
            if (
              allCategories.length + path.length - index >
              LIMITS.clauseCategoriesCount
            ) {
              importErrors.push(
                `Clause "${title}": imported without a category because the category limit would be exceeded.`,
              );
              parentId = null;
              break;
            }
            const id = createSafeId<"clauseCategory">();
            const category = { id, name, parentId, organizationId };
            categoriesToInsert.push(category);
            allCategories.push(category);
            categoryAuditEvents.push({
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_CATEGORY,
              resourceId: id,
              changes: { created: { old: null, new: { name, parentId } } },
              metadata: { source: "import" },
            });
            parentId = id;
          }
          const categoryId = parentId;
          const clauseId = createSafeId<"clause">();
          const allVariants = arrayOrEmpty(item.variants);
          const variants = allVariants.slice(0, LIMITS.clauseVariantsPerClause);
          if (allVariants.length > variants.length) {
            importErrors.push(
              `Clause "${item.title}": kept ${variants.length} of ${allVariants.length} variants (max ${LIMITS.clauseVariantsPerClause} per clause).`,
            );
          }

          return {
            auditEvent: {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
              resourceId: clauseId,
              changes: {
                created: {
                  old: null,
                  new: {
                    title: item.title,
                    categoryId,
                    language: item.language ?? null,
                    currentVersion: 1,
                  },
                },
              },
              metadata: { source: "import" },
            } satisfies AuditEvent,
            clause: {
              id: clauseId,
              organizationId,
              categoryId,
              title: item.title,
              description: item.description ?? null,
              usageNotes: item.usageNotes ?? null,
              language: item.language ?? null,
              body: item.body,
              metadata: normalizeClauseMetadata(item.metadata) ?? null,
              searchVector: buildClauseSearchVector(
                item.title,
                item.description,
                item.body,
              ),
              currentVersion: 1,
              createdBy: userId,
            },
            variants: variants.map((variant) => ({
              clauseId,
              label: variant.label,
              body: variant.body,
            })),
            version: {
              id: createSafeId<"clauseVersion">(),
              organizationId,
              clauseId,
              version: 1,
              body: item.body,
            },
          };
        });

        if (categoriesToInsert.length > 0) {
          await tx.insert(clauseCategories).values(categoriesToInsert);
        }

        await tx
          .insert(clauses)
          .values(
            prepared.map(({ clause }) => ({ ...clause, updatedBy: userId })),
          );
        await tx
          .insert(clauseVersions)
          .values(prepared.map(({ version }) => version));

        const variantResult = await insertClauseVariants({
          tx,
          organizationId,
          variants: prepared.flatMap((item) => item.variants),
          recordAuditEvent,
        });
        if (variantResult.isErr()) {
          return variantResult;
        }

        await recordAuditEvent(tx, [
          ...categoryAuditEvents,
          ...prepared.map(({ auditEvent }) => auditEvent),
        ]);

        return Result.ok({
          created: prepared.length,
          skipped,
          errors: importErrors,
          clauseWarnings,
        });
      }),
    );

    return Result.ok(result);
  }

  const csvResult = parseCSV(text, {
    // The CSV parser counts the header as a record.
    maxRows: LIMITS.clausesPerOrganization + 1,
  });
  if (csvResult.status === CSV_PARSE_STATUS.INVALID) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid CSV file" }),
    );
  }

  const parsedRows = csvResult.rows;
  const firstRow = parsedRows.at(0);
  if (!firstRow) {
    return Result.err(
      new HandlerError({ status: 400, message: "Empty CSV file" }),
    );
  }

  const headers = firstRow.map((header, index) => {
    const normalized = index === 0 ? header.replace(/^\uFEFF/u, "") : header;
    return normalized.trim().toLowerCase();
  });
  const slugIndex = headers.indexOf("slug");
  const titleIndex = headers.indexOf("title");
  const bodyIndex = headers.indexOf("body");
  const tagsIndex = headers.indexOf("tags");

  if (
    slugIndex === -1 ||
    titleIndex === -1 ||
    bodyIndex === -1 ||
    tagsIndex === -1
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message:
          "Missing required CSV headers. Required: slug, title, body, tags",
      }),
    );
  }

  const dataRows = parsedRows.slice(1);
  if (csvResult.status === CSV_PARSE_STATUS.ROW_LIMIT_EXCEEDED) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Too many clauses. Maximum ${LIMITS.clausesPerOrganization} per import.`,
      }),
    );
  }

  if (dataRows.length === 0) {
    return Result.ok({ created: 0, skipped: 0, errors, clauseWarnings });
  }

  // Validate all rows prior to initiating database transactions
  for (const [index, row] of dataRows.entries()) {
    if (row.length !== headers.length) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Row ${index + 2}: Expected ${headers.length} columns, received ${row.length}`,
        }),
      );
    }

    const titleVal = row[titleIndex]?.trim() ?? "";
    const bodyVal = row[bodyIndex]?.trim() ?? "";
    const slugVal = row[slugIndex]?.trim() ?? "";

    if (!titleVal || titleVal.length > CLAUSE_CSV_TEXT_LIMIT) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Row ${index + 2}: Title is required and must be under ${CLAUSE_CSV_TEXT_LIMIT} characters`,
        }),
      );
    }

    if (!bodyVal) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Row ${index + 2}: Body is required`,
        }),
      );
    }

    yield* validateClauseBodyDirectives(
      bodyVal.split(/\r?\n/u).map((line) => ({ text: line })),
      { name: `Row ${index + 2} (${titleVal})` },
    );

    if (slugVal.length > CLAUSE_CSV_TEXT_LIMIT) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Row ${index + 2}: Slug must be under ${CLAUSE_CSV_TEXT_LIMIT} characters`,
        }),
      );
    }
  }

  const candidates = dataRows.map((row) => {
    const title = (row[titleIndex] ?? "").trim();
    const body = (row[bodyIndex] ?? "").trim();
    const providedSlug = (row[slugIndex] ?? "").trim();
    const serializedTags = (row[tagsIndex] ?? "").trim();
    const clauseId = createSafeId<"clause">();
    const paragraphs: ClauseParagraph[] = body
      .split(/\r?\n/u)
      .map((line) => ({ text: line }));
    const metadata = {
      version: 1 as const,
      custom: {
        slug: deriveClauseSlug(title, clauseId, providedSlug),
        tags: parseClauseTags(serializedTags),
      },
    };

    return {
      auditEvent: {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        resourceId: clauseId,
        changes: {
          created: {
            old: null,
            new: {
              title,
              categoryId: null,
              language: null,
              currentVersion: 1,
            },
          },
        },
        metadata: { source: "import" },
      } satisfies AuditEvent,
      clause: {
        id: clauseId,
        organizationId,
        categoryId: null,
        title,
        description: null,
        usageNotes: null,
        language: null,
        body: paragraphs,
        metadata: normalizeClauseMetadata(metadata) ?? null,
        searchVector: buildClauseSearchVector(title, null, paragraphs),
        currentVersion: 1,
        createdBy: userId,
      },
      version: {
        id: createSafeId<"clauseVersion">(),
        organizationId,
        clauseId,
        version: 1,
        body: paragraphs,
      },
    };
  });

  const result = yield* Result.await(
    resultTx(safeDb, async (tx) => {
      const capacity = await lockClauseCapacity(tx, organizationId);
      if (capacity.isErr()) {
        return capacity;
      }
      const prepared = candidates.slice(0, capacity.value);
      await tx
        .insert(clauses)
        .values(
          prepared.map(({ clause }) => ({ ...clause, updatedBy: userId })),
        );
      await tx
        .insert(clauseVersions)
        .values(prepared.map(({ version }) => version));
      await recordAuditEvent(
        tx,
        prepared.map(({ auditEvent }) => auditEvent),
      );

      return Result.ok(prepared.length);
    }),
  );

  return Result.ok({
    created: result,
    skipped: candidates.length - result,
    errors,
    clauseWarnings,
  });
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Bulk-create clauses from an uploaded file. The content chooses the " +
    "parser: a clauses.export JSON payload (version 1), including variants, " +
    "metadata, and category names that are created when they do not exist " +
    "yet, otherwise a CSV with slug, title, body, and tags headers. Existing " +
    "clauses are never updated, only new ones created. The batch size is " +
    "capped, and clauses beyond the organization's remaining capacity are " +
    "reported as skipped instead of failing the import.",
  permissions: { clause: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: clauseAndCategoryRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    // Any declared type: the handler reads the file as text and picks the
    // parser from the content (a clauses.export JSON payload, else CSV).
    input: { field: "file", required: true, mediaTypes: [] },
    alternative: {
      type: "partial",
      via: ["clauses.create"],
      limitation:
        "creates one clause per call from a JSON body; there is no bulk CSV import over JSON",
    },
  },
  body: importBodySchema,
} satisfies HandlerConfig;

const importClauses = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    return yield* importHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      body,
      recordAuditEvent,
    });
  },
);

export default importClauses;
