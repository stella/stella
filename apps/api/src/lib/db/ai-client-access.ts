import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { AI_CLIENT_ACCESS_STATUS } from "@stll/api-contract/ai-client-access";
import type { AiClientAccessStatus } from "@stll/api-contract/ai-client-access";
import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { member, organizationAiClientPolicy } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The one decision on who may connect an AI assistant to an organization's
 * data. Every surface an assistant reaches builds its check from here, so
 * none of them can admit a member another refuses:
 *
 * - OAuth consent and every token the provider issues to a third-party
 *   client, first issue and refresh alike
 *   (`lib/auth/organization-grant-guard.ts`);
 * - every MCP request made with such a client's token or with an API key,
 *   as one column of the member lookup (`aiClientAccessColumn`).
 *
 * An organization with an `allowed_members` policy admits owners, admins
 * and the members an owner or admin allowed; every other member is
 * `not_allowed`. Without a policy row every member is `not_restricted`.
 * stella's own apps are never asked (`lib/auth/ai-client-connection.ts`).
 */

/** A member lookup made for a credential that is not an AI assistant. */
export const AI_CLIENT_ACCESS_NOT_EVALUATED = "not_evaluated";

/** Whether the policy admits the caller; `not_evaluated` when the lookup was not made for an assistant. */
export type AiClientAccess = {
  status: AiClientAccessStatus | typeof AI_CLIENT_ACCESS_NOT_EVALUATED;
};

/**
 * The policy table under a name of its own: the predicates are composed
 * into queries that already read `member`, and a column of the caller's row
 * must never bind to a row of the predicate's own table.
 */
const policyRow = alias(organizationAiClientPolicy, "ai_client_policy_row");
const decidedMember = alias(member, "ai_client_decided_member");

/** Whether the organization allows only selected members; reads the policy row by key. */
const organizationRestrictsAiClients = (
  organizationId: SQLWrapper | SafeId<"organization">,
): SQL =>
  sql`exists (
    select 1 from ${organizationAiClientPolicy} as ${policyRow}
    where ${policyRow.organizationId} = ${organizationId}
      and ${policyRow.mode} = 'allowed_members'
  )`;

// Owners and admins are always allowed, so no one can lock the
// organization's administrators out.
const ALWAYS_ALLOWED_ROLES = sql.join(
  ORGANIZATION_MANAGEMENT_ROLES.map((role) => sql`${role}::text`),
  sql`, `,
);

/**
 * The status for one membership. `role` and `allowed` are the member's
 * columns, or null when there is no membership, which a restricting
 * organization refuses.
 */
const statusCase = ({
  organizationId,
  role,
  allowed,
}: {
  organizationId: SQLWrapper | SafeId<"organization">;
  role: SQLWrapper;
  allowed: SQLWrapper;
}): SQL<AiClientAccessStatus> =>
  sql<AiClientAccessStatus>`case
    when not ${organizationRestrictsAiClients(organizationId)}
      then ${AI_CLIENT_ACCESS_STATUS.notRestricted}::text
    when ${role} in (${ALWAYS_ALLOWED_ROLES})
      then ${AI_CLIENT_ACCESS_STATUS.roleAllowed}::text
    when ${allowed} is true
      then ${AI_CLIENT_ACCESS_STATUS.memberAllowed}::text
    else ${AI_CLIENT_ACCESS_STATUS.notAllowed}::text
  end`;

/**
 * Whom a member lookup is made for. Only an AI assistant's credential is
 * decided; every other lookup reads a constant, so the member routes of
 * stella's own apps pay nothing for the policy.
 */
export type AiClientLookup = "ai_client" | "not_ai_client";

/**
 * The policy against the caller, as one column of the member lookup: the
 * member's own columns and the policy row by key.
 */
export const aiClientAccessColumn = (
  lookup: AiClientLookup,
): SQL<AiClientAccess["status"]> => {
  switch (lookup) {
    case "ai_client":
      return statusCase({
        organizationId: member.organizationId,
        role: member.role,
        allowed: member.aiClientAccess,
      });
    case "not_ai_client":
      return sql<
        AiClientAccess["status"]
      >`${AI_CLIENT_ACCESS_NOT_EVALUATED}::text`;
    default:
      lookup satisfies never;
      return panic("Unhandled AI client lookup");
  }
};

const AI_CLIENT_ACCESS_STATUSES: readonly string[] = [
  ...Object.values(AI_CLIENT_ACCESS_STATUS),
  AI_CLIENT_ACCESS_NOT_EVALUATED,
];

const isAiClientAccessStatus = (
  status: string,
): status is AiClientAccess["status"] =>
  AI_CLIENT_ACCESS_STATUSES.includes(status);

/** The column read back; an unknown value refuses rather than admits. */
export const aiClientAccessOf = (status: string): AiClientAccess => ({
  status: isAiClientAccessStatus(status)
    ? status
    : AI_CLIENT_ACCESS_STATUS.notAllowed,
});

/** Whether the access refuses the organization to the caller's assistant. */
export const aiClientRefuses = (access: AiClientAccess): boolean => {
  switch (access.status) {
    case AI_CLIENT_ACCESS_STATUS.notRestricted:
    case AI_CLIENT_ACCESS_STATUS.roleAllowed:
    case AI_CLIENT_ACCESS_STATUS.memberAllowed:
    case AI_CLIENT_ACCESS_NOT_EVALUATED:
      return false;
    case AI_CLIENT_ACCESS_STATUS.notAllowed:
      return true;
    default:
      access.status satisfies never;
      return panic("Unhandled AI client access state");
  }
};

/**
 * The SQL condition on a `member` row (the table's own name) that only
 * selected members would leave out: neither an owner or admin nor allowed.
 */
export const memberNotAllowedAiClients: SQL<boolean> = sql<boolean>`(${member.role} not in (${ALWAYS_ALLOWED_ROLES})
    and not ${member.aiClientAccess})`;

/**
 * The SQL condition on a `member` row (the table's own name) that the
 * policy refuses it: what revoking a member's assistants selects. Owners
 * and admins are never selected.
 */
export const memberRefusedAiClients = (
  organizationId: SafeId<"organization">,
): SQL<boolean> =>
  sql<boolean>`(${organizationRestrictsAiClients(organizationId)}
    and ${memberNotAllowedAiClients})`;

type AiClientDecisionDb = Pick<Transaction, "execute">;

/**
 * The decision for one member outside the member lookup: OAuth consent and
 * token issuance. One statement, every row by key.
 */
export const readMemberAiClientAccess = async (
  db: AiClientDecisionDb,
  {
    organizationId,
    userId,
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  },
): Promise<AiClientAccess> => {
  const membership = (column: SQLWrapper) => sql`(
    select ${column} from ${member} as ${decidedMember}
    where ${decidedMember.organizationId} = ${organizationId}
      and ${decidedMember.userId} = ${userId}
  )`;
  const rows = await db.execute(sql`
    select ${statusCase({
      organizationId,
      role: membership(decidedMember.role),
      allowed: membership(decidedMember.aiClientAccess),
    })} as status
  `);
  const row = executedRows(rows).at(0);
  const status = isRecord(row) ? row["status"] : undefined;
  return typeof status === "string"
    ? aiClientAccessOf(status)
    : panic("The AI client decision returned no row");
};
