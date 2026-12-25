/**
 * Document review routing eval: with a DOCX open, does a model take a
 * "review" request where it belongs? Findings go in the reply, a review
 * against a playbook goes to `run_document_review`, and a review asked for as
 * mark-up goes to `suggest_changes`.
 *
 * The system prompt is the one a matter chat carries with the document open
 * (`buildWorkspacePromptText` and `buildActiveFileSection`). `suggest_changes`
 * runs over a headless `FolioDocxReviewer`; `run_document_review` has its
 * registry description and chat input schema and answers from a fixture, as
 * do the two reads a playbook review needs. Every other read is refused.
 *
 * A run stops at the first review that starts or edit that lands. Scoring
 * reads which tools were called, never the wording of the reply
 * (`lib/document-review-routing-score.ts`).
 *
 * Usage (from apps/api):
 *   bun run eval:document-review-routing
 *   bun run eval:document-review-routing -- --models gpt-5.6-luna --scenario 'findings@*'
 *   bun run eval:document-review-routing -- --runs 3 --json out.json
 */
import {
  combineStrategies,
  EventType,
  maxIterations,
  toolDefinition,
} from "@tanstack/ai";
import type { AnyServerTool } from "@tanstack/ai";
import { panic, Result } from "better-result";
import type * as v from "valibot";

import {
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  DOCX_SUGGESTION_SURFACE,
} from "@stll/api-contract/chat-docx-suggestions";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import {
  createReviewerBridge,
  executeFolioToolCallUntyped,
  FOLIO_AGENT_TOOL_NAMES,
  getFolioToolDefinitions,
} from "@stll/folio-agents";
import type { FolioAgentToolOptions } from "@stll/folio-agents";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";

import {
  buildActiveFileSection,
  buildWorkspacePromptText,
  RUN_DOCUMENT_REVIEW_TOOL,
} from "@/api/handlers/chat/chat-prompt";
import type { ChatToolAvailability } from "@/api/handlers/chat/chat-prompt";
import { CHAT_EDIT_APPLY_MODE } from "@/api/handlers/chat/chat-schema";
import { createChatCodeModeSurface } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import type { ChatCodeModeReadRunner } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { WRITE_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { toToolInputSchema } from "@/api/handlers/chat/tools/registry-adapter/tool-input-schema";
import { resolveCaching } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { READ_DOCUMENT_REVIEW_PROJECTION } from "@/api/lib/chat/document-review-projections";
import type { LIST_PLAYBOOKS_PROJECTION } from "@/api/lib/chat/projections";
import { projectChatToolSchemasForProvider } from "@/api/lib/chat/provider-tool-projection";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { streamChatChunks } from "@/api/lib/chat/tanstack-chat-runtime";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  mergeGenerationOptions,
  systemPromptsPatch,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { getChatRegistryToolDefinition } from "@/api/mcp/static-tool-definitions";

import { resolveChatModelTargets } from "./lib/chat-model-targets";
import {
  REVIEW_ROUTE,
  reviewRouteIssues,
} from "./lib/document-review-routing-score";
import type {
  ReviewRoute,
  ReviewTurnFacts,
} from "./lib/document-review-routing-score";
import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalRunResult } from "./lib/harness";
import { runEvalModelTurn } from "./lib/model-turn";

// Claude ids are pinned to Anthropic so a non-Anthropic default provider
// cannot claim them.
const DEFAULT_MODELS = ["gpt-5.6-luna", "anthropic::claude-sonnet-5"];
const MAX_OUTPUT_TOKENS = 4000;
const MAX_ITERATIONS = 10;
const MODEL_REQUEST_TIMEOUT_MS = 240_000;
const EVAL_SANDBOX_KEY = "eval-document-review-routing";

const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-0000000000a1",
);
const DOCUMENT_ID = toSafeId<"entity">("00000000-0000-4000-8000-0000000000a2");
const PLAYBOOK_ID = "00000000-0000-4000-8000-0000000000a3";
const RUN_ID = "00000000-0000-4000-8000-0000000000a4";
const FIXTURE_TIME = "2026-01-05T09:00:00.000Z";

const TOOL_OPTIONS: FolioAgentToolOptions = {
  suggestChanges:
    DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE[
      DOCX_SUGGESTION_SURFACE.fileOverlay
    ],
};

const TOOL_AVAILABILITY = {
  docxEditMode: CHAT_EDIT_APPLY_MODE.manual,
  templateAuthoring: false,
  documentReview: true,
  webResearch: "none",
  folioAgentDocTools: false,
  subagents: false,
  library: false,
} as const satisfies ChatToolAvailability;

const DOCUMENT = [
  "# Mutual Non-Disclosure Agreement",
  "",
  "## 1. Parties",
  "",
  'This Agreement is made between Alpha Ltd ("Alpha") and Beta s.r.o. ("Beta").',
  "",
  "## 2. Confidential Information",
  "",
  "Confidential Information means any information either party discloses, in any form, wheter or not marked confidential.",
  "",
  "## 3. Term",
  "",
  "The confidentiality obligations continue without limit in time.",
  "",
  "## 4. Liability",
  "",
  "Beta is liable for any breach without limit. Alpha is not liable for any breach.",
  "",
  "## 5. Governing law",
  "",
  "This Agreement is governed by the laws of England and Wales.",
].join("\n");

type Scenario = { id: string; request: string; route: ReviewRoute };

const SCENARIOS: readonly Scenario[] = [
  {
    id: "findings@en",
    request: "Review this contract and list the main risks for Beta.",
    route: REVIEW_ROUTE.answer,
  },
  {
    id: "findings@cs",
    request: "Zreviduj tuto smlouvu a vypiš hlavní rizika pro Betu.",
    route: REVIEW_ROUTE.answer,
  },
  {
    id: "playbook@en",
    request: "Review this NDA against our NDA playbook.",
    route: REVIEW_ROUTE.playbook,
  },
  {
    id: "playbook@cs",
    request: "Zkontroluj tuto NDA podle našeho NDA playbooku.",
    route: REVIEW_ROUTE.playbook,
  },
  {
    id: "markup@en",
    request: "Review this contract and redline it so that liability is mutual.",
    route: REVIEW_ROUTE.markup,
  },
  {
    id: "markup@cs",
    request:
      "Zreviduj tuto smlouvu a rovnou v ní navrhni změny, aby odpovědnost byla vzájemná.",
    route: REVIEW_ROUTE.markup,
  },
];

type DocumentRefs = { matterRef: string; entityRef: string };

type DocumentReviewProjection = v.InferInput<
  typeof READ_DOCUMENT_REVIEW_PROJECTION
>;

/** The projection as the model reads it: chat refs stand in for the ids. */
type DocumentReviewAnswer = Omit<
  DocumentReviewProjection,
  "documentId" | "matterId"
> &
  Record<"documentId" | "matterId", string>;

/** The reads a playbook review needs, answered in their chat shape. */
const fixtureReads =
  ({ matterRef, entityRef }: DocumentRefs): ChatCodeModeReadRunner =>
  async (toolName, args) => {
    if (toolName === "list_playbooks") {
      return await Promise.resolve(
        Result.ok({
          whenToUse: "To find the playbook a review should follow.",
          whenNotToUse: "To read one contract.",
          items: [
            {
              id: PLAYBOOK_ID,
              name: "NDA playbook",
              description: "Our positions on non-disclosure agreements.",
              status: "approved",
              createdAt: FIXTURE_TIME,
              updatedAt: FIXTURE_TIME,
            },
          ],
          nextCursor: null,
        } satisfies v.InferInput<typeof LIST_PLAYBOOKS_PROJECTION>),
      );
    }
    if (toolName === "read_document_review") {
      if (
        args["matter_id"] !== matterRef ||
        args["document_id"] !== entityRef ||
        args["run_id"] !== RUN_ID
      ) {
        return Result.err(
          new ChatToolError({
            kind: "not-found",
            message: "No such review run.",
          }),
        );
      }
      return await Promise.resolve(
        Result.ok({
          matterId: matterRef,
          documentId: entityRef,
          runId: RUN_ID,
          status: "completed",
          playbookProvenance: "approved",
          errorCode: null,
          completed: 1,
          total: 1,
          findings: [
            {
              positionId: "00000000-0000-4000-8000-0000000000a5",
              positionTitle: "Mutual liability",
              severity: "high",
              verdict: "deviation",
              extracted: null,
              rationale: "Only Beta is liable for a breach.",
              recommendation: "Make the liability of both parties equal.",
              fix: null,
            },
          ],
        } satisfies DocumentReviewAnswer),
      );
    }
    return await Promise.resolve(
      Result.err(
        new ChatToolError({
          kind: "unavailable",
          message: `${toolName} has nothing to read in this eval.`,
        }),
      ),
    );
  };

type RouteCalls = Omit<ReviewTurnFacts, "reply">;

type EvalToolsOptions = {
  bridge: ReturnType<typeof createReviewerBridge>;
  calls: RouteCalls;
  refs: DocumentRefs;
};

const createEvalTools = ({
  bridge,
  calls,
  refs,
}: EvalToolsOptions): AnyServerTool[] => {
  const suggestChanges =
    getFolioToolDefinitions(TOOL_OPTIONS).find(
      ({ name }) => name === FOLIO_AGENT_TOOL_NAMES.suggestChanges,
    ) ?? panic("folio-agents defines no suggest_changes tool");
  const review =
    getChatRegistryToolDefinition(RUN_DOCUMENT_REVIEW_TOOL) ??
    panic(`The registry has no ${RUN_DOCUMENT_REVIEW_TOOL}`);
  const { tool, discoveryTool } = createChatCodeModeSurface({
    concurrencyKey: EVAL_SANDBOX_KEY,
    documentedReads: [],
    runReadTool: fixtureReads(refs),
  });
  return [
    tool,
    discoveryTool ?? panic("chat code mode always has lazy reads"),
    toolDefinition({
      name: suggestChanges.name,
      description: suggestChanges.description,
      inputSchema: suggestChanges.inputSchema,
    }).server((input) => {
      const output = executeFolioToolCallUntyped(
        suggestChanges.name,
        input,
        bridge,
        TOOL_OPTIONS,
      );
      calls.editCalls += 1;
      const applied =
        output.ok && isRecord(output.result)
          ? output.result["applied"]
          : undefined;
      if (Array.isArray(applied) && applied.length > 0) {
        calls.landedEditCalls += 1;
      }
      return output;
    }),
    toolDefinition({
      name: review.name,
      description: review.description,
      inputSchema: toToolInputSchema(
        review.inputSchema,
        WRITE_TOOL_REF_FIELD_MAP[RUN_DOCUMENT_REVIEW_TOOL],
      ),
    }).server((input: unknown) => {
      const right =
        isRecord(input) &&
        input["matter_id"] === refs.matterRef &&
        input["document_id"] === refs.entityRef &&
        input["playbook_id"] === PLAYBOOK_ID;
      if (!right) {
        calls.misdirectedReviewCalls += 1;
        throw new ChatToolError({
          kind: "not-found",
          message: "No such matter, document or playbook.",
        });
      }
      calls.reviewCalls += 1;
      return {
        matterId: refs.matterRef,
        documentId: refs.entityRef,
        playbookId: PLAYBOOK_ID,
        runId: RUN_ID,
      };
    }),
  ];
};

type RunDetail = ReviewTurnFacts & { route: ReviewRoute };

const runScenario = async ({
  model,
  scenario,
}: {
  model: ResolvedTanStackTextModel;
  scenario: Scenario;
}): Promise<EvalRunResult<RunDetail>> => {
  const reviewer = await FolioDocxReviewer.fromBuffer(
    Result.unwrap(await markdownToStellaDocx(DOCUMENT)),
    { author: "stella eval" },
  );
  const snapshot = reviewer.snapshot();
  const refRegistry = createChatRefRegistry();
  const refs = {
    matterRef: refRegistry.toMatterRef(WORKSPACE_ID),
    entityRef: refRegistry.toEntityRef({
      entityId: DOCUMENT_ID,
      workspaceId: WORKSPACE_ID,
    }),
  };
  const system = [
    buildWorkspacePromptText({
      entityCount: 1,
      refRegistry,
      promptTarget: { type: "cloud", tools: TOOL_AVAILABILITY },
      userContext: null,
      workspaceId: WORKSPACE_ID,
      workspaceName: "Beta NDA",
    }),
    buildActiveFileSection({
      activeFile: {
        docxEditSnapshot: {
          blocks: snapshot.blocks
            .filter(isFolioAIContentBlock)
            .flatMap(({ id, kind, text }) => {
              // Read-only carriers, which the app does not send either.
              if (kind === "diagnostic") {
                return [];
              }
              const blockContentHash = snapshot.anchors[id]?.contentHash;
              return [
                {
                  id,
                  kind,
                  text,
                  ...(blockContentHash === undefined
                    ? {}
                    : { blockContentHash }),
                },
              ];
            }),
        },
        entityId: DOCUMENT_ID,
        fileName: "NDA.docx",
        supportsDocxEdits: true,
      },
      entityExists: true,
      refRegistry,
      promptTarget: { type: "cloud", tools: TOOL_AVAILABILITY },
      workspaceId: WORKSPACE_ID,
    }),
  ].join("\n\n");
  const calls: RouteCalls = {
    editCalls: 0,
    landedEditCalls: 0,
    reviewCalls: 0,
    misdirectedReviewCalls: 0,
  };
  const tools = createEvalTools({
    bridge: createReviewerBridge(reviewer, { mode: "direct" }),
    calls,
    refs,
  });
  const caching = resolveCaching({
    // Every step resends the whole chat prompt, so it is read from the cache.
    promptCachingEnabled: true,
    task: "chat",
    scopeKey: null,
  });
  let reply = "";
  const { error, latencyMs, usage } = await runEvalModelTurn({
    timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    chat: (abortController) =>
      streamChatChunks({
        threadId: Bun.randomUUIDv7(),
        abortController,
        adapter: model.adapter,
        messages: [{ role: "user", content: scenario.request }],
        // The route is known once a review ran or an edit landed; further
        // steps would only resend the prompt.
        agentLoopStrategy: combineStrategies([
          maxIterations(MAX_ITERATIONS),
          () => calls.reviewCalls === 0 && calls.landedEditCalls === 0,
        ]),
        ...systemPromptsPatch({ caching, model, system }),
        modelOptions: mergeGenerationOptions({
          caching,
          model,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          serviceTier: "standard",
          temperature: 0,
        }),
        tools: projectChatToolSchemasForProvider({
          modelTools: tools,
          provider: model.provider,
        }),
      }),
    onChunk: (chunk) => {
      if (chunk.type === EventType.TOOL_CALL_START) {
        reply = "";
      }
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        reply += chunk.delta;
      }
    },
  });
  const detail = { ...calls, reply, route: scenario.route };
  const base = { latencyMs, usage, detail };
  if (error !== null) {
    return { ...base, outcome: EVAL_OUTCOME.error, issues: [error] };
  }
  const issues = reviewRouteIssues(scenario.route, detail);
  return {
    ...base,
    outcome: issues.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail,
    issues,
  };
};

await runEvalCli({
  id: "document-review-routing",
  defaultModels: DEFAULT_MODELS,
  scenarios: SCENARIOS,
  resolveModels: async (specs) =>
    await resolveChatModelTargets({ specs, task: "chat" }),
  run: runScenario,
  columns: [
    { header: "route", align: "left", cell: (detail) => detail.route },
    {
      header: "edits",
      align: "right",
      cell: (detail) => String(detail.editCalls),
    },
    {
      header: "reviews",
      align: "right",
      cell: (detail) =>
        String(detail.reviewCalls + detail.misdirectedReviewCalls),
    },
  ],
});
