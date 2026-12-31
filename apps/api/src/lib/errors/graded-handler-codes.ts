// `HandlerError` codes that carry a failure grade. Every other 5xx
// `HandlerError` grades `unclassified` unless a brand or infrastructure
// evidence in its cause chain names it.
//
// Imports only a type, so the ratchet census of unclassified handler failures
// (`scripts/ratchet.ts`) loads the same list the grader reads.

import type { GatewayErrorCode } from "@/api/lib/errors/tagged-errors";

export const GRADED_HANDLER_CODE_REASON = {
  limiter_store_unavailable: "limiter_store_unavailable",
  action_admission_configuration_incomplete:
    "admission_configuration_incomplete",
  action_admission_org_state_unreadable: "organization_state_unreadable",
  action_admission_lease_lost: "admission_lease_lost",
  PUBLIC_READ_TIMEOUT: "public_read_timeout",
  service_busy: "work_capacity_unavailable",
  upstream_unavailable: "upstream_unavailable",
  // A token endpoint's refusal: only new credentials or configuration fix it.
  mcp_oauth_refresh_refused: "upstream_unavailable",
} as const satisfies Record<
  Exclude<GatewayErrorCode, "configuration_unavailable">,
  string
>;
