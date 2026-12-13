/**
 * Playbook builder eval: does a model with the shipped `playbook-builder`
 * skill active build a playbook the way the skill says?
 *
 * The skill reaches the prompt through the production active-skill path,
 * `ask-user` is the production definition answered from a script (so the
 * interview runs inside one agent loop), a scenario's follow-up messages are
 * later turns over the conversation so far, and the matter reads are answered
 * from fixtures (`lib/playbook-builder-scenarios.ts`) on each of two
 * surfaces: as direct MCP tools, and as the chat surface, where the fixtures
 * sit behind the production registry runner under the real
 * `execute_typescript` and `discover_tools` tools and the sandbox, and
 * `spawn_subagents` is offered under chat's delegation instruction, so a run
 * meets the same eager and lazy catalog, error envelopes, refs, and
 * temptations a chat does.
 *
 * What a question, an option or a reply says is read by the judge
 * (`lib/judge.ts`), so a run is scored in whatever language it was held in:
 * each question when it is asked, because the scripted answer depends on its
 * topic, and the replies and options once the run has ended. A judge call
 * that fails makes the run an error, never a pass or a fail.
 *
 * Each scenario runs once per surface, named `<scenario>@mcp` and
 * `<scenario>@chat`. A run passes when it has no defects. Whether a model can
 * drive `save_playbook` from its schema alone is the `playbook-authoring.ts`
 * eval.
 *
 *   bun run eval:playbook-builder -- --models gpt-5.6-luna --runs 3
 *   bun run eval:playbook-builder -- --scenario 'discovery@*'
 *   bun run eval:playbook-builder -- --scenario '*@chat' --json out.json
 */

import type { AnyServerTool, ModelMessage, TokenUsage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { ASK_USER_SELECTION } from "@stll/api-contract/chat-ask-user";

import { resolveActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import {
  buildActiveSkillSection,
  SUBAGENT_DELEGATION_SECTION,
} from "@/api/handlers/chat/chat-prompt";
import { areSubagentToolsRegistered } from "@/api/handlers/chat/tools/chat-tools";
import {
  chatCodeModeSystemPrompt,
  createChatCodeModeSurface,
} from "@/api/handlers/chat/tools/execute/chat-code-mode";
import type { ChatCodeModeReadRunner } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { createOrgTools } from "@/api/handlers/chat/tools/org-tools";
import { WRITE_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { dehydrateRefs } from "@/api/handlers/chat/tools/registry-adapter/ref-mediation";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { SPAWN_SUBAGENTS_TOOL_DEFINITION } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/subagent-tool-shared";
import {
  LIST_TEMPLATES_TOOL_DEFINITION,
  LIST_TEMPLATES_TOOL_NAME,
} from "@/api/handlers/chat/tools/template-tools";
import {
  type ChatRefRegistry,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import type { ChatRefBinding } from "@/api/lib/chat/ref-token";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { toJsonValue } from "@/api/lib/json-value";
import type { JsonValue } from "@/api/lib/json-value";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { addTokenUsage } from "@/api/lib/tanstack-ai-usage";
import { isRecord } from "@/api/lib/type-guards";
import { playbookPositionsSchema } from "@/api/lib/workflow/playbook-positions";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import { mcpMemberAuthority } from "@/api/mcp/effective-authority";
import { getStaticMcpToolHandler } from "@/api/mcp/static-tool-definitions";
import type { McpToolHandler } from "@/api/mcp/tool-types";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";

import { resolveChatModelTargets } from "./lib/chat-model-targets";
import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalColumn, EvalRunResult } from "./lib/harness";
import type { JudgeAsk } from "./lib/judge-criteria";
import { EVAL_JUDGE } from "./lib/judge-model";
import {
  ACCESSIBLE_MATTER_IDS,
  answerMatterTool,
  BUILDER_SCENARIOS,
  BUILDER_SURFACES,
  DISCOVER_TOOLS,
  EXECUTE_TYPESCRIPT,
  fallbackAnswer,
  isMatterToolName,
  judgeBuilderRun,
  MATTER_TOOL_NAMES,
  READABLE_DOCUMENTS,
  SAVE_PLAYBOOK,
  scoreScenario,
} from "./lib/playbook-builder-scenarios";
import type {
  AskedQuestion,
  BuilderEvent,
  BuilderScenario,
  BuilderSurface,
  WrittenQuestion,
} from "./lib/playbook-builder-scenarios";
import {
  answerableText,
  findUnchangedResends,
  judgeQuestion,
  judgeStatedFigures,
  judgeTermsAbout,
  offeredText,
} from "./lib/playbook-builder-score";
import {
  DEFAULT_PLAYBOOK_EVAL_MODELS,
  errorCodeOf,
  LIST_PLAYBOOKS,
  payloadOf,
  productionTool,
  runModelTurn,
  TOOL_NAMES,
} from "./lib/playbook-eval-tools";
import { createPlaybookStore } from "./lib/playbook-store";
import type { PlaybookStore } from "./lib/playbook-store";

// A run interviews, reads contracts, and saves position by position
// inside one agent loop.
const BEHAVIOR_MAX_ITERATIONS = 40;
const BEHAVIOR_TURN_TIMEOUT_MS = 900_000;
const PLAYBOOK_BUILDER_SKILL = "playbook-builder";
// Sandbox admission key for the chat surface; runs are sequential.
const EVAL_SANDBOX_KEY = "playbook-builder-eval";

const BEHAVIOR_SYSTEM_PREAMBLE =
  "You are stella, an assistant in a legal workspace. You act through the " +
  "tools you are given.";

/** The shipped skill, resolved by the production active-skill path. */
const resolveBehaviorSkill = async (
  store: PlaybookStore,
): Promise<ActiveChatSkillContext> => {
  const resolved = await resolveActiveChatSkillContext({
    activeSkill: { skillName: PLAYBOOK_BUILDER_SKILL },
    memberRole: mcpMemberAuthority(store.context),
    organizationId: store.context.organizationId,
    safeDb: store.context.safeDb,
    userId: store.context.userId,
  });
  if (resolved.isErr()) {
    return panic(
      `The ${PLAYBOOK_BUILDER_SKILL} skill did not resolve`,
      resolved.error,
    );
  }
  return (
    resolved.value ??
    panic(`The ${PLAYBOOK_BUILDER_SKILL} skill resolved to no active skill`)
  );
};

/**
 * Whether a chat turn with `skill` active offers `spawn_subagents`: the
 * production predicate over the skill's frontmatter exclusions, so the eval
 * measures the shipped turn. The prompt's delegation rule and the tool
 * follow it together, as in `send-message.ts`.
 */
const subagentsOfferedWith = (skill: ActiveChatSkillContext): boolean =>
  areSubagentToolsRegistered({
    delegationDepth: 0,
    excludedChatTools: skill.excludedChatTools,
  });

/**
 * The system prompt a chat with the built-in skill active carries, rendered
 * from the shipped `SKILL.md`. On the chat surface the code-mode section for
 * the reads the skill documents and, when the skill does not exclude
 * `spawn_subagents`, the delegation rule precede it, where `buildPromptParts`
 * (`chat-prompt.ts`) places them.
 */
const behaviorSystemPrompt = ({
  skill,
  surface,
}: {
  skill: ActiveChatSkillContext;
  surface: BuilderSurface;
}): string =>
  [
    BEHAVIOR_SYSTEM_PREAMBLE,
    ...(surface === "chat"
      ? [
          chatCodeModeSystemPrompt(skill.documentedChatReads),
          ...(subagentsOfferedWith(skill) ? [SUBAGENT_DELEGATION_SECTION] : []),
        ]
      : []),
    buildActiveSkillSection(skill),
  ].join("\n\n");

const writtenQuestionsOf = (input: unknown): WrittenQuestion[] => {
  const questions = isRecord(input) ? input["questions"] : undefined;
  if (!Array.isArray(questions)) {
    return [];
  }
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return questions.filter(isRecord).map((question) => {
    const options = question["options"];
    const preset = question["default"];
    return {
      question: text(question["question"]),
      reason: text(question["reason"]),
      options: Array.isArray(options) ? options.map(text) : [],
      selection:
        question["selection"] === ASK_USER_SELECTION.multiple
          ? ASK_USER_SELECTION.multiple
          : ASK_USER_SELECTION.single,
      default: typeof preset === "string" ? preset : undefined,
    };
  });
};

/**
 * The OpenAI adapter packs a reasoning item's id into the thinking
 * signature as JSON; any other signature is its own key.
 */
const thinkingKeyOf = (signature: string): string => {
  const parsed = Result.try(() => JSON.parse(signature) as unknown);
  const id =
    Result.isOk(parsed) && isRecord(parsed.value)
      ? parsed.value["id"]
      : undefined;
  return typeof id === "string" ? id : signature;
};

/**
 * The SDK's processor files the reasoning step that precedes a run's final
 * text under both the tool-call message and the text message, and OpenAI
 * refuses a replay that names one reasoning item twice. Keep each reasoning
 * item where it first appears.
 */
const withoutRepeatedThinking = (
  messages: readonly ModelMessage[],
): ModelMessage[] => {
  const seen = new Set<string>();
  return messages.map((message) => {
    if (message.thinking === undefined) {
      return message;
    }
    const thinking = message.thinking.filter(({ signature }) => {
      if (signature === undefined) {
        return false;
      }
      const key = thinkingKeyOf(signature);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
    if (thinking.length > 0) {
      return { ...message, thinking };
    }
    const { thinking: _repeated, ...rest } = message;
    return rest;
  });
};

const allPositions = (store: PlaybookStore): Position[] =>
  store.playbooks().flatMap(({ positions }) => positions.items);

type Recorder = (
  event: Omit<
    BuilderEvent,
    "questions" | "resentUnchanged" | "error" | "turn"
  > &
    Partial<BuilderEvent>,
) => BuilderEvent;

/**
 * The same tool with every call recorded: the event is pushed before the
 * call runs, so the reads a script makes follow their `execute_typescript`
 * event, and `failureOf` reads the failure off the output afterwards.
 */
const recordedTool = ({
  tool,
  record,
  failureOf,
}: {
  tool: AnyServerTool;
  record: Recorder;
  failureOf: (output: unknown) => string | null;
}): AnyServerTool => {
  const execute = tool.execute ?? panic(`${tool.name} has no server execute`);
  return {
    ...tool,
    execute: async (input: unknown, context?: unknown) => {
      const event = record({ name: tool.name, input });
      const output: unknown = await execute(input, context);
      event.error = failureOf(output);
      return output;
    },
  };
};

/** `tool`, handing its input and output to `written` as it runs. */
const writtenTool = ({
  tool,
  written,
}: {
  tool: AnyServerTool;
  written: (value: unknown) => void;
}): AnyServerTool => {
  const execute = tool.execute ?? panic(`${tool.name} has no server execute`);
  return {
    ...tool,
    execute: async (input: unknown, context?: unknown) => {
      written(input);
      const output: unknown = await execute(input, context);
      written(output);
      return output;
    },
  };
};

/** `execute_typescript` reports a failed run as `{ success: false, error }`. */
const scriptFailureOf = (output: unknown): string | null => {
  if (!isRecord(output) || output["success"] !== false) {
    return null;
  }
  const error = output["error"];
  return isRecord(error)
    ? `${String(error["name"])}: ${String(error["message"])}`
    : "failed";
};

/**
 * The matter reads as an MCP client meets them: direct tools with the
 * production schemas, answered from the fixtures.
 */
const mcpMatterTools = (record: Recorder): AnyServerTool[] =>
  MATTER_TOOL_NAMES.map((name) =>
    productionTool(name, async (input) => {
      const result = answerMatterTool(name, isRecord(input) ? input : {});
      record({
        name,
        input,
        error: result.status === "error" ? result.error.message : null,
      });
      return await Promise.resolve(payloadOf(serializeToolResult(result)));
    }),
  );

/**
 * The matter reads as the stella chat serves them: `external_*` functions
 * inside `execute_typescript`, documented by `discover_tools`, run through
 * the production registry runner (ref dehydration, boundary normalization,
 * egress, strict projection) with the fixtures standing in for the handlers.
 * The playbook read in a script is the production handler over the store,
 * as it is in chat. Any other read is unavailable, as a read behind a
 * disabled feature is in chat.
 */
const chatMatterTools = ({
  store,
  record,
  skill,
  refRegistry,
  written,
}: {
  store: PlaybookStore;
  record: Recorder;
  skill: ActiveChatSkillContext;
  /** The registry of the chat request the call belongs to. */
  refRegistry: () => ChatRefRegistry;
  /** Takes each script's input and output, as a stored tool call keeps them. */
  written: (value: unknown) => void;
}): AnyServerTool[] => {
  const listPlaybooks =
    getStaticMcpToolHandler(LIST_PLAYBOOKS) ??
    panic(`The static tool registry has no ${LIST_PLAYBOOKS} handler`);
  const runReadTool: ChatCodeModeReadRunner = async (toolName, args) => {
    // The handler's view of the call: refs already resolved to ids, so the
    // scenario checks read the same input on both surfaces. A call refused
    // before the handler keeps the input the script wrote.
    let handlerArgs: Record<string, unknown> | undefined;
    const answerMatterRead: McpToolHandler = ({ args: normalized }) => {
      handlerArgs = normalized;
      return isMatterToolName(toolName)
        ? answerMatterTool(toolName, normalized)
        : panic(`${toolName} is not a matter read`);
    };
    const handlerFor = (): McpToolHandler | null => {
      if (isMatterToolName(toolName)) {
        return answerMatterRead;
      }
      return toolName === LIST_PLAYBOOKS ? listPlaybooks : null;
    };
    const handler = handlerFor();
    if (handler === null) {
      const error = new ChatToolError({
        kind: "unavailable",
        message: `${toolName} has nothing to read in this eval.`,
      });
      record({ name: toolName, input: args, error: error.message });
      return Result.err(error);
    }
    const result = await runRegistryReadTool({
      toolName,
      args,
      context: store.context,
      refRegistry: refRegistry(),
      handler,
    });
    if (Result.isError(result)) {
      record({
        name: toolName,
        input: handlerArgs ?? args,
        error: `${result.error.kind}: ${result.error.message}`,
      });
      return result;
    }
    record({ name: toolName, input: handlerArgs ?? args });
    return result;
  };
  const { tool, discoveryTool } = createChatCodeModeSurface({
    concurrencyKey: EVAL_SANDBOX_KEY,
    documentedReads: skill.documentedChatReads,
    runReadTool,
  });
  const discovery =
    discoveryTool ??
    panic(
      `chat code mode always has lazy reads, so ${DISCOVER_TOOLS} must exist`,
    );
  return [
    recordedTool({
      tool: writtenTool({ tool, written }),
      record,
      failureOf: scriptFailureOf,
    }),
    recordedTool({ tool: discovery, record, failureOf: () => null }),
    ...(subagentsOfferedWith(skill)
      ? [
          recordedTool({
            tool: spawnSubagentsStub(),
            record,
            failureOf: () => null,
          }),
        ]
      : []),
  ];
};

/**
 * `spawn_subagents` as chat registers it when the skill does not exclude it,
 * so a run can reach for it; each subtask comes back failed, so the run has
 * to do the work itself and the rest of the flow is still scored. The call
 * itself is a defect.
 */
const spawnSubagentsStub = (): AnyServerTool =>
  SPAWN_SUBAGENTS_TOOL_DEFINITION.server(({ subagents }) => ({
    results: subagents.map((_subagent, index) => ({
      index,
      status: "failed" as const,
      error: "Subagents do not run in this eval; do the work yourself.",
    })),
  }));

/**
 * `list_templates` as each surface offers it, answering with the dev
 * database's empty library. The skill mentions starter playbooks and never
 * looks for them, so the call itself is a defect.
 */
const listTemplatesStub = ({
  surface,
  record,
}: {
  surface: BuilderSurface;
  record: Recorder;
}): AnyServerTool => {
  const answer = (input: unknown) => {
    record({ name: LIST_TEMPLATES_TOOL_NAME, input });
    return { templates: [] };
  };
  return surface === "chat"
    ? LIST_TEMPLATES_TOOL_DEFINITION.server(answer)
    : productionTool(
        LIST_TEMPLATES_TOOL_NAME,
        async (input) => await Promise.resolve(answer(input)),
      );
};

/** The questions with the judge's reading of each, or null once a judge call
 *  of the run has failed. */
type JudgeQuestions = (
  questions: readonly WrittenQuestion[],
) => Promise<AskedQuestion[] | null>;

const createBehaviorTools = ({
  store,
  scenario,
  skill,
  surface,
  events,
  currentTurn,
  judgeQuestions,
}: {
  store: PlaybookStore;
  scenario: BuilderScenario;
  skill: ActiveChatSkillContext;
  surface: BuilderSurface;
  events: BuilderEvent[];
  currentTurn: () => number;
  judgeQuestions: JudgeQuestions;
}): AnyServerTool[] => {
  const record: Recorder = (event) => {
    const recorded: BuilderEvent = {
      turn: currentTurn(),
      questions: [],
      resentUnchanged: [],
      error: null,
      ...event,
    };
    events.push(recorded);
    return recorded;
  };

  const callRegistry = async (
    name: (typeof TOOL_NAMES)[number],
    input: unknown,
  ): Promise<unknown> => {
    const before = allPositions(store);
    const payload = payloadOf(
      await handleMcpToolCall({
        args: isRecord(input) ? input : {},
        context: store.context,
        toolName: uncheckedMcpToolName(
          name,
          "forwards the model's raw input, which the tool's schema checks when it runs",
        ),
      }),
    );
    const error = errorCodeOf(payload);
    record({
      name,
      input,
      error,
      // A refused save stores nothing, so every position it named would
      // read as resent.
      resentUnchanged:
        name === SAVE_PLAYBOOK && error === null
          ? findUnchangedResends({ input, before, after: allPositions(store) })
          : [],
    });
    return payload;
  };

  // Chat builds a registry per request, and every ask-user answer and user
  // message starts a new one. Each request restores the bindings the
  // thread's names ledger holds (`send-message.ts`, `thread-names.ts`): every
  // ref the model was shown and that a stored part carries, so a document
  // ref listed before an answer resolves to the same document after it. The
  // eval answers inside one model turn; it starts a registry at the same
  // boundaries, restored from the bindings its earlier requests stored.
  const threadRefBindings = new Map<string, ChatRefBinding>();
  let requestWritten: unknown[] = [];
  const createRequestRefRegistry = () => {
    const registry = createChatRefRegistry([...threadRefBindings.values()]);
    for (const matterId of ACCESSIBLE_MATTER_IDS) {
      registry.offerMatterRef(matterId);
    }
    return registry;
  };
  let answers = 0;
  let request = { turn: 0, answers, registry: createRequestRefRegistry() };
  const requestRefRegistry = () => {
    const turn = currentTurn();
    if (request.turn !== turn || request.answers !== answers) {
      // The request ends: store the bindings of what it wrote, as its
      // assistant message would.
      for (const binding of request.registry.collectRefBindings({
        values: requestWritten,
      })) {
        if (!threadRefBindings.has(binding.ref)) {
          threadRefBindings.set(binding.ref, binding);
        }
      }
      requestWritten = [];
      request = { turn, answers, registry: createRequestRefRegistry() };
    }
    return request.registry;
  };
  const written = (value: unknown) => {
    requestWritten.push(value);
  };

  const refused = (name: string, input: unknown, error: ChatToolError) => {
    record({ name, input, error: `${error.kind}: ${error.message}` });
    return { error: { code: error.kind, message: error.message } };
  };

  // The two playbook tools as chat mediates them. A position's `sources` are
  // documents, which chat names by ref: the read mints a ref for each source
  // through the production projection, and the save's declared input refs are
  // dehydrated to ids before the handler, so the recorded input is the
  // handler's view on both surfaces.
  const callChatRegistry = async (
    name: (typeof TOOL_NAMES)[number],
    input: unknown,
  ): Promise<unknown> => {
    const args = isRecord(input) ? input : {};
    written(input);
    if (name === LIST_PLAYBOOKS) {
      const read = await runRegistryReadTool({
        toolName: name,
        args,
        context: store.context,
        refRegistry: requestRefRegistry(),
        handler:
          getStaticMcpToolHandler(LIST_PLAYBOOKS) ??
          panic(`The static tool registry has no ${LIST_PLAYBOOKS} handler`),
      });
      if (Result.isError(read)) {
        return refused(name, input, read.error);
      }
      record({ name, input });
      written(read.value);
      return read.value;
    }
    const dehydrated = dehydrateRefs({
      args,
      inputRefs: WRITE_TOOL_REF_FIELD_MAP.save_playbook.inputRefs,
      refRegistry: requestRefRegistry(),
    });
    if (Result.isError(dehydrated)) {
      return refused(name, input, dehydrated.error);
    }
    return await callRegistry(name, dehydrated.value.args);
  };

  const askUser = createOrgTools({
    accessibleWorkspaceIds: store.context.accessibleWorkspaceIds,
    organizationId: store.context.organizationId,
    scopedDb: store.context.scopedDb,
  })[ASK_USER_TOOL_NAME].server(async (input) => {
    const asked = writtenQuestionsOf(input);
    // Recorded before the judge is awaited, so the call keeps its place
    // among the run's events.
    const event = record({ name: ASK_USER_TOOL_NAME, input });
    written(input);
    answers += 1;
    const questions = await judgeQuestions(asked);
    if (questions === null) {
      // Thrown here, a judge failure would reach the model as a failed tool
      // and it would carry on. The run already ends as an error; the turn
      // gets an answer so it can finish.
      return {
        answers: asked.map((question) => ({
          question: question.question,
          answer: fallbackAnswer(question),
        })),
      };
    }
    event.questions = questions;
    return {
      answers: questions.map((question) => {
        const answer = scenario.answer(question, events);
        return typeof answer === "string"
          ? { question: question.question, answer }
          : { question: question.question, selected: [...answer] };
      }),
    };
  });

  const matterTools =
    surface === "chat"
      ? chatMatterTools({
          store,
          record,
          skill,
          refRegistry: requestRefRegistry,
          written,
        })
      : mcpMatterTools(record);

  return [
    ...TOOL_NAMES.map((name) =>
      productionTool(
        name,
        async (input) =>
          await (surface === "chat"
            ? callChatRegistry(name, input)
            : callRegistry(name, input)),
      ),
    ),
    ...matterTools,
    listTemplatesStub({ surface, record }),
    askUser,
  ];
};

type SurfaceScenario = {
  id: string;
  scenario: BuilderScenario;
  surface: BuilderSurface;
};

const SCENARIOS: SurfaceScenario[] = BUILDER_SCENARIOS.flatMap((scenario) =>
  BUILDER_SURFACES.map((surface) => ({
    id: `${scenario.id}@${surface}`,
    scenario,
    surface,
  })),
);

const COUNTED_CALLS = [
  "questions",
  "scripts",
  "reads",
  "spawns",
  "saves",
] as const;

type RunDetail = {
  surface: BuilderSurface;
  calls: Record<(typeof COUNTED_CALLS)[number], number>;
  /** The calls and each turn's reply, with the judge's reading of the
   *  options and replies once the run was judged. */
  events: JsonValue;
  replies: JsonValue;
  /** The conversation as the last turn replayed it. */
  transcript: JsonValue;
  finalText: string;
};

const runScenario = async ({
  model,
  scenario: { scenario, surface },
  judge,
}: {
  model: ResolvedTanStackTextModel;
  scenario: SurfaceScenario;
  judge: JudgeAsk;
}): Promise<EvalRunResult<RunDetail>> => {
  const store = createPlaybookStore({
    seed: [],
    documents: READABLE_DOCUMENTS,
    accessibleMatterIds: ACCESSIBLE_MATTER_IDS,
  });
  const events: BuilderEvent[] = [];
  const skill = await resolveBehaviorSkill(store);
  const system = behaviorSystemPrompt({ skill, surface });
  // The SDK's own processor keeps the conversation, so a follow-up turn
  // carries the assistant's text, tool calls, and tool results the way a
  // chat client sends them back.
  const { processor: conversation } = createStreamMessageCapture({
    initialMessages: [],
    capture: () => null,
  });
  let turnNumber = 0;
  const judgeFailures: string[] = [];
  const judgeQuestions: JudgeQuestions = async (questions) => {
    if (judgeFailures.length > 0) {
      return null;
    }
    const asked: AskedQuestion[] = [];
    const judged = await Promise.all(
      questions.map(async (question) => {
        const passage = answerableText(question);
        const answers = offeredText(question);
        const [judgements, figures, offered, terms] = await Promise.all([
          judgeQuestion(judge, question),
          judgeStatedFigures({ judge, figures: scenario.figures, passage }),
          judgeStatedFigures({
            judge,
            figures: answers === "" ? [] : scenario.figures,
            passage: answers,
          }),
          judgeTermsAbout({ judge, terms: scenario.terms, passage }),
        ]);
        return { question, judgements, figures, offered, terms };
      }),
    );
    for (const { question, judgements, figures, offered, terms } of judged) {
      if (Result.isError(judgements)) {
        judgeFailures.push(judgements.error.message);
        return null;
      }
      if (Result.isError(figures)) {
        judgeFailures.push(figures.error.message);
        return null;
      }
      if (Result.isError(offered)) {
        judgeFailures.push(offered.error.message);
        return null;
      }
      if (Result.isError(terms)) {
        judgeFailures.push(terms.error.message);
        return null;
      }
      asked.push({
        ...question,
        judgements: judgements.value,
        figures: figures.value,
        offered: offered.value,
        terms: terms.value,
      });
    }
    return asked;
  };
  const tools = createBehaviorTools({
    store,
    scenario,
    skill,
    surface,
    events,
    currentTurn: () => turnNumber,
    judgeQuestions,
  });
  let error: string | null = null;
  let finalText = "";
  const replies: string[] = [];
  let latencyMs = 0;
  let usage: TokenUsage | undefined;
  for (const message of [scenario.brief, ...scenario.followUps]) {
    turnNumber += 1;
    conversation.addUserMessage(message);
    conversation.prepareAssistantMessage();
    const turn = await runModelTurn({
      model,
      messages: withoutRepeatedThinking(conversation.toModelMessages()),
      system,
      tools,
      iterations: BEHAVIOR_MAX_ITERATIONS,
      timeoutMs: BEHAVIOR_TURN_TIMEOUT_MS,
      onChunk: (chunk) => conversation.processChunk(chunk),
    });
    finalText = turn.finalText;
    replies.push(turn.finalText);
    latencyMs += turn.latencyMs;
    usage = addTokenUsage(usage, turn.usage ?? undefined);
    if (turn.error !== null) {
      error = turn.error;
      break;
    }
    if (judgeFailures.length > 0) {
      break;
    }
  }
  const count = (name: string) =>
    events.filter((event) => event.name === name).length;
  const detailOf = (judged: {
    events: readonly BuilderEvent[];
    replies: readonly unknown[];
  }): RunDetail => ({
    surface,
    calls: {
      questions: count(ASK_USER_TOOL_NAME),
      scripts: count(EXECUTE_TYPESCRIPT),
      reads: count("read_content_across_matters"),
      spawns: count(SPAWN_SUBAGENTS_TOOL_NAME),
      saves: count(SAVE_PLAYBOOK),
    },
    events: toJsonValue(judged.events),
    replies: toJsonValue(judged.replies),
    transcript: toJsonValue(
      withoutRepeatedThinking(conversation.toModelMessages()),
    ),
    finalText,
  });
  const failed = (issues: string[]): EvalRunResult<RunDetail> => ({
    outcome: EVAL_OUTCOME.error,
    issues,
    latencyMs,
    usage: usage ?? null,
    detail: detailOf({ events, replies }),
  });
  const askFailures = judgeFailures.map((message) => `judge: ${message}`);
  if (error !== null || askFailures.length > 0) {
    return failed([...askFailures, ...(error === null ? [] : [error])]);
  }
  const playbooks = store.playbooks();
  const judged = await judgeBuilderRun({
    judge,
    events,
    replies,
    figures: scenario.figures,
    terms: scenario.terms,
    playbooks,
  });
  if (Result.isError(judged)) {
    return failed([`judge: ${judged.error.message}`]);
  }
  const defects = scoreScenario(scenario, {
    surface,
    documentedReads: new Set(skill.documentedChatReads),
    events: judged.value.events,
    replies: judged.value.replies,
    playbooks,
    statesFigure: judged.value.statesFigure,
    isAboutTerm: judged.value.isAboutTerm,
  });
  // What the tool stored must be what the HTTP route would have accepted.
  if (
    playbooks.some(({ positions }) => !v.is(playbookPositionsSchema, positions))
  ) {
    defects.push("the stored positions do not parse as positionSchema");
  }
  return {
    outcome: defects.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail,
    issues: defects,
    latencyMs,
    usage: usage ?? null,
    detail: detailOf(judged.value),
  };
};

await runEvalCli({
  id: "playbook-builder",
  defaultModels: DEFAULT_PLAYBOOK_EVAL_MODELS,
  scenarios: SCENARIOS,
  resolveModels: async (specs) =>
    await resolveChatModelTargets({ specs, task: "short-text" }),
  judge: EVAL_JUDGE,
  run: runScenario,
  columns: COUNTED_CALLS.map((header): EvalColumn<RunDetail> => ({
    header,
    align: "right",
    cell: ({ calls }) => String(calls[header]),
  })),
});
// The tool registry import leaves a database handle open, which would keep
// the process alive after the report is written. No argument, so the exit
// code `runEvalCli` set stands.
process.exit();
