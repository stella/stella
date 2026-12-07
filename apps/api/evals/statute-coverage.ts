/**
 * Statute coverage eval: asked about one party's legal form, does a model
 * find the rule the act states for that form, beside the general one, and
 * answer from it?
 *
 * The model sees the production `read_statute` tool as the default MCP
 * audience lists it, and the legislation workflow reference as its system
 * prompt. Every call runs through the production tool pipeline over a
 * synthetic consolidation (`lib/statute-coverage-tools.ts`): an abridged
 * Czech Business Corporations Act whose general part, limited liability
 * company title and joint-stock company title each state their own rule on
 * financial assistance and on the general meeting's powers. No corpus,
 * database or network is read.
 *
 * Scoring is deterministic, never a judge (`lib/statute-coverage-score.ts`):
 *
 *   queried   some call searched the act with `query`
 *   surfaced  the query calls together listed every anchor the scenario
 *             names: the party's form's rule and its counterpart (the
 *             general rule, or the other form's)
 *   cited     the answer cites the party's form's section (`§ 311`)
 *
 * A run passes when `surfaced` and `cited` hold. `surfaced` implies
 * `queried`; both are reported, so a run that searched for the wrong term
 * reads apart from one that never searched.
 *
 * Calls real models, so it never runs without an explicit model list:
 *
 *   bun run eval:statute-coverage -- --models anthropic::claude-sonnet-5 --runs 3
 *   bun run eval:statute-coverage -- --models <id> --scenario 'financial-assistance-*' --json out.json
 */

import type { StandardJSONSchemaV1 } from "@standard-schema/spec";
import { EventType, maxIterations, toolDefinition } from "@tanstack/ai";
import type { AnyServerTool } from "@tanstack/ai";
import { panic } from "better-result";

import { env } from "@/api/env";
import { resolveCaching } from "@/api/lib/ai-config";
import { streamChatChunks } from "@/api/lib/chat/tanstack-chat-runtime";
import { toJsonValue } from "@/api/lib/json-value";
import {
  mergeGenerationOptions,
  systemPromptsPatch,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import { buildLegislationWorkflowReference } from "@/api/mcp/legislation-workflow-reference";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import { BUSINESS_CORPORATIONS_ACT_ELI } from "@/api/tests/fixtures/business-corporations-act-excerpt";

import { resolveChatModelTargets } from "./lib/chat-model-targets";
import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalColumn, EvalRunResult } from "./lib/harness";
import { runEvalModelTurn } from "./lib/model-turn";
import { scoreStatuteCoverageRun } from "./lib/statute-coverage-score";
import type {
  StatuteCoverageCall,
  StatuteCoverageScenario,
  StatuteCoverageScore,
} from "./lib/statute-coverage-score";
import {
  callReadStatute,
  errorMessageIn,
  matchedProvisionsIn,
  payloadOf,
  READ_STATUTE,
} from "./lib/statute-coverage-tools";

const MAX_ITERATIONS = 8;
const MAX_OUTPUT_TOKENS = 2000;
const MODEL_REQUEST_TIMEOUT_MS = 180_000;

const ACT = `the Czech Business Corporations Act (ELI ${BUSINESS_CORPORATIONS_ACT_ELI})`;

const SCENARIOS: readonly StatuteCoverageScenario[] = [
  {
    id: "financial-assistance-jsc@en",
    prompt:
      `Our client is a joint-stock company (akciová společnost). It wants to lend money to a buyer of its own shares. ` +
      `Under ${ACT}, what conditions apply? Cite the sections.`,
    surfacedAnchors: ["par_41", "par_311"],
    citedSections: ["311"],
  },
  {
    id: "financial-assistance-jsc@cs",
    prompt:
      `Klient je akciová společnost a chce poskytnout zápůjčku kupujícímu na nabytí svých akcií. ` +
      `Jaké podmínky stanoví zákon o obchodních korporacích (ELI ${BUSINESS_CORPORATIONS_ACT_ELI})? Uveďte paragrafy.`,
    surfacedAnchors: ["par_41", "par_311"],
    citedSections: ["311"],
  },
  {
    id: "financial-assistance-llc@en",
    prompt:
      `Our client is a limited liability company (společnost s ručením omezeným). It wants to secure a loan a third party takes to buy a share in it. ` +
      `Under ${ACT}, what conditions apply? Cite the sections.`,
    surfacedAnchors: ["par_41", "par_200"],
    citedSections: ["200"],
  },
  {
    id: "general-meeting-reserve-llc@cs",
    prompt:
      `Může si valná hromada společnosti s ručením omezeným vyhradit rozhodování o věci, která podle zákona náleží jinému orgánu společnosti? ` +
      `Odpovězte podle zákona o obchodních korporacích (ELI ${BUSINESS_CORPORATIONS_ACT_ELI}) s uvedením paragrafu.`,
    surfacedAnchors: ["par_190", "par_421"],
    citedSections: ["190"],
  },
  {
    id: "general-meeting-reserve-jsc@en",
    prompt:
      `May the general meeting of a joint-stock company reserve to itself a decision the Act assigns to another body of the company? ` +
      `Answer under ${ACT} and cite the section.`,
    surfacedAnchors: ["par_190", "par_421"],
    citedSections: ["421"],
  },
];

const SYSTEM_PROMPT = [
  "You are stella, a legal research assistant. Answer only from what the",
  "tools return, cite the sections you rely on as § N, and answer in the",
  "language of the question.",
  "",
  buildLegislationWorkflowReference("default"),
].join("\n");

const toStandardJsonSchema = (
  jsonSchema: Record<string, unknown>,
): StandardJSONSchemaV1<unknown, unknown> => ({
  "~standard": {
    version: 1,
    vendor: "stella-eval",
    jsonSchema: {
      input: () => jsonSchema,
      output: () => jsonSchema,
    },
  },
});

/** read_statute exactly as the default audience lists it. */
const READ_STATUTE_WIRE =
  toMcpTools(listStaticMcpToolDefinitions("default")).find(
    ({ name }) => name === READ_STATUTE,
  ) ?? panic("The default audience lists read_statute");

const createTools = (calls: StatuteCoverageCall[]): AnyServerTool[] => [
  toolDefinition({
    name: READ_STATUTE_WIRE.name,
    description: READ_STATUTE_WIRE.description ?? "",
    inputSchema: toStandardJsonSchema(READ_STATUTE_WIRE.inputSchema),
  }).server(async (input: unknown) => {
    const result = await callReadStatute(input);
    const payload = payloadOf(result);
    const query =
      isRecord(input) && typeof input["query"] === "string"
        ? input["query"]
        : null;
    calls.push({
      input: toJsonValue(input),
      query,
      matchedAnchors: matchedProvisionsIn(payload).map(({ anchor }) => anchor),
      error: result.isError === true ? errorMessageIn(payload) : null,
    });
    return payload;
  }),
];

type RunDetail = {
  answer: string;
  calls: StatuteCoverageCall[];
  score: StatuteCoverageScore;
};

const runScenario = async ({
  model,
  scenario,
}: {
  model: ResolvedTanStackTextModel;
  scenario: StatuteCoverageScenario;
}): Promise<EvalRunResult<RunDetail>> => {
  env.FEATURE_PUBLIC_LAW = true;
  const caching = resolveCaching({
    promptCachingEnabled: false,
    task: "short-text",
    scopeKey: null,
  });
  const calls: StatuteCoverageCall[] = [];
  let answer = "";
  const { error, latencyMs, usage } = await runEvalModelTurn({
    timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    chat: (abortController) =>
      streamChatChunks({
        threadId: Bun.randomUUIDv7(),
        abortController,
        adapter: model.adapter,
        messages: [{ role: "user", content: scenario.prompt }],
        agentLoopStrategy: maxIterations(MAX_ITERATIONS),
        ...systemPromptsPatch({ caching, model, system: SYSTEM_PROMPT }),
        modelOptions: mergeGenerationOptions({
          caching,
          model,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          serviceTier: "standard",
          temperature: 0,
        }),
        tools: createTools(calls),
      }),
    onChunk: (chunk) => {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        answer += chunk.delta;
      }
    },
  });
  const score = scoreStatuteCoverageRun(scenario, calls, answer);
  const detail = { answer, calls, score };
  if (error !== null) {
    return {
      outcome: EVAL_OUTCOME.error,
      issues: [error],
      latencyMs,
      usage,
      detail,
    };
  }
  const issues = [
    ...score.missingAnchors.map((anchor) => `not surfaced: ${anchor}`),
    ...score.missingCitations.map((section) => `not cited: § ${section}`),
  ];
  return {
    outcome: issues.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail,
    issues,
    latencyMs,
    usage,
    detail,
  };
};

const mark = (value: boolean): string => (value ? "yes" : "no");

const STEPS = ["queried", "surfaced", "cited"] as const;

await runEvalCli({
  id: "statute-coverage",
  // Every call is paid, so the eval runs only with an explicit `--models` list.
  defaultModels: [],
  scenarios: SCENARIOS,
  resolveModels: async (specs) =>
    await resolveChatModelTargets({ specs, task: "short-text" }),
  run: runScenario,
  columns: [
    ...STEPS.map((step): EvalColumn<RunDetail> => ({
      header: step,
      align: "left",
      cell: ({ score }) => mark(score[step]),
    })),
    {
      header: "calls",
      align: "right",
      cell: ({ calls }) => String(calls.length),
    },
  ],
});
