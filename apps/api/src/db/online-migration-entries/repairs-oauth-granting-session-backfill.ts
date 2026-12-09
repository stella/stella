import { OAUTH_GRANTING_SESSION_BACKFILL } from "../oauth-granting-session-backfill";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-oauth-granting-session-backfill",
  introducedBy: "20261209044312_organization_two_factor_policy",
  lifecycle: "pending",
  type: "repairs",
  values: [OAUTH_GRANTING_SESSION_BACKFILL],
} satisfies OnlineMigrationEntry;
