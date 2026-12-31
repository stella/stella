import * as p from "drizzle-orm/pg-core";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";

import { accountErasureUserOwnerPolicies } from "@/api/db/account-erasure-policies";

import {
  organization,
  safeOrganizationId,
  timestamptz,
  user,
  userOrganizationPolicies,
} from "./common";

/**
 * The citation style a member picked for themselves in one organization. No
 * row follows the organization's own style (`citationStylesFor`).
 */
export const citationStyleUserChoices = p.pgTable(
  "citation_style_user_choices",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    style: p.text({ enum: RELEASED_CITATION_STYLE_IDS }).notNull(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({ columns: [table.organizationId, table.userId] }),
    // Account deletion finds a member's rows across organizations.
    p.index("citation_style_user_choices_user_idx").on(table.userId),
    ...userOrganizationPolicies("organizationFirst"),
    ...accountErasureUserOwnerPolicies("citation_style_user_choices"),
  ],
);
