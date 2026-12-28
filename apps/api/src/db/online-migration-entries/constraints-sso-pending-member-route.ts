import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-sso-pending-member-route",
  introducedBy: "20261228081016_organization_member_removal",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "organization_sso_pending_member",
      constraintName: "organization_sso_pending_member_requested_through_check",
    },
  ],
} satisfies OnlineMigrationEntry;
