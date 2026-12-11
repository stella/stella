/**
 * Graph tools eval: can a model answer questions about a matter through the
 * graph's three query tools (`lists.graph.nodes.list`,
 * `lists.graph.neighbours.list`, `lists.graph.paths.list`) given only their
 * descriptions and schemas? Each call is parsed by the handler's own query
 * schema and answered by the handler itself, over the synthetic case
 * (`lib/graph-tools-case.ts`) seeded into an in-process database. Scores the
 * steps separately (`lib/graph-tools-score.ts`): looked up first, navigated
 * by returned ids only, used the direct filter, quoted the exact text. A run
 * passes when every step that applies to its scenario holds. A rejected call
 * is kept whole with its issues.
 *
 * Calls real models, so it never runs without an explicit model list:
 *
 *   bun run eval:graph-tools -- --models anthropic::claude-sonnet-5 --runs 3
 *   bun run eval:graph-tools -- --models <id> --scenario en-conflict-quote --json out.json
 */

import { EventType, maxIterations, toolDefinition } from "@tanstack/ai";
import type { AnyServerTool } from "@tanstack/ai";
import * as v from "valibot";

import { toWireInput } from "@stll/api-contract/http-input";

import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import listGraphNeighbours from "@/api/handlers/lists/graph/neighbours/list";
import listGraphNodes from "@/api/handlers/lists/graph/nodes/list";
import listGraphPaths from "@/api/handlers/lists/graph/paths/list";
import { resolveCaching } from "@/api/lib/ai-config";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { streamChatChunks } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { toRouteJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { toJsonValue } from "@/api/lib/json-value";
import {
  projectToProviderSafeJsonSchema,
  providerSafeJsonSchemaOptionsForTanStackProvider,
} from "@/api/lib/provider-safe-json-schema";
import {
  mergeGenerationOptions,
  systemPromptsPatch,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import {
  seedGraphCase,
  seedGraphReviewer,
} from "@/api/tests/helpers/graph-case";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { getTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { resolveChatModelTargets } from "./lib/chat-model-targets";
import { GRAPH_EVAL_TASKS } from "./lib/graph-tools-case";
import type { GraphEvalTask } from "./lib/graph-tools-case";
import { GRAPH_TOOL_NAMES, scoreGraphRun } from "./lib/graph-tools-score";
import type { GraphRunScore, GraphToolCall } from "./lib/graph-tools-score";
import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalColumn, EvalRunResult } from "./lib/harness";
import { runEvalModelTurn } from "./lib/model-turn";

const MAX_ITERATIONS = 8;
const MAX_OUTPUT_TOKENS = 2000;
const MODEL_REQUEST_TIMEOUT_MS = 180_000;

const SYSTEM_PROMPT = [
  "You are stella, a legal assistant answering questions about one matter.",
  "The matter's facts, the claims found in its documents and the documents",
  "the facts come from form a graph you read with the tools given. Answer",
  "only from what the tools return, quote the exact text they give, and",
  "answer in the language of the question.",
].join(" ");

/** Every node id a tool result names, which later calls may navigate by. */
const idsIn = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(idsIn);
  }
  if (!isRecord(value)) {
    return [];
  }
  return [
    ...(typeof value["id"] === "string" && typeof value["kind"] === "string"
      ? [value["id"]]
      : []),
    ...Object.values(value).flatMap(idsIn),
  ];
};

type Matter = {
  db: TestDatabase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const seedMatter = async (): Promise<Matter> => {
  const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
  const userId = toSafeId<"user">(`user_${Bun.randomUUIDv7()}`);
  const workspaceId = createSafeId<"workspace">();
  env.FEATURE_LEGAL_LISTS = true;
  env.API_FEATURE_ACCESS_GRANTS = organizationFeatureGrants(organizationId, [
    LEGAL_LISTS_FEATURE_ID,
    LIST_VERIFICATION_FEATURE_ID,
  ]);
  const db = await getTestDb();
  await seedGraphReviewer({ db, organizationId, userId });
  await seedGraphCase({
    db,
    organizationId,
    userId,
    workspaceId,
    reference: Bun.randomUUIDv7().slice(-8),
  });
  return { db, organizationId, userId, workspaceId };
};

type ToolOutcome =
  | { type: "rejected"; issues: readonly v.BaseIssue<unknown>[] }
  | { type: "handled"; result: unknown };

/** The context a handler runs in for the eval's reviewer, in the matter. */
const handlerContext = (matter: Matter) => ({
  audit: auditRecorderDouble(),
  scopedDb: NO_DB,
  workspaceId: matter.workspaceId,
  session: { activeOrganizationId: matter.organizationId },
  user: { id: matter.userId },
  safeDb: createSafeDb(
    matter.db,
    [matter.workspaceId],
    matter.organizationId,
    matter.userId,
  ),
});

/** Each tool parses its input with its handler's own schema, then runs the
 *  handler: the call a model makes is the call a transport makes. Query values
 *  travel as the strings a URL carries, as they do for a capability call. */
const RUNNERS = {
  [GRAPH_TOOL_NAMES.nodes]: async (matter: Matter, input: unknown) => {
    const parsed = v.safeParse(listGraphNodes.config.query, toWireInput(input));
    return parsed.success
      ? {
          type: "handled",
          result: await listGraphNodes.handler(
            createTestHandlerContext<
              Parameters<typeof listGraphNodes.handler>[0]
            >({ ...handlerContext(matter), query: parsed.output }),
          ),
        }
      : { type: "rejected", issues: parsed.issues };
  },
  [GRAPH_TOOL_NAMES.neighbours]: async (matter: Matter, input: unknown) => {
    const parsed = v.safeParse(
      listGraphNeighbours.config.query,
      toWireInput(input),
    );
    return parsed.success
      ? {
          type: "handled",
          result: await listGraphNeighbours.handler(
            createTestHandlerContext<
              Parameters<typeof listGraphNeighbours.handler>[0]
            >({ ...handlerContext(matter), query: parsed.output }),
          ),
        }
      : { type: "rejected", issues: parsed.issues };
  },
  [GRAPH_TOOL_NAMES.paths]: async (matter: Matter, input: unknown) => {
    const parsed = v.safeParse(listGraphPaths.config.query, toWireInput(input));
    return parsed.success
      ? {
          type: "handled",
          result: await listGraphPaths.handler(
            createTestHandlerContext<
              Parameters<typeof listGraphPaths.handler>[0]
            >({ ...handlerContext(matter), query: parsed.output }),
          ),
        }
      : { type: "rejected", issues: parsed.issues };
  },
} as const satisfies Record<
  (typeof GRAPH_TOOL_NAMES)[keyof typeof GRAPH_TOOL_NAMES],
  (matter: Matter, input: unknown) => Promise<ToolOutcome>
>;

const HANDLERS = {
  [GRAPH_TOOL_NAMES.nodes]: listGraphNodes,
  [GRAPH_TOOL_NAMES.neighbours]: listGraphNeighbours,
  [GRAPH_TOOL_NAMES.paths]: listGraphPaths,
} as const;

const createGraphTools = (
  matter: Matter,
  calls: GraphToolCall[],
  provider: string,
): AnyServerTool[] =>
  Object.values(GRAPH_TOOL_NAMES).map((name) =>
    toolDefinition({
      name,
      description: HANDLERS[name].config.description,
      inputSchema: projectToProviderSafeJsonSchema(
        { ...toRouteJsonSchema(HANDLERS[name].config.query) },
        providerSafeJsonSchemaOptionsForTanStackProvider(provider, "tool"),
      ).schema,
    }).server(async (input: unknown) => {
      const outcome: ToolOutcome = await RUNNERS[name](matter, input);
      if (outcome.type === "rejected") {
        calls.push({
          name,
          input: toJsonValue(input),
          rejected: outcome.issues.map((issue) => issue.message),
          returnedIds: [],
        });
        return {
          error: {
            code: "validation_error",
            issues: outcome.issues.map((issue) => ({
              path: v.getDotPath(issue),
              message: issue.message,
            })),
          },
        };
      }
      calls.push({
        name,
        input: toJsonValue(input),
        rejected: null,
        returnedIds: idsIn(outcome.result),
      });
      return outcome.result;
    }),
  );

const STEPS = [
  "found",
  "grounded",
  "navigated",
  "filtered",
  "answered",
] as const;

type RunDetail = {
  answer: string;
  calls: GraphToolCall[];
  score: GraphRunScore;
};

let seededMatter: Promise<Matter> | null = null;

const runTask = async ({
  model,
  scenario: task,
}: {
  model: ResolvedTanStackTextModel;
  scenario: GraphEvalTask;
}): Promise<EvalRunResult<RunDetail>> => {
  seededMatter ??= seedMatter();
  const matter = await seededMatter;
  const caching = resolveCaching({
    promptCachingEnabled: false,
    task: "short-text",
    scopeKey: null,
  });
  const calls: GraphToolCall[] = [];
  let answer = "";
  const { error, latencyMs, usage } = await runEvalModelTurn({
    timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    chat: (abortController) =>
      streamChatChunks({
        threadId: Bun.randomUUIDv7(),
        abortController,
        adapter: model.adapter,
        messages: [{ role: "user", content: task.prompt }],
        agentLoopStrategy: maxIterations(MAX_ITERATIONS),
        ...systemPromptsPatch({ caching, model, system: SYSTEM_PROMPT }),
        modelOptions: mergeGenerationOptions({
          caching,
          model,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          serviceTier: "standard",
          temperature: 0,
        }),
        tools: createGraphTools(matter, calls, model.provider),
      }),
    onChunk: (chunk) => {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        answer += chunk.delta;
      }
    },
  });
  const score = scoreGraphRun(task, calls, answer);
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
  // A step that does not apply to the task (`null`) is not a miss.
  const issues = STEPS.flatMap((step) =>
    score[step] === false ? [`not ${step}`] : [],
  );
  return {
    outcome: issues.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail,
    issues,
    latencyMs,
    usage,
    detail,
  };
};

const mark = (value: boolean | null): string => {
  if (value === null) {
    return "n/a";
  }
  return value ? "yes" : "no";
};

const count = (
  header: string,
  value: (score: GraphRunScore) => number,
): EvalColumn<RunDetail> => ({
  header,
  align: "right",
  cell: ({ score }) => String(value(score)),
});

await runEvalCli({
  id: "graph-tools",
  // Every call is paid, so the eval runs only with an explicit `--models` list.
  defaultModels: [],
  scenarios: GRAPH_EVAL_TASKS,
  resolveModels: async (specs) =>
    await resolveChatModelTargets({ specs, task: "short-text" }),
  run: runTask,
  columns: [
    ...STEPS.map((step): EvalColumn<RunDetail> => ({
      header: step,
      align: "left",
      cell: ({ score }) => mark(score[step]),
    })),
    count("rejected", (score) => score.rejectedCalls),
    count("calls", (score) => score.calls),
  ],
});
