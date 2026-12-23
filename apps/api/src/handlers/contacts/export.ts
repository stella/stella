import { Result } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import {
  CONTACT_IMPORT_FIELDS,
  CONTACT_IMPORT_SCHEMA_VERSION,
} from "@stll/api-contract";
import {
  CONTACT_EXPORT_HEADER,
  CONTACT_EXPORT_MEDIA_TYPES,
  contactExport,
  type ContactExportFormat,
  matchesContactExportVariant,
  resolveContactExportVariant,
} from "@stll/api-contract/contact-export";
import { classifyFailure } from "@stll/errors";

import type { SafeDb } from "@/api/db/safe-db";
import { contacts } from "@/api/db/schema";
import { contactToPortableImport } from "@/api/handlers/contacts/contact-import-export";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  CONTACT_DIRECTORY_AUDIT_RESOURCE_ID,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { escapeCSV } from "@/api/lib/csv";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";

const CONTACT_EXPORT_BYTE_LIMIT = 25 * 1024 * 1024;

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Export the contact directory as a bounded CSV or versioned JSON download.",
  permissions: { workspace: ["read"] },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "contact_directory",
    consumesServices: false,
  },
  access: "read",
  transport: {
    ...contactExport.transport,
    alternative: {
      type: "partial",
      via: ["contacts.list"],
      limitation:
        "paginates the directory as JSON records without the portable import field set",
    },
  },
  query: contactExport.query,
  encodeJsonFile: contactExport.encodeJsonFile,
} satisfies HandlerConfig;

const serializeContactExport = (
  portable: ReturnType<typeof contactToPortableImport>[],
  format: ContactExportFormat,
) => {
  if (format === "json") {
    return {
      body: config.encodeJsonFile({
        version: CONTACT_IMPORT_SCHEMA_VERSION,
        contacts: portable,
      }),
      contentType: CONTACT_EXPORT_MEDIA_TYPES.json,
      fileName: "contacts-export.json",
    };
  }

  const csvRows = [CONTACT_EXPORT_HEADER];
  for (const contact of portable) {
    csvRows.push(
      CONTACT_IMPORT_FIELDS.map((field) => escapeCSV(contact[field])).join(","),
    );
  }
  return {
    body: csvRows.join("\n"),
    contentType: CONTACT_EXPORT_MEDIA_TYPES.csv,
    fileName: "contacts-export.csv",
  };
};

type ExportContactsOptions = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  scope:
    | { type: "directory"; format: ContactExportFormat }
    | { type: "selection"; contactIds: readonly SafeId<"contact">[] };
};

export async function* exportContacts({
  organizationId,
  safeDb,
  recordAuditEvent,
  scope,
}: ExportContactsOptions) {
  const ids =
    scope.type === "selection" ? [...new Set(scope.contactIds)] : undefined;
  const format = scope.type === "directory" ? scope.format : "csv";
  const exportResult = yield* Result.await(
    safeDb(async (tx) => {
      const contactsToExport = await boundedAll({
        invariant:
          "LIMITS.contactsCount, which every contact create and import keeps under the contactCapacity lock",
        max: LIMITS.contactsCount,
        table: "contacts",
        query: (limit) =>
          tx
            .select({
              type: contacts.type,
              displayName: contacts.displayName,
              prefix: contacts.prefix,
              firstName: contacts.firstName,
              middleName: contacts.middleName,
              lastName: contacts.lastName,
              suffix: contacts.suffix,
              organizationName: contacts.organizationName,
              emails: contacts.emails,
              phones: contacts.phones,
              addresses: contacts.addresses,
              notes: contacts.notes,
              tags: contacts.tags,
              registrationNumber: contacts.registrationNumber,
              taxId: contacts.taxId,
              dateOfBirthYear: contacts.dateOfBirthYear,
              dateOfBirthMonth: contacts.dateOfBirthMonth,
              dateOfBirthDay: contacts.dateOfBirthDay,
              nationalityCodes: contacts.nationalityCodes,
            })
            .from(contacts)
            .where(
              and(
                eq(contacts.organizationId, organizationId),
                ids && inArray(contacts.id, ids),
              ),
            )
            .orderBy(asc(contacts.displayName), asc(contacts.id))
            .limit(limit),
      });
      if (ids && (ids.length === 0 || contactsToExport.length !== ids.length)) {
        return { status: "unavailable" as const };
      }
      const document = serializeContactExport(
        contactsToExport.map(contactToPortableImport),
        format,
      );
      if (
        Buffer.byteLength(document.body, "utf-8") > CONTACT_EXPORT_BYTE_LIMIT
      ) {
        return { status: "too-large" as const };
      }
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.CONTACT_DIRECTORY,
        resourceId: CONTACT_DIRECTORY_AUDIT_RESOURCE_ID,
        metadata: {
          scope: scope.type,
          format,
          rowCount: contactsToExport.length,
        },
      });
      return { status: "ready" as const, document };
    }),
  );
  if (exportResult.status === "unavailable") {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "One or more selected contacts are unavailable",
      }),
    );
  }
  if (exportResult.status === "too-large") {
    return Result.err(
      new HandlerError({
        status: 413,
        code: "contact_export_too_large",
        message: "Contact export exceeds the download size limit",
      }),
    );
  }

  return Result.ok(exportResult.document);
}

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query, recordAuditEvent }) {
    const variant = resolveContactExportVariant(query);
    const result = yield* exportContacts({
      safeDb,
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      scope: { type: "directory", format: variant.format },
    });
    if (result.status === "error") {
      return result;
    }
    const response = secureDocumentResponse({
      body: result.value.body,
      contentType: result.value.contentType,
      disposition: "attachment",
      fileName: sanitizeFilename(result.value.fileName),
    });
    if (!matchesContactExportVariant(variant, response)) {
      return Result.err(
        classifyFailure(
          new HandlerError({
            status: 500,
            message: "Contact export did not match the requested format",
          }),
          "response_invalid",
        ),
      );
    }
    return Result.ok(response);
  },
);
