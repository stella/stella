import { panic, Result } from "better-result";
import { and, eq, or, sql } from "drizzle-orm";

import { documentTypeHoldingName } from "@stll/api-contract/document-type-names";

import { documentTypes, playbookDefinitionVersions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  slugifyDocumentTypeKey,
  uniqueDocumentTypeKey,
} from "@/api/handlers/document-types/keys";
import {
  documentTypeNameTaken,
  lockDocumentTypeNames,
} from "@/api/handlers/document-types/names";
import { createDocumentTypeBodySchema } from "@/api/handlers/document-types/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add one document type to the organization's classification list. Its " +
    "key is slugified from the label and de-duplicated automatically, and " +
    "the type is appended at the end of the display order. Refused when " +
    "another document type has or had the name, and once the organization holds the " +
    "maximum number of document types.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: createDocumentTypeBodySchema,
} satisfies HandlerConfig;

/** How many deleted types with a similar name playbook versions may still name. */
const SIMILAR_APPROVED_KEYS_MAX = 1000;

type ReadApprovedTypeKeysOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  baseKey: string;
};

/**
 * The keys like this one that a playbook version names. A version outlives the
 * type it was approved for and goes on naming its key; a new type with that
 * key would hand its documents to a playbook nobody approved for them.
 */
const readApprovedTypeKeys = async ({
  tx,
  organizationId,
  baseKey,
}: ReadApprovedTypeKeysOptions): Promise<string[]> => {
  const key = sql<string>`${playbookDefinitionVersions.scope}->>'documentTypeKey'`;
  const read = await readBounded(
    tx
      .selectDistinct({ key })
      .from(playbookDefinitionVersions)
      .where(
        and(
          eq(playbookDefinitionVersions.organizationId, organizationId),
          // The base itself, or a beginning of it with a number after it: a
          // long base is cut to make room for the number.
          or(
            sql`${key} = ${baseKey}`,
            sql`${key} ~ '-[0-9]+$' AND starts_with(${baseKey}, regexp_replace(${key}, '-[0-9]+$', ''))`,
          ),
        ),
      ),
    SIMILAR_APPROVED_KEYS_MAX,
  );
  return read.type === "overflow"
    ? panic("Playbook versions name too many similar document types", {
        cap: read.cap,
      })
    : read.rows.map((row) => row.key);
};

const createDocumentType = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const label = body.label.trim();
    if (label.length === 0) {
      return Result.err(
        new HandlerError({ status: 400, message: "Label is required" }),
      );
    }

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const existing = await lockDocumentTypeNames(tx, organizationId);

        if (existing.length >= LIMITS.documentTypesCount) {
          return { type: "limit-reached" } as const;
        }
        const holder = documentTypeHoldingName(existing, label);
        if (holder !== undefined) {
          return { type: "name-taken", holder } as const;
        }

        const baseKey = slugifyDocumentTypeKey(label);
        const key = uniqueDocumentTypeKey(
          baseKey,
          new Set([
            ...existing.map((row) => row.key),
            ...(await readApprovedTypeKeys({ tx, organizationId, baseKey })),
          ]),
        );
        // Append after the current tail so a new type lands last.
        let maxSortOrder = -1;
        for (const row of existing) {
          if (row.sortOrder > maxSortOrder) {
            maxSortOrder = row.sortOrder;
          }
        }
        const sortOrder = maxSortOrder + 1;

        const row = (
          await tx
            .insert(documentTypes)
            .values({ organizationId, key, label, sortOrder })
            .returning({
              id: documentTypes.id,
              key: documentTypes.key,
              label: documentTypes.label,
              sortOrder: documentTypes.sortOrder,
            })
        ).at(0);
        if (!row) {
          panic("Failed to insert document type");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
          resourceId: row.id,
          changes: {
            created: { old: null, new: { key: row.key, label: row.label } },
          },
        });

        return { type: "created", row } as const;
      }),
    );

    switch (outcome.type) {
      case "limit-reached":
        return Result.err(
          new HandlerError({
            status: 400,
            message: `Document type limit reached (max ${String(LIMITS.documentTypesCount)})`,
          }),
        );
      case "name-taken":
        return Result.err(documentTypeNameTaken(outcome.holder, label));
      case "created":
        return Result.ok(outcome.row);
      default:
        outcome satisfies never;
        return panic("Unhandled document type outcome", outcome);
    }
  },
  { authorize: authorizeOrganizationReplay },
);

export default createDocumentType;
