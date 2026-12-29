import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

import { getClauseVersionHandler } from "../read";

const getClauseVersionParamsSchema = v.object({
  clauseId: resourceIdSchema("clause"),
  versionId: resourceIdSchema("clauseVersion"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the stored body of one specific clause version, with its version " +
    "number and creation time. Use clauses.get for the clause's current body " +
    "and its version list, and clauses.versions.restore to bring an old " +
    "version back into use.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "list_clauses" },
  access: "read",
  params: getClauseVersionParamsSchema,
} satisfies HandlerConfig;

const getClauseVersion = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params }) {
    const result = yield* getClauseVersionHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      clauseId: params.clauseId,
      versionId: params.versionId,
    });
    const { kind, ...version } = yield* result;
    return Result.ok(kind === null ? version : { ...version, kind });
  },
);

export default getClauseVersion;
