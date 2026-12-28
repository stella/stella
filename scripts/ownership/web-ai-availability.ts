import type { OwnershipEntry } from "../ownership-types.ts";

const id = "web-ai-availability";

export default {
  id,
  capability: "Asking in the web app whether an AI action can start now",
  owner: [
    "apps/web/src/components/require-ai-key.tsx",
    "apps/web/src/lib/organization/feature-access/capability-actions.tsx",
  ],
  summary:
    "An AI action runs on the member's computer or on a cloud model, depending on its kind, so the answer's `available` alone hides work the computer would do. " +
    "A control is drawn through `CapabilityAction`, a hook asks `useAIActionAvailability`, and an action that explains itself asks `useAIKeyGate`, each with the action's kind. " +
    "The files listed here read the answer for something else, and the list only shrinks; " +
    "that none of them decides an action by `available` is left to review.",
  enforcement: {
    kind: "import",
    specifiers: ["@/lib/organization/ai-config-queries"],
    names: ["aiAvailabilityOptions", "aiConfigKeys"],
    within: ["apps/web/src/"],
    rollout: id,
    allowed: [
      {
        path: "apps/web/src/components/chat/chat-mock-model-badge.tsx",
        reason: "Says that a mock model answers; starts nothing.",
      },
      {
        path: "apps/web/src/components/workspaces/hooks/use-start-workflow.ts",
        reason:
          "Reads the service tier of a run besides whether it can start, which it asks by kind.",
      },
      {
        path: "apps/web/src/lib/organization/ai-config-cache.ts",
        reason: "Makes the answer stale after a change; reads nothing.",
      },
      {
        path: "apps/web/src/routes/-protected-guard.ts",
        reason: "Prefetches the answer for the signed-in shell.",
      },
      {
        path: "apps/web/src/routes/_protected.chat/-components/organization-setup-nudge.tsx",
        reason:
          "Asks an administrator to finish the organization's setup; starts nothing.",
      },
      {
        path: "apps/web/src/routes/_protected.settings/organization/-components/organization/use-organization-models-source.ts",
        reason:
          "Says whose models the organization runs on, for the provider settings and their row in the AI settings.",
      },
      {
        path: "apps/web/src/routes/_protected.settings/organization/-components/organization/ai-provider-settings-boundary.tsx",
        reason: "Decides who may see the provider settings.",
      },
      {
        path: "apps/web/src/routes/_protected.settings/organization/-components/organization/use-ai-config-form.ts",
        reason: "Updates the answer after the provider settings are saved.",
      },
      {
        path: "apps/web/src/routes/auth/-joined.page.tsx",
        reason:
          "Tells a new member whether the organization has AI; starts nothing.",
      },
      {
        path: "apps/web/src/routes/auth/joined.tsx",
        reason: "Prefetches the answer for the page above.",
      },
      {
        path: "apps/web/src/routes/knowledge/-components/skill-blind-tests/blind-test-place-note.tsx",
        reason:
          "Says whose cloud model reads the texts, which needs the provider settings.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
