import { MODEL_OPERATION_NAMES } from "../../apps/api/src/lib/ai-generation/model-operation-registry.ts";
import type { OwnershipEntry } from "../ownership-types.ts";
// Model requests whose content never comes from a chat thread: documents,
// matters, templates, playbooks and public corpora, requested outside chat.
const MODEL_REQUESTS_WITHOUT_CHAT_CONTENT = [
  "apps/api/src/handlers/legal-reader/answers/model.ts",
  "apps/api/src/handlers/ai-autocomplete/stream.ts",
  "apps/api/src/handlers/ai/email-generation.ts",
  "apps/api/src/handlers/case-law/analysis/generate.ts",
  "apps/api/src/handlers/case-law/analysis/significance-run.ts",
  "apps/api/src/handlers/case-law/decisions/search-expand.ts",
  "apps/api/src/handlers/case-law/decisions/search-refine.ts",
  "apps/api/src/handlers/case-law/polarity/llm-classifier.ts",
  "apps/api/src/handlers/clauses/rewrite.ts",
  "apps/api/src/handlers/contacts/extract-procuracao.ts",
  "apps/api/src/handlers/library/title-pages/extract.ts",
  "apps/api/src/handlers/dictation/model-endpoint.ts",
  "apps/api/src/handlers/document-reviews/reference-positions.ts",
  "apps/api/src/handlers/entities/placements/suggest.ts",
  "apps/api/src/handlers/playbooks/derive-ask.ts",
  "apps/api/src/handlers/search/ai.ts",
  "apps/api/src/handlers/skills/drafts/generate.ts",
  "apps/api/src/handlers/skills/proposals/from-comments/create.ts",
  "apps/api/src/handlers/skills/proposals/suggest-improvements/create.ts",
  "apps/api/src/handlers/skills/resources/rewrite.ts",
  "apps/api/src/handlers/templates/prefill.ts",
  "apps/api/src/handlers/time-entries/polish-narrative.ts",
  "apps/api/src/lib/agent-skills/law-proposal-draft.ts",
  "apps/api/src/lib/ai-change-summary.ts",
  "apps/api/src/lib/bbox/ai-generate-b-boxes.ts",
  "apps/api/src/lib/bilingual/ai.ts",
  "apps/api/src/lib/case-law/research-answer-runner.ts",
  "apps/api/src/lib/skill-blind-tests/model.ts",
  "apps/api/src/lib/uploads/document-naming/document-naming.ts",
  "apps/api/src/lib/document-review/parties.ts",
  "apps/api/src/lib/document-review/reference-grade.ts",
  "apps/api/src/lib/document-translation/ai.ts",
  "apps/api/src/lib/document-understanding/description-run.ts",
  "apps/api/src/lib/flows/flow-executor.ts",
  "apps/api/src/lib/lists/verification/model-call.ts",
  "apps/api/src/lib/properties/column-prompt-suggestion.ts",
  "apps/api/src/lib/scouts/document-deadlines.ts",
  "apps/api/src/lib/workflow/ai-generate-batch.ts",
  "apps/api/src/lib/workflow/verdict-engine.ts",
] as const;

const EVALUATIONS_OVER_FIXTURES = [
  "apps/api/evals/agent-orientation.ts",
  "apps/api/evals/avt-verification.ts",
  "apps/api/evals/create-document-drafting.ts",
  "apps/api/evals/document-review-routing.ts",
  "apps/api/evals/graph-tools.ts",
  "apps/api/evals/lib/judge-model.ts",
  "apps/api/evals/lib/playbook-eval-tools.ts",
  "apps/api/evals/recording-cleanup.ts",
  "apps/api/evals/sharepoint-refusal.ts",
  "apps/api/evals/statute-coverage.ts",
  "apps/api/evals/suggest-changes-precision.ts",
  "apps/api/evals/template-authoring.ts",
  "apps/api/evals/template-fill.ts",
] as const;

export default {
  id: "model-request-send-mode",
  capability: "Sending a request to an AI model",
  owner: [
    "apps/api/src/lib/ai-execution/customer-completion.ts",
    "apps/api/src/lib/tanstack-ai-generate.ts",
    "apps/api/src/lib/chat/tanstack-chat-runtime.ts",
  ],
  summary:
    "New AI work reaches a model through `lib/ai-execution/customer-completion.ts`, " +
    "which carries its caller's request unchanged to the acting member's " +
    "computer or to the cloud. The other callers listed here only shrink: the " +
    "`model-dispatch-callers` ratchet refuses a new file and " +
    "`model-dispatch-references` a further unfunded reference in a listed one. " +
    "Every request to a model decides how a chat thread's send mode " +
    "applies to what it carries. The chat turn, its subagents and its " +
    "compaction prepare their payload through " +
    "`handlers/chat/third-party-boundary.ts`. A request built from a " +
    "thread's stored content outside the turn (a title, a recap, " +
    "suggestions, a background summary, memory extraction) reads " +
    "`readThreadStoredContentSendModeOnTx` after loading that content and " +
    "sends nothing for a thread that used anonymized mode. The rest carry " +
    "no chat content. Each caller states its decision.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@/api/lib/tanstack-ai-generate",
      "@/api/lib/chat/tanstack-chat-runtime",
    ],
    names: MODEL_OPERATION_NAMES,
    allowed: [
      {
        path: "apps/api/src/lib/chat/ai-data-policy.contract.type-test.ts",
        reason:
          "Checks generation entry-point request policy types; sends no model request.",
      },
      {
        // The one model caller under desktop-time-entries: billing drafts
        // and the narrative route reach the model only through it.
        path: "apps/api/src/handlers/desktop-time-entries/drafting-model.ts",
        reason:
          "Sends selected activity evidence, window titles, own bounded time history and, once the organization binds them, authorized guideline files; carries no chat transcript. Takes only a DraftingAdmission and reads the organization's switch and the member's consent again before every provider request.",
      },
      {
        path: "apps/api/src/handlers/chat/messages/revisions/span-edit.ts",
        reason:
          "Proposes an answer rewrite from stored content; reads the thread send mode after loading the answer and refuses anonymized threads.",
      },
      {
        path: "apps/api/src/handlers/chat/stream-chat.ts",
        reason:
          "The chat turn: messages, system text, tools and resumed payloads pass through the turn's third-party boundary right before the request.",
      },
      {
        path: "apps/api/src/handlers/chat/subagent-runner.ts",
        reason:
          "A subagent's brief, messages and tools pass through the parent turn's boundary.",
      },
      {
        path: "apps/api/src/handlers/chat/browse-web-agent.ts",
        reason:
          "The browsing child's task, its suspended run's messages and its tool pass through the parent turn's boundary.",
      },
      {
        path: "apps/api/src/handlers/chat/draft-verification-model.ts",
        reason:
          "The turn's draft check: its request is built from the turn's provider-bound history, which already passed the turn's boundary.",
      },
      {
        path: "apps/api/src/handlers/chat/compaction.ts",
        reason:
          "In-turn compaction: the transcript passes through the turn's boundary, or is already the boundary's output inside the run.",
      },
      {
        path: "apps/api/src/handlers/chat/generate-thread-title.ts",
        reason:
          "Titles a new thread from its first raw turn; reads the thread's send mode right before sending.",
      },
      {
        path: "apps/api/src/handlers/chat/suggest-thread-title.ts",
        reason:
          "Sends the window `loadRecapMessageWindow` returns, which reads the send mode after the messages.",
      },
      {
        path: "apps/api/src/handlers/chat/get-suggested-prompts.ts",
        reason:
          "Sends the window `loadRecapMessageWindow` returns, which reads the send mode after the messages.",
      },
      {
        path: "apps/api/src/handlers/chat/thread-recap.ts",
        reason:
          "Recaps the window `loadRecapMessageWindow` returns, which reads the send mode after the messages.",
      },
      {
        path: "apps/api/src/handlers/skills/from-chat/draft.ts",
        reason:
          "Drafts a skill from the window `loadRecapMessageWindow` returns, which reads the send mode after the messages, and refuses an anonymized thread.",
      },
      {
        path: "apps/api/src/handlers/chat/improve-prompt.ts",
        reason:
          "Sends only the composer text, and refuses a request in anonymized mode.",
      },
      {
        path: "apps/api/src/lib/chat/thread-compaction.ts",
        reason:
          "Background summary: reads the send mode after the delta and again under the checkpoint lock.",
      },
      {
        path: "apps/api/src/lib/scheduler/tasks/memory-extractor.ts",
        reason:
          "Claims skip anonymized threads; reads the send mode after the transcript, right before sending.",
      },
      {
        path: "apps/api/src/lib/workflow/decisions/decide.ts",
        reason:
          "Typed document and corpus questions; chat tool callers prepare their values through the turn boundary before requesting a decision.",
      },
      {
        path: "apps/api/src/lib/docx/ai-field-generator.ts",
        reason:
          "Template AI fields: chat's fill_template sends their prompts and values through the turn's boundary; the fill routes carry no chat content.",
      },
      {
        path: "apps/api/src/lib/templates/suggest-template-fields.ts",
        reason:
          "Chat's suggest_template_fields prepares the text through the turn's boundary first; the template routes carry no chat content.",
      },
      ...MODEL_REQUESTS_WITHOUT_CHAT_CONTENT.map((modulePath) => ({
        path: modulePath,
        reason: "Carries no chat content.",
      })),
      ...EVALUATIONS_OVER_FIXTURES.map((modulePath) => ({
        path: modulePath,
        reason: "Offline evaluation over fixture content.",
      })),
      {
        path: "apps/api/scripts/ai-native-image-canary.ts",
        reason: "Provider canary with synthetic content.",
      },
      {
        path: "apps/api/scripts/ai-provider-canary.ts",
        reason: "Provider canary with synthetic content.",
      },
      {
        path: "apps/api/scripts/ai-provider-cassette-probe.ts",
        reason: "Records provider cassettes from synthetic prompts.",
      },
      {
        path: "apps/api/scripts/benchmark-chat-read-surface.ts",
        reason: "Benchmark with synthetic content.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
