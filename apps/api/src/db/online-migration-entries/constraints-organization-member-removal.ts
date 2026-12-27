import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-organization-member-removal",
  introducedBy: "20261227205657_organization_member_removal",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "organization_sso_pending_member",
      constraintName: "organization_sso_pending_member_reason_check",
    },
  ],
} satisfies OnlineMigrationEntry;
