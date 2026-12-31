import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-sso-pending-member-route",
  introducedBy: "20261227155954_sso_pending_member_route",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "organization_sso_pending_member",
      constraintName: "organization_sso_pending_member_requested_through_check",
    },
  ],
} satisfies OnlineMigrationEntry;
