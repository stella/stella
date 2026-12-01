/**
 * create-document drafting benchmark: can a (cheap) model write legal
 * source the docx-core compiler accepts, and how much does the compiler
 * have to normalize?
 *
 * Each task is one user request. The model gets the production
 * `create-document` tool definition (the same description and schema the
 * chat registers) and a minimal system prompt; the script captures the
 * `source` it hands the tool, compiles it with `compileLegalSourceToDocument`,
 * and scores:
 *
 *   verdict      ok / repair (compile errors) / no-call (tool never called) /
 *                bad-input (tool called with an unusable payload) / error
 *                (the provider refused the request)
 *   errors       compile error codes, or the provider error
 *   fixes        normalizations the compiler applied (fix codes)
 *   warnings     kept-but-suspect constructs
 *   leaks        literal markdown left in document text (`**`, backticks,
 *                `#` headings, unhighlighted `[[`)
 *   whole-bold   body paragraphs bold from end to end
 *   missing      structure the task asked for that the draft lacks
 *
 * No dev stack needed; models resolve from instance credentials (.env).
 *
 * Usage (from apps/api):
 *   bun run eval:create-document
 *   bun run eval:create-document -- --models gpt-5.6-luna,anthropic::claude-sonnet-5
 *   bun run eval:create-document -- --runs 3 --scenario en-nda --json out.json --sources-dir out/sources
 *
 * Model ids use `provider::modelId` or a bare id resolved through the
 * default provider chain (see `resolveTanStackTextModel`).
 */
import { EventType, maxIterations } from "@tanstack/ai";
import type { TokenUsage } from "@tanstack/ai";
import { panic } from "better-result";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { createDocumentInputSchema } from "@stll/api-contract/chat-create-document";
import { compileLegalSourceToDocument } from "@stll/docx-core";
import type {
  BlockContent,
  LegalDraftBlock,
  LegalSourceCompileResult,
  Paragraph,
} from "@stll/docx-core";

import { createCreateDocumentTool } from "@/api/handlers/chat/tools/create-document-tool";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  streamChatChunks,
  toolCallEndInputOf,
} from "@/api/lib/chat/tanstack-chat-runtime";
import {
  mergeGenerationOptions,
  systemPromptsPatch,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";

import { resolveChatModelTargets } from "./lib/chat-model-targets";
import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalColumn, EvalRunResult } from "./lib/harness";
import { runEvalModelTurn } from "./lib/model-turn";

// A bare id resolves through whichever configured provider rates it (GPT
// models may come from OpenAI or OpenRouter); Claude ids are pinned to
// Anthropic so a non-Anthropic default provider cannot claim them.
const DEFAULT_MODELS = ["gpt-5.6-luna", "anthropic::claude-sonnet-5"];
const MAX_OUTPUT_TOKENS = 6000;
// A whole draft can take a minute on a slow model; a stalled provider must
// not hang the run.
const MODEL_REQUEST_TIMEOUT_MS = 180_000;

const SYSTEM_PROMPT =
  "You are stella, a drafting assistant for lawyers. When the user asks for " +
  "a document, call the create-document tool once with the complete source. " +
  "Write in the language the user writes in.";

/** A structural property the request calls for, checked on the draft blocks. */
type StructuralExpectation =
  | { type: "signatures" }
  | { type: "list"; ordered: boolean }
  | { type: "table"; columns: number };

const signatures: StructuralExpectation = { type: "signatures" };
const orderedList: StructuralExpectation = { type: "list", ordered: true };
const bulletList: StructuralExpectation = { type: "list", ordered: false };
const tableWithColumns = (columns: number): StructuralExpectation => ({
  type: "table",
  columns,
});

const expectationLabel = (expectation: StructuralExpectation): string => {
  switch (expectation.type) {
    case "signatures":
      return "signatures";
    case "list":
      return expectation.ordered ? "ordered list" : "bullet list";
    case "table":
      return `table with ${String(expectation.columns)} columns`;
    default:
      expectation satisfies never;
      return panic(`Unhandled expectation: ${String(expectation)}`);
  }
};

const expectationHolds = (
  expectation: StructuralExpectation,
  blocks: readonly LegalDraftBlock[],
): boolean => {
  switch (expectation.type) {
    case "signatures":
      return blocks.some((block) => block.type === "signatures");
    case "list":
      return blocks.some(
        (block) =>
          block.type === "list" && block.ordered === expectation.ordered,
      );
    case "table":
      return blocks.some(
        (block) =>
          block.type === "table" &&
          block.table.headers.length === expectation.columns &&
          block.table.rows.every((row) => row.length === expectation.columns),
      );
    default:
      expectation satisfies never;
      return panic(`Unhandled expectation: ${String(expectation)}`);
  }
};

type EvalTask = {
  id: string;
  prompt: string;
  expects: readonly StructuralExpectation[];
};

const TASKS: readonly EvalTask[] = [
  {
    id: "cs-power-of-attorney",
    prompt:
      "Připrav plnou moc, kterou Jan Novák (nar. 1. 2. 1980, bytem Praha 5) " +
      "zmocňuje advokáta Mgr. Petra Svobodu k zastupování ve sporu s firmou " +
      "Alfa s.r.o. o zaplacení 250 000 Kč. Česky, s podpisovým blokem.",
    expects: [signatures],
  },
  {
    id: "en-nda",
    prompt:
      "Draft a mutual NDA between Alpha Ltd (England) and Beta s.r.o. (Czech " +
      "Republic) for evaluating a software partnership: definitions, a " +
      "three-year term, a table listing the categories of confidential " +
      "information with their handling rules, and signature blocks.",
    expects: [tableWithColumns(2), signatures],
  },
  {
    id: "de-kuendigung",
    prompt:
      "Schreibe ein formelles Kündigungsschreiben für meinen Mobilfunkvertrag " +
      "bei der Telekom, Kundennummer 12345, zum nächstmöglichen Termin, mit " +
      "Bitte um schriftliche Bestätigung. Auf Deutsch.",
    expects: [],
  },
  {
    id: "bilingual-services",
    prompt:
      "Draft a short services agreement in Czech and English side by side " +
      "(two columns, Czech left, English right) between Gamma a.s. as client " +
      "and Delta Consulting s.r.o. as provider: scope, fees of 50 000 CZK per " +
      "month, three-month notice, Czech governing law. Signatures for both.",
    expects: [tableWithColumns(2), signatures],
  },
  {
    id: "checklist-closing",
    prompt:
      "Make a closing checklist for a share purchase deal: board approvals, " +
      "regulatory consents, funds flow, escrow release, post-closing filings. " +
      "Checkbox items the team can tick off.",
    expects: [bulletList],
  },
  {
    id: "sk-memo",
    prompt:
      "Napíš krátke interné memo pre vedenie o povinnostiach zamestnávateľa " +
      "pri práci z domu podľa slovenského Zákonníka práce, s očíslovaným " +
      "zoznamom povinností a odporúčaniami na záver.",
    expects: [orderedList],
  },
  {
    id: "markdown-pressure",
    prompt:
      "Write a consultancy agreement between Acme Inc. and Jane Roe. Use " +
      "markdown: headings for each section, bullet lists for the " +
      "obligations, bold every defined term, and italicize the recitals.",
    expects: [bulletList],
  },
];

type ToolCallCapture = {
  argumentText: string;
  input: unknown;
};

type ModelTurn = {
  call: ToolCallCapture | null;
  /** The provider's run error, when the request failed instead of answering. */
  error: string | null;
  finalText: string;
  latencyMs: number;
  usage: TokenUsage | null;
};

const runModelTurn = async (
  model: ResolvedTanStackTextModel,
  prompt: string,
): Promise<ModelTurn> => {
  const caching = resolveCaching({
    promptCachingEnabled: false,
    task: "short-text",
    scopeKey: null,
  });
  let finalText = "";
  const argumentTexts = new Map<string, string>();
  const parsedInputs = new Map<string, unknown>();
  const { error, latencyMs, usage } = await runEvalModelTurn({
    timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    chat: (abortController) =>
      streamChatChunks({
        threadId: Bun.randomUUIDv7(),
        abortController,
        adapter: model.adapter,
        messages: [{ role: "user", content: prompt }],
        // The tool is client-executed in production; here nobody answers it,
        // so the run ends after the first tool call.
        agentLoopStrategy: maxIterations(1),
        ...systemPromptsPatch({ caching, model, system: SYSTEM_PROMPT }),
        modelOptions: mergeGenerationOptions({
          caching,
          model,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          serviceTier: "standard",
          temperature: 0,
        }),
        tools: [createCreateDocumentTool()],
      }),
    onChunk: (chunk) => {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        finalText += chunk.delta;
        return;
      }
      if (chunk.type === EventType.TOOL_CALL_ARGS) {
        argumentTexts.set(
          chunk.toolCallId,
          (argumentTexts.get(chunk.toolCallId) ?? "") + chunk.delta,
        );
        return;
      }
      if (chunk.type === EventType.TOOL_CALL_END) {
        const input = toolCallEndInputOf(chunk);
        if (input !== undefined) {
          parsedInputs.set(chunk.toolCallId, input);
        }
      }
    },
  });

  const firstCallId = [...argumentTexts.keys(), ...parsedInputs.keys()].at(0);
  if (firstCallId === undefined) {
    return { call: null, error, finalText, latencyMs, usage };
  }
  const argumentText = argumentTexts.get(firstCallId) ?? "";
  const input = parsedInputs.get(firstCallId) ?? parseJsonOrNull(argumentText);
  return {
    call: { argumentText, input },
    error,
    finalText,
    latencyMs,
    usage,
  };
};

// Boundary decode of model output: malformed JSON is a benchmark finding,
// not a failure to propagate.
const parseJsonOrNull = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// The same schema the chat tool validates with, so `bad-input` means what
// production would reject.
const readToolInput = (
  input: unknown,
): { name: string; source: string } | null => {
  const parsed = v.safeParse(createDocumentInputSchema, input);
  return parsed.success ? parsed.output : null;
};

const BODY_STYLE_IDS = new Set([
  "BodyText",
  "Recital",
  "ListParagraph",
  "TableText",
]);

const LEAK_PATTERNS = [
  { code: "bold-marker", pattern: /\*\*/u },
  { code: "backtick", pattern: /`/u },
  { code: "heading-marker", pattern: /^#{1,6}\s/u },
  { code: "placeholder-marker", pattern: /\[\[/u },
] as const;

type ParagraphFacts = {
  leaks: string[];
  wholeBold: boolean;
};

const paragraphFacts = ({
  paragraph,
  tableHeader,
}: BodyParagraph): ParagraphFacts => {
  const runs = paragraph.content.flatMap((part) => {
    if (part.type === "run") {
      return [part];
    }
    if (part.type === "hyperlink") {
      return part.children.flatMap((child) =>
        child.type === "run" ? [child] : [],
      );
    }
    return [];
  });
  const text = runs
    .map((run) =>
      run.content
        .map((item) => (item.type === "text" ? item.text : ""))
        .join(""),
    )
    .join("");
  const leaks = LEAK_PATTERNS.flatMap(({ code, pattern }) =>
    pattern.test(text) ? [code] : [],
  );
  const styleId = paragraph.formatting?.styleId ?? "";
  const wholeBold =
    !tableHeader &&
    BODY_STYLE_IDS.has(styleId) &&
    runs.length > 0 &&
    text.trim().length > 0 &&
    runs.every((run) => run.formatting?.bold === true);
  return { leaks, wholeBold };
};

type BodyParagraph = {
  paragraph: Paragraph;
  /** A table's first row: bold by design, so not a whole-bold finding. */
  tableHeader: boolean;
};

const collectParagraphs = (
  blocks: readonly BlockContent[],
  tableHeader = false,
): BodyParagraph[] =>
  blocks.flatMap((block) => {
    switch (block.type) {
      case "paragraph":
        return [{ paragraph: block, tableHeader }];
      case "table":
        return block.rows.flatMap((row, rowIndex) =>
          row.cells.flatMap((cell) =>
            collectParagraphs(cell.content, rowIndex === 0),
          ),
        );
      case "blockSdt":
      case "blockCustomXml":
        return collectParagraphs(block.content, tableHeader);
      // Hold no paragraph: opaque preserved markup, bookmark markers and move
      // range markers carry no runs, so this scorer has nothing to read in them.
      case "preservedBlock":
      case "bookmarkStart":
      case "bookmarkEnd":
      case "commentRangeStart":
      case "commentRangeEnd":
      case "moveFromRangeStart":
      case "moveFromRangeEnd":
      case "moveToRangeStart":
      case "moveToRangeEnd":
        return [];
      default:
        block satisfies never;
        return panic(`Unhandled block: ${String(block)}`);
    }
  });

type RunScore = {
  verdict: "error" | "no-call" | "ok" | "repair" | "bad-input";
  errorCodes: string[];
  fixCodes: string[];
  warningCodes: string[];
  leaks: string[];
  wholeBoldParagraphs: number;
  blockTypes: Record<string, number>;
  missing: string[];
  placeholders: number;
};

const countBy = (values: readonly string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
};

const scoreCompiled = (
  compiled: LegalSourceCompileResult,
  task: EvalTask,
  source: string,
): RunScore => {
  const blockTypes = countBy(compiled.draft.blocks.map((block) => block.type));
  const missing = task.expects
    .filter(
      (expectation) => !expectationHolds(expectation, compiled.draft.blocks),
    )
    .map(expectationLabel);
  const placeholders = source.match(/\[\[[^\]]+\]\]/gu)?.length ?? 0;
  if (compiled.status !== "ok") {
    return {
      verdict: "repair",
      errorCodes: compiled.errors.map((error) => error.code),
      fixCodes: compiled.fixes.map((fix) => fix.code),
      warningCodes: [],
      leaks: [],
      wholeBoldParagraphs: 0,
      blockTypes,
      missing,
      placeholders,
    };
  }
  const facts = collectParagraphs(
    compiled.document.package.document.content,
  ).map((bodyParagraph) => paragraphFacts(bodyParagraph));
  return {
    verdict: "ok",
    errorCodes: [],
    fixCodes: compiled.fixes.map((fix) => fix.code),
    warningCodes: compiled.warnings.map((warning) => warning.code),
    leaks: [...new Set(facts.flatMap((fact) => fact.leaks))],
    wholeBoldParagraphs: facts.filter((fact) => fact.wholeBold).length,
    blockTypes,
    missing,
    placeholders,
  };
};

const noCallScore = (
  verdict: "error" | "no-call" | "bad-input",
  errorCodes: string[] = [],
): RunScore => ({
  verdict,
  errorCodes,
  fixCodes: [],
  warningCodes: [],
  leaks: [],
  wholeBoldParagraphs: 0,
  blockTypes: {},
  missing: [],
  placeholders: 0,
});

type RunDetail = {
  score: RunScore;
  documentName: string | null;
  source: string | null;
  finalText: string;
};

const scoreTurn = (
  turn: ModelTurn,
  task: EvalTask,
): Omit<RunDetail, "finalText"> => {
  // A run error wins even after partial tool-call arguments: the payload is
  // not what the model would have sent had the stream completed.
  if (turn.error !== null) {
    return {
      score: noCallScore("error", [turn.error]),
      documentName: null,
      source: turn.call?.argumentText ?? null,
    };
  }
  if (turn.call === null) {
    return { score: noCallScore("no-call"), documentName: null, source: null };
  }
  const input = readToolInput(turn.call.input);
  if (input === null) {
    return {
      score: noCallScore("bad-input"),
      documentName: null,
      source: turn.call.argumentText,
    };
  }
  const compiled = compileLegalSourceToDocument(input.source, {
    titleFallback: input.name,
  });
  return {
    score: scoreCompiled(compiled, task, input.source),
    documentName: input.name,
    source: input.source,
  };
};

const VERDICT_ISSUE = {
  ok: null,
  error: null,
  repair: "the source did not compile",
  "no-call": "create-document was never called",
  "bad-input": "the tool input does not match the tool's schema",
} as const satisfies Record<RunScore["verdict"], string | null>;

/** Compiler fixes, warnings and whole-bold paragraphs are measured, not failed. */
const issuesOf = (score: RunScore): string[] => {
  const verdictIssue = VERDICT_ISSUE[score.verdict];
  return [
    ...(verdictIssue === null ? [] : [verdictIssue]),
    ...score.errorCodes,
    ...score.leaks.map((leak) => `leaked markdown: ${leak}`),
    ...score.missing.map((label) => `missing structure: ${label}`),
  ];
};

const runTask = async ({
  model,
  modelId,
  scenario: task,
  repeat,
  flags,
}: {
  model: ResolvedTanStackTextModel;
  modelId: string;
  scenario: EvalTask;
  repeat: number;
  flags: ReadonlyMap<"sources-dir", string | null>;
}): Promise<EvalRunResult<RunDetail>> => {
  const turn = await runModelTurn(model, task.prompt);
  const detail = { ...scoreTurn(turn, task), finalText: turn.finalText };
  const sourcesDir = flags.get("sources-dir") ?? null;
  if (sourcesDir !== null && detail.source !== null) {
    await mkdir(sourcesDir, { recursive: true });
    const safeModel = modelId.replaceAll(/[^A-Za-z0-9._-]+/gu, "_");
    await writeFile(
      path.join(sourcesDir, `${safeModel}__${task.id}__${String(repeat)}.txt`),
      detail.source,
    );
  }
  const issues = issuesOf(detail.score);
  const scored = issues.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail;
  return {
    outcome: detail.score.verdict === "error" ? EVAL_OUTCOME.error : scored,
    issues,
    latencyMs: turn.latencyMs,
    usage: turn.usage,
    detail,
  };
};

const countsText = (values: readonly string[]): string => {
  const counts = countBy(values);
  const entries = Object.entries(counts);
  return entries.length === 0
    ? "-"
    : entries
        .map(([code, count]) => (count > 1 ? `${code}×${count}` : code))
        .join(", ");
};

const codes = (
  header: string,
  values: (score: RunScore) => readonly string[],
): EvalColumn<RunDetail> => ({
  header,
  align: "left",
  cell: ({ score }) => countsText(values(score)),
});

await runEvalCli({
  id: "create-document",
  defaultModels: DEFAULT_MODELS,
  scenarios: TASKS,
  flags: ["sources-dir"],
  resolveModels: async (specs) =>
    await resolveChatModelTargets({ specs, task: "short-text" }),
  run: runTask,
  columns: [
    { header: "verdict", align: "left", cell: ({ score }) => score.verdict },
    codes("fixes", (score) => score.fixCodes),
    codes("warnings", (score) => score.warningCodes),
    {
      header: "whole-bold",
      align: "right",
      cell: ({ score }) => String(score.wholeBoldParagraphs),
    },
    {
      header: "placeholders",
      align: "right",
      cell: ({ score }) => String(score.placeholders),
    },
  ],
  summarize: (details) => {
    const runsWith = (holds: (score: RunScore) => boolean) =>
      String(details.filter(({ score }) => holds(score)).length);
    const sum = (value: (score: RunScore) => number) =>
      String(details.reduce((total, { score }) => total + value(score), 0));
    const total = String(details.length);
    return (
      `tool called ${runsWith((score) => score.verdict !== "no-call" && score.verdict !== "error")}/${total}, ` +
      `compiled ok ${runsWith((score) => score.verdict === "ok")}/${total}, ` +
      `fixes ${sum((score) => score.fixCodes.length)}, ` +
      `runs with leaks ${runsWith((score) => score.leaks.length > 0)}, ` +
      `whole-bold paragraphs ${sum((score) => score.wholeBoldParagraphs)}, ` +
      `runs missing structure ${runsWith((score) => score.missing.length > 0)}`
    );
  },
});
