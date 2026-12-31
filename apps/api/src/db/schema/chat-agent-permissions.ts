import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  CHAT_AGENT_PERMISSION_SUBJECT_KEY_CHARS,
  CHAT_AGENT_PERMISSION_SUBJECT_TYPES,
} from "@stll/api-contract/chat-agent-permission-subject";
import { CHAT_LOCAL_RUN_HARNESSES } from "@stll/api-contract/chat-run-target";

import {
  chatAgentPermissionPolicies,
  organization,
  pUuid,
  safeOrganizationId,
  timestamptz,
  user,
} from "./common";

const HARNESSES_SQL = sql.raw(
  CHAT_LOCAL_RUN_HARNESSES.map((harness) => `'${harness}'`).join(", "),
);

/**
 * What a member lets one agent on their computers do without asking. A run
 * carries the member's rows for its harness; the harness applies them, so
 * the API never answers a request because of one.
 */
export const chatAgentPermissions = p.pgTable(
  "chat_agent_permissions",
  {
    id: pUuid<"chatAgentPermission">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Agent the permission is for. */
    harness: p.text("harness", { enum: CHAT_LOCAL_RUN_HARNESSES }).notNull(),
    /** Kind of action the permission covers. */
    subjectType: p
      .text("subject_type", { enum: CHAT_AGENT_PERMISSION_SUBJECT_TYPES })
      .notNull(),
    /** What the kind names, in its one stored spelling; empty where it names nothing. */
    subjectKey: p
      .varchar("subject_key", {
        length: CHAT_AGENT_PERMISSION_SUBJECT_KEY_CHARS,
      })
      .notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    // One row per action; storing it again is a no-op. Also serves the
    // member's listing, which filters on the leading columns.
    p
      .unique("chat_agent_permissions_subject_key")
      .on(
        table.organizationId,
        table.userId,
        table.harness,
        table.subjectType,
        table.subjectKey,
      ),
    p.check(
      "chat_agent_permissions_harness_check",
      sql`${table.harness} IN (${HARNESSES_SQL})`,
    ),
    // A web search names nothing, so equal subjects are equal rows.
    p.check(
      "chat_agent_permissions_subject_check",
      sql`${table.subjectType} = 'web_search' AND ${table.subjectKey} = ''`,
    ),
    ...chatAgentPermissionPolicies(),
  ],
);
