import { sql } from "drizzle-orm";
import { check, index, pgTable, text } from "drizzle-orm/pg-core";

import {
  SECURITY_EMAIL_KINDS,
  SECURITY_EMAIL_OUTCOMES,
} from "@stll/api-contract/security-email-log";

import { user } from "@/api/db/auth-schema";
import { timestamptz } from "@/api/db/columns";
import { denyStellaAccessPolicies } from "@/api/db/rls";

const sqlValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );

/**
 * Metadata-only log of security emails Stella dispatched for an account holder,
 * so the user can independently verify in Settings › Security whether a
 * security email was genuinely sent by Stella. Never stores email bodies,
 * one-time codes, links, or legal content.
 */
export const securityEmailLog = pgTable(
  "security_email_log",
  {
    id: text("id").primaryKey(),
    /** Account holder the security email was sent to. */
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Which security notice kind was dispatched. */
    kind: text("kind", { enum: SECURITY_EMAIL_KINDS }).notNull(),
    /** Transport-observed dispatch outcome (never claims inbox delivery). */
    outcome: text("outcome", { enum: SECURITY_EMAIL_OUTCOMES }).notNull(),
    /** Provider message id for server-side correlation; never returned to clients. */
    providerMessageId: text("provider_message_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("security_email_log_user_created_idx").on(
      table.userId,
      table.createdAt,
    ),
    index("security_email_log_created_at_idx").on(table.createdAt),
    check(
      "security_email_log_kind_check",
      sql`${table.kind} IN (${sqlValues(SECURITY_EMAIL_KINDS)})`,
    ),
    check(
      "security_email_log_outcome_check",
      sql`${table.outcome} IN (${sqlValues(SECURITY_EMAIL_OUTCOMES)})`,
    ),
    ...denyStellaAccessPolicies(),
  ],
);
