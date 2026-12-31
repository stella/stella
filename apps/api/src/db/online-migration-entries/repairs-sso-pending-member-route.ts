import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-sso-pending-member-route";

export default {
  id: "repairs-sso-pending-member-route",
  introducedBy: "20261227155954_sso_pending_member_route",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
