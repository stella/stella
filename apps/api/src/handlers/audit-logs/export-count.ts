import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readLogExportStart } from "@/api/lib/log-export/start";

import {
  auditLogCursor,
  readAuditLogsQuerySchema,
  toAuditLogConditions,
  validateAuditLogFilter,
} from "./query";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  permissions: { auditLog: ["read"] },
  mcp: { type: "internal", reason: "ui_navigation_state" },
  // No page to ask for: the export starts where this count was taken.
  query: v.omit(readAuditLogsQuerySchema, ["cursor", "limit"]),
} satisfies HandlerConfig;

/** How many entries an export with this filter holds, and where it starts. */
const countAuditLogs = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const invalid = validateAuditLogFilter(query);
    if (invalid !== null) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: invalid,
        }),
      );
    }
    const start = yield* Result.await(
      safeDb(
        async (tx) =>
          await readLogExportStart({
            tx,
            conditions: toAuditLogConditions({
              organizationId: session.activeOrganizationId,
              filter: query,
            }),
            codec: auditLogCursor,
          }),
      ),
    );
    return Result.ok(start);
  },
);

export default countAuditLogs;
