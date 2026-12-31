import * as p from "drizzle-orm/pg-core";

import type { ChatLastRunOn } from "@stll/api-contract/chat-run-target";

import { accountErasureUserOwnerPolicies } from "@/api/db/account-erasure-policies";
import { jsonb } from "@/api/db/columns";

import {
  organization,
  safeOrganizationId,
  timestamptz,
  user,
  userOrganizationPolicies,
} from "./common";

/**
 * Where a member last chose to run their chats in one organization, which a
 * new chat starts from (`readNewChatStart`). No row: they never chose.
 */
export const chatRunOnUserChoices = p.pgTable(
  "chat_run_on_user_choices",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The place chosen last, read through the contract's `chatLastRunOnSchema`. */
    lastRunOn: jsonb("last_run_on").$type<ChatLastRunOn>().notNull(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({ columns: [table.organizationId, table.userId] }),
    // Account deletion finds a member's rows across organizations.
    p.index("chat_run_on_user_choices_user_idx").on(table.userId),
    ...userOrganizationPolicies("organizationFirst"),
    ...accountErasureUserOwnerPolicies("chat_run_on_user_choices"),
  ],
);
