import type { OwnershipEntry } from "../ownership-types.ts";

const id = "cloud-model-availability";

export default {
  id,
  capability: "Deciding whether an AI action can run for a member now",
  owner: ["apps/api/src/lib/ai-execution/action-place.ts"],
  summary:
    "An AI action runs on the member's computer, on a cloud model, or nowhere with a reason that says what to do. " +
    "The check for a usable cloud model answers only the middle part, so a handler that refuses on it turns away work the member's computer would do. " +
    "Actions run through `generateCustomerText` or `generateCustomerObject`, which decide this themselves; a caller that must know before it starts work asks `refusalBeforeStart`. " +
    "The callers listed here run on a cloud model only, and the list only shrinks.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/tanstack-ai-models"],
    names: ["requireTanStackAIAvailableForTask"],
    within: ["apps/api/"],
    rollout: id,
    allowed: [
      {
        path: "apps/api/scripts/benchmark-chat-read-surface.ts",
        reason:
          "Skips its model scenarios when the stack it measures has no model.",
      },
      {
        path: "apps/api/src/handlers/case-law/analysis/generate.ts",
        reason:
          "A case-law analysis runs on a cloud model only; its kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/case-law/analysis/significance-run.ts",
        reason:
          "The significance step of a case-law analysis runs on a cloud model only.",
      },
      {
        path: "apps/api/src/handlers/case-law/research/answers-run.ts",
        reason:
          "Case-law research answers run on a cloud model only; their kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/chat/send-message.ts",
        reason:
          "A chat turn picks its own run target; this checks the turn that runs in the cloud.",
      },
      {
        path: "apps/api/src/handlers/contacts/extract-procuracao.ts",
        reason:
          "Reading a power of attorney runs on a cloud model only; its kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/document-reviews/parties.ts",
        reason:
          "Reading a review's parties runs on a cloud model only; its kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/document-reviews/prepare-proposal.ts",
        reason:
          "Proposing review positions runs on a cloud model only; its kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/entities/placements/suggest.ts",
        reason:
          "Suggesting a file's place runs on a cloud model only; its kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/legal-reader/answers/request.ts",
        reason:
          "Reader answers come from the research run, which is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/templates/prefill.ts",
        reason:
          "Template prefill runs on a cloud model only; its kind is on the local-run backlog.",
      },
      {
        path: "apps/api/src/handlers/workspaces/workflow/start.ts",
        reason:
          "Table workflows run on a cloud model only; their kinds are on the local-run backlog.",
      },
      {
        path: "apps/api/src/lib/chat/ai-data-policy.contract.type-test.ts",
        reason: "Checks the parameter type of the data policy; asks no model.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
