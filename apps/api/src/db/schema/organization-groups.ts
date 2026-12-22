import * as p from "drizzle-orm/pg-core";

import { MAX_ORGANIZATION_GROUP_NAME_LENGTH } from "@stll/api-contract/organization-groups";

import { organizationGroupPolicies } from "@/api/db/rls";

import {
  member,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  sql,
  timestamptz,
  user,
} from "./common";

export const organizationGroups = p.pgTable(
  "organization_groups",
  {
    id: pUuid<"organizationGroup">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: p
      .varchar("name", { length: MAX_ORGANIZATION_GROUP_NAME_LENGTH })
      .notNull(),
    nameKey: p.text("name_key").notNull(),
    description: p.text("description"),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("organization_groups_org_name_uidx")
      .on(table.organizationId, table.nameKey),
    p
      .uniqueIndex("organization_groups_id_org_uidx")
      .on(table.id, table.organizationId),
    p.check(
      "organization_groups_name_check",
      sql`length(btrim(${table.name})) > 0`,
    ),
    ...organizationGroupPolicies(),
  ],
);

export const organizationGroupMembers = p.pgTable(
  "organization_group_members",
  {
    groupId: safeUuid<"organizationGroup">("group_id").notNull(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    userId: p.text("user_id").notNull(),
    addedBy: p
      .text("added_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({ columns: [table.groupId, table.userId] }),
    p
      .foreignKey({
        name: "organization_group_members_group_fk",
        columns: [table.groupId, table.organizationId],
        foreignColumns: [
          organizationGroups.id,
          organizationGroups.organizationId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "organization_group_members_member_fk",
        columns: [table.organizationId, table.userId],
        foreignColumns: [member.organizationId, member.userId],
      })
      .onDelete("cascade"),
    p
      .index("organization_group_members_org_user_group_idx")
      .on(table.organizationId, table.userId, table.groupId),
    ...organizationGroupPolicies(),
  ],
);
