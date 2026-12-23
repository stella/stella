import { Result } from "better-result";

import { allOf } from "@/api/db/predicates";
import { auditLogs } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import {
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
  query: readAuditLogsQuerySchema,
} satisfies HandlerConfig;

/** How many entries an export with this filter holds, asked before it starts. */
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
    const rowCount = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx.$count(
            auditLogs,
            allOf(
              toAuditLogConditions({
                organizationId: session.activeOrganizationId,
                filter: query,
              }),
            ),
          ),
      ),
    );
    return Result.ok({ rowCount });
  },
);

export default countAuditLogs;
