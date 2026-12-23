import { Result } from "better-result";
import { desc } from "drizzle-orm";
import * as v from "valibot";

import { allOf } from "@/api/db/predicates";
import { auditLogs } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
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
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { LIMITS } from "@/api/lib/limits";
import { deliverLogExport } from "@/api/lib/log-export/deliver";
import type {
  LogExportDependencies,
  LogExportError,
  LogExportReader,
} from "@/api/lib/log-export/deliver";
import {
  logExportCursorSchema,
  logExportPartSchema,
} from "@/api/lib/log-export/part";
import { readAuthorizedWorkspaces } from "@/api/lib/workspaces/authorized-workspace-ids";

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
    ...v.omit(readAuditLogsQuerySchema, ["cursor", "limit"]).entries,
    cursor: logExportCursorSchema,
    part: logExportPartSchema,
  }),
} satisfies HandlerConfig;

type WalkAuditLogLinesOptions = {
  safeDb: LogExportReader;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  featureAccessSnapshot: FeatureAccessSnapshot | undefined;
  filter: Omit<AuditLogFilter, "cursor">;
  /** Where the export starts, or the file before this one ended. */
  cursor: string;
  /** Takes the lines of one page, and the matters they belong to. */
  onPage: (
    lines: readonly string[],
    matters: readonly SafeId<"workspace">[],
  ) => Promise<Result<void, LogExportError>>;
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
}: WalkAuditLogLinesOptions): Promise<Result<AuditLogWalk, LogExportError>> => {
  const readContext = {
    featureAccessSnapshot,
    principal: { organizationId, userId },
  };
  return await walkAuditLogPages<
    { cursor: string; line: string; matter: SafeId<"workspace"> | null },
    LogExportError
  >({
    pageRows: LIMITS.logExportPageRows,
    after: cursor,
    readRows: async (after, limit) =>
      await safeDb(async (tx) => {
        const rows = await tx
          .select({
            ...auditLogExportColumns(readContext),
            id: auditLogs.id,
            matter: auditLogs.workspaceId,
            createdAtCursor: auditLogCursor.cursorValue.as("created_at_cursor"),
          })
          .from(auditLogs)
          .where(
            allOf(
              toAuditLogConditions({
                organizationId,
                filter: { ...filter, cursor: after },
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
        return rows.map(({ id, createdAtCursor, matter, ...row }) => ({
          cursor: auditLogCursor.encode(createdAtCursor, id),
          line: auditLogExportCsvLine({
            row,
            actor: actors.get(row.userId),
            ...readContext,
          }),
          matter,
        }));
      }),
    cursorForRow: (row) => row.cursor,
    onPage: async (rows) =>
      await onPage(
        rows.map(({ line }) => line),
        rows.flatMap(({ matter }) => matter ?? []),
      ),
    mayContinue,
  });
};

type ReachesEveryMatterOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  matters: ReadonlySet<SafeId<"workspace">>;
};

/** By the rule each page is read with: the matters the row policies admit. */
const reachesEveryMatter = async ({
  tx,
  organizationId,
  matters,
}: ReachesEveryMatterOptions): Promise<boolean> => {
  if (matters.size === 0) {
    return true;
  }
  const authorized = await readAuthorizedWorkspaces(tx, { organizationId });
  if (Result.isError(authorized)) {
    return abortTransaction(authorized.error);
  }
  const reachable = new Set(authorized.value.workspaces.map(({ id }) => id));
  return [...matters].every((matter) => reachable.has(matter));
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
      request,
      query: { cursor, part = 1, ...filter },
    }) {
      const invalid = validateAuditLogFilter({ ...filter, cursor });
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
      const mayRead = async (tx: Transaction) =>
        await hasCurrentOrganizationMemberPermission({
          db: tx,
          organizationId,
          userId: actor.id,
          permissions: config.permissions,
        });
      const exportedMatters = new Set<SafeId<"workspace">>();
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
        walk: async ({ onPage, ...pages }) =>
          await walkAuditLogLines({
            ...pages,
            cursor,
            featureAccessSnapshot,
            filter,
            onPage: async (lines, matters) => {
              for (const matter of matters) {
                exportedMatters.add(matter);
              }
              return await onPage(lines);
            },
            organizationId,
            userId: actor.id,
          }),
        mayRead,
        mayReceive: async (tx) =>
          (await mayRead(tx)) &&
          (await reachesEveryMatter({
            tx,
            organizationId,
            matters: exportedMatters,
          })),
        signal: request.signal,
        dependencies,
      });
    },
  );

const exportAuditLogs = createExportAuditLogs();

export default exportAuditLogs;
