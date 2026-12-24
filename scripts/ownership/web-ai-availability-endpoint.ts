import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "web-ai-availability-endpoint",
  capability: "Reading AI availability from the server in the web app",
  owner: ["apps/web/src/lib/organization/ai-config-queries.ts"],
  summary:
    "One query reads the endpoint, so a page asks once and every control sees the same answer. " +
    "An AI action does not read the query either: see `web-ai-availability`.",
  enforcement: {
    kind: "literal-pattern",
    // The client's route key, the query's own key, and the path.
    pattern:
      "^(?:organization-)?ai-availability$|/organization-settings/ai-availability(?:\\?|$)",
    within: ["apps/web/src/"],
    rollout: "web-ai-availability",
    allowed: [
      {
        path: "apps/web/src/__fixtures__/route-shell/route-shell-provider-fixture.tsx",
        reason: "Types its stand-in answer by the endpoint.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
