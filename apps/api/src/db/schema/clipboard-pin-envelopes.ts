import * as p from "drizzle-orm/pg-core";

import {
  bytea,
  organization,
  safeOrganizationId,
  sql,
  timestamptz,
  user,
  userOrganizationPolicies,
} from "./common";

const tableOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.clipboard_pin_envelopes'::regclass)`;

/** One client-encrypted selection per member, replaced only on explicit publication. */
export const clipboardPinEnvelopes = p.pgTable(
  "clipboard_pin_envelopes",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ciphertext: bytea("ciphertext").notNull(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({ columns: [table.organizationId, table.userId] }),
    // Account deletion and the user foreign key's cascade find rows by user.
    p.index("clipboard_pin_envelopes_user_idx").on(table.userId),
    p.check(
      "clipboard_pin_envelopes_size",
      sql`octet_length(${table.ciphertext}) BETWEEN 29 AND 65536`,
    ),
    ...userOrganizationPolicies(),
    // Row security is forced, so the owning role (member removal, account
    // deletion, the review reset) is admitted by name; the app role never is.
    p.pgPolicy("clipboard_pin_envelopes_owner", {
      for: "all",
      to: "public",
      using: tableOwner,
      withCheck: tableOwner,
    }),
  ],
);
