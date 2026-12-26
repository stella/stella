import * as p from "drizzle-orm/pg-core";

import type { SafeId } from "@/api/lib/branded-types";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
} from "../entity-feature-gate-columns";
import { entityFeaturePolicies } from "../entity-feature-policies";
import {
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  user,
  wsOrganizationUserPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";

/**
 * An item whose news a person silenced: nothing but a mention of them reaches
 * them about it, in the app, by push or by email. Their own setting, which
 * nobody else reads. Each type of item that can be muted has its own parent
 * column, so a mute never outlives what it is about.
 */
export const notificationMutes = p.pgTable(
  "notification_mutes",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"notificationMute">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Matter of the muted item. */
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    /** Who silenced it. */
    userId: p
      .text("user_id")
      .$type<SafeId<"user">>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The muted task; the mute is deleted with it. */
    taskId: safeUuid<"entity">("task_id").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "notification_mutes_task_fk",
        columns: [table.taskId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "notification_mutes_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("notification_mutes_task_user_uidx")
      .on(table.taskId, table.userId),
    p.index("notification_mutes_user_idx").on(table.userId),
    // Leads with the organization, so that deleting either finds its mutes.
    p
      .index("notification_mutes_workspace_idx")
      .on(table.organizationId, table.workspaceId),
    ...entityFeaturePolicies(
      table,
      new Map([[table.taskId, { target: "entities", kind: "owned-content" }]]),
    ),
    ...wsOrganizationUserPolicies("notification_mutes"),
  ],
);
