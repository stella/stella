import { Result } from "better-result";
import { desc } from "drizzle-orm";
import * as v from "valibot";

import { allOf } from "@/api/db/predicates";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { auditLogs } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  AUDIT_RESOURCE_TYPE,
  ORGANIZATION_AUDIT_LOG_RESOURCE_ID,
} from "@/api/lib/audit-log";
import {
  AUDIT_LOG_EXPORT_CSV_HEADER,
  auditLogExportColumns,
  auditLogExportCsvLine,
  readAuditLogExportActors,
} from "@/api/lib/audit-log-export";
import type { SafeId } from "@/api/lib/branded-types";
import { hasCurrentOrganizationMemberPermission } from "@/api/lib/db/member-authority";
import { walkAuditLogPages } from "@/api/lib/db/read-all-pages";
import type { AuditLogWalk } from "@/api/lib/db/read-all-pages";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { LIMITS } from "@/api/lib/limits";
import { deliverLogExport } from "@/api/lib/log-export/deliver";
import type { LogExportDependencies } from "@/api/lib/log-export/deliver";
import { logExportPartSchema } from "@/api/lib/log-export/part";

import {
  auditLogCursor,
  readAuditLogsQuerySchema,
  toAuditLogConditions,
  validateAuditLogFilter,
} from "./query";
import type { AuditLogFilter } from "./query";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  permissions: { auditLog: ["read"] },
  mcp: { type: "internal", reason: "ui_navigation_state" },
  query: v.object({
    ...readAuditLogsQuerySchema.entries,
    part: logExportPartSchema,
  }),
} satisfies HandlerConfig;

type WalkAuditLogLinesOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  featureAccessSnapshot: FeatureAccessSnapshot | undefined;
  filter: Omit<AuditLogFilter, "cursor">;
  /** Where an earlier file of the export ended, or null for the first. */
  cursor: string | null;
  onPage: (
    lines: readonly string[],
  ) => Promise<Result<void, HandlerError | SafeDbError>>;
  mayContinue: () => boolean;
};

/** Hands on the CSV line of every entry the filter admits, a page at a time. */
export const walkAuditLogLines = async ({
  safeDb,
  organizationId,
  userId,
  featureAccessSnapshot,
  filter,
  cursor,
  onPage,
  mayContinue,
}: WalkAuditLogLinesOptions): Promise<
  Result<AuditLogWalk, HandlerError | SafeDbError>
> => {
  const readContext = {
    featureAccessSnapshot,
    principal: { organizationId, userId },
  };
  return await walkAuditLogPages<
    { cursor: string; line: string },
    HandlerError | SafeDbError
  >({
    pageRows: LIMITS.logExportPageRows,
    after: cursor,
    readRows: async (after, limit) =>
      await safeDb(async (tx) => {
        const rows = await tx
          .select({
            ...auditLogExportColumns(readContext),
            id: auditLogs.id,
            createdAtCursor: auditLogCursor.cursorValue.as("created_at_cursor"),
          })
          .from(auditLogs)
          .where(
            allOf(
              toAuditLogConditions({
                organizationId,
                filter: after === null ? filter : { ...filter, cursor: after },
              }),
            ),
          )
          .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
          .limit(limit);
        const actors = await readAuditLogExportActors(
          tx,
          organizationId,
          rows.map((row) => row.userId),
        );
        return rows.map(({ id, createdAtCursor, ...row }) => ({
          cursor: auditLogCursor.encode(createdAtCursor, id),
          line: auditLogExportCsvLine({
            row,
            actor: actors.get(row.userId),
            ...readContext,
          }),
        }));
      }),
    cursorForRow: (row) => row.cursor,
    onPage: async (rows) => await onPage(rows.map(({ line }) => line)),
    mayContinue,
  });
};

export const createExportAuditLogs = (
  dependencies: LogExportDependencies = {},
) =>
  createSafeRootHandler(
    config,
    async function* ({
      safeDb,
      session,
      user: actor,
      featureAccessSnapshot,
      recordAuditEvent,
      query: { cursor = null, part = 1, ...filter },
    }) {
      const invalid = validateAuditLogFilter({
        ...filter,
        ...(cursor === null ? {} : { cursor }),
      });
      if (invalid !== null) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "validation_error",
            message: invalid,
          }),
        );
      }

      const organizationId = session.activeOrganizationId;
      return yield* deliverLogExport<string>({
        safeDb,
        recordAuditEvent,
        organizationId,
        workspaceId: null,
        userId: actor.id,
        session,
        resource: {
          resourceType: AUDIT_RESOURCE_TYPE.AUDIT_LOG,
          resourceId: ORGANIZATION_AUDIT_LOG_RESOURCE_ID,
        },
        content: "audit_log",
        format: "csv",
        part,
        file: {
          contentType: "text/csv; charset=utf-8",
          opening: AUDIT_LOG_EXPORT_CSV_HEADER,
          page: (lines) => lines.map((line) => `\n${line}`).join(""),
          closing: "",
        },
        walk: async (pages) =>
          await walkAuditLogLines({
            ...pages,
            cursor,
            featureAccessSnapshot,
            filter,
            organizationId,
            safeDb,
            userId: actor.id,
          }),
        mayReceive: async (tx) =>
          await hasCurrentOrganizationMemberPermission({
            db: tx,
            organizationId,
            userId: actor.id,
            permissions: config.permissions,
          }),
        dependencies,
      });
    },
  );

const exportAuditLogs = createExportAuditLogs();

export default exportAuditLogs;
