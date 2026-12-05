import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "admission-redis",
  capability: "Non-evicting admission coordination",
  owner: [
    "apps/api/src/lib/admission-redis.ts",
    "apps/api/src/lib/non-evicting-redis.ts",
  ],
  summary:
    "Admission, reservations, and fences use a checked command facade. A reported evicting policy refuses work; uninspectable policies warn. These callers cannot import the unchecked connection factory.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/admission-redis"],
    allowed: [
      {
        path: "apps/api/src/lib/business-registries/sk-tax-check.ts",
        reason:
          "Shared request pacing for Slovak tax exports and RPO screening.",
      },
      {
        path: "apps/api/src/lib/business-registries/eru-request-budget.ts",
        reason:
          "Deployment-wide spacing and daily cap for energy licence register requests on the checked admission store.",
      },
      {
        path: "apps/api/src/lib/business-registries/orsr-lookup-budget.ts",
        reason:
          "Deployment-wide rolling ORSR request windows on the checked admission store.",
      },
      {
        path: "apps/api/src/lib/rate-limit/concurrency-lease.ts",
        reason: "Shared concurrency lease commands and store lifecycle.",
      },
      {
        path: "apps/api/src/lib/business-registries/nbs-licences.ts",
        reason: "Shared on-demand NBS snapshot download spacing.",
      },
      {
        path: "apps/api/src/lib/rate-limit/action-admission.ts",
        reason:
          "Shared concurrency leases, period reservations, and service budgets.",
      },
      {
        path: "apps/api/src/lib/rate-limit/mcp-read-fence.ts",
        reason: "Shared emitted-byte windows and cancellation fences.",
      },
      {
        path: "apps/api/src/lib/rate-limit/publisher-request-gate.ts",
        reason: "Shared publisher pacing reservations and cooldowns.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
