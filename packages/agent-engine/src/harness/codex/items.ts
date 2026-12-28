import { panic } from "better-result";

import {
  type ChatLocalRunFileChange,
  chatLocalRunToolResultContent,
} from "@stll/api-contract/chat-local-run-tool";

import type { GivenChange } from "../approval-fields";
import type { HarnessToolCall, HarnessToolResult } from "../events";
import {
  type HarnessFileDiff,
  type HarnessStepOutput,
  wholeFileDiff,
} from "../step-output";
import { HARNESS_TOOL_NAMES, mcpToolCall, nativeToolCall } from "../tool-parts";
import {
  type CodexAgentOutcome,
  type CodexItem,
  type CodexItemType,
  type CodexPlanUpdate,
  isMcpTextBlock,
} from "./protocol";

/**
 * Codex thread items as harness events. Text is the agent's markdown, passed
 * through unchanged. A stella MCP call takes the name a cloud chat turn gives
 * the same tool, and its result is the tool's JSON text, so the web chat's
 * cards, citations and source chips read it as they read a cloud turn.
 * Harness-native actions become generic activity built from the fields named
 * here; the native item itself is never forwarded.
 */

type CodexItemHandling =
  "member" | "text" | "reasoning" | "tool" | "subagent" | "ignore";

/** What stella shows for each pinned item kind. */
export const codexItemHandling = (kind: CodexItemType): CodexItemHandling => {
  switch (kind) {
    case "agentMessage":
      return "text";
    case "reasoning":
      return "reasoning";
    case "commandExecution":
    case "fileChange":
    case "mcpToolCall":
    case "webSearch":
    case "imageView":
      return "tool";
    case "collabAgentToolCall":
    case "subAgentActivity":
      // A subagent the agent started, and how it ended (`subagentCall`).
      return "subagent";
    case "userMessage":
      // Where the turn read a member's message; its words are already in the
      // chat.
      return "member";
    // Each kind below is dropped on purpose.
    case "hookPrompt":
      // Text a harness hook injected into the model's context, not output.
      return "ignore";
    case "functionCallOutput":
      // The harness's record of a tool output it already reported as an item.
      return "ignore";
    case "plan":
      // A plan proposal's text; the steps of the working plan arrive as
      // `turn/plan/updated` and are shown by title (`planUpdateStep`).
      return "ignore";
    case "dynamicToolCall":
      // stella registers no dynamic tools and declines `item/tool/call`.
      return "ignore";
    case "sleep":
      // Harness scheduling, not activity.
      return "ignore";
    case "imageGeneration":
      // stella does not enable the harness's image tool for a turn.
      return "ignore";
    case "enteredReviewMode":
    case "exitedReviewMode":
      // Review mode is never started by stella.
      return "ignore";
    case "contextCompaction":
      // History compaction is harness bookkeeping.
      return "ignore";
    default:
      kind satisfies never;
      return panic("Unhandled Codex item type");
  }
};

/**
 * The kinds that only add to what chat shows of a turn: a subagent, how it
 * ended, an image the agent viewed. Nothing the turn does depends on reading
 * them, so one the adapter cannot read is shown as an unsupported item and
 * never ends the turn as a protocol violation.
 */
const PRESENTATION_ONLY_ITEMS: ReadonlySet<CodexItemType> = new Set([
  "collabAgentToolCall",
  "subAgentActivity",
  "imageView",
]);

export const isPresentationOnlyItem = (kind: CodexItemType): boolean =>
  PRESENTATION_ONLY_ITEMS.has(kind);

export type CodexToolItem = Extract<
  CodexItem,
  {
    type:
      | "commandExecution"
      | "fileChange"
      | "mcpToolCall"
      | "webSearch"
      | "imageView";
  }
>;

export const isToolItem = (item: CodexItem): item is CodexToolItem =>
  codexItemHandling(item.type) === "tool";

/** Native status words in the cloud translator's spelling. */
const EXEC_STATUS = {
  inProgress: "in_progress",
  completed: "completed",
  failed: "failed",
  declined: "declined",
} as const;

type CodexFileChangeItem = Extract<CodexItem, { type: "fileChange" }>;

/** Codex reports a move as an update that names where the file went. */
const movedToOf = ({
  kind,
}: CodexFileChangeItem["changes"][number]): string | null =>
  kind.type === "update" ? (kind.move_path ?? null) : null;

const fileChange = (
  change: CodexFileChangeItem["changes"][number],
): ChatLocalRunFileChange => {
  const { path, kind } = change;
  const movedTo = movedToOf(change);
  return movedTo === null
    ? { path, kind: kind.type }
    : { path, kind: "move", movedTo };
};

const fileChanges = (item: CodexFileChangeItem): ChatLocalRunFileChange[] =>
  item.changes.map(fileChange);

/**
 * An update's diff without the note Codex ends a moved file's with: it names
 * the new path as Codex holds it, and the diff's header already says it
 * relative to the run's folder. A diff's own lines all start with a mark, so
 * the note is never one of them.
 */
const withoutMoveNote = (diff: string, movedTo: string): string => {
  const note = `\n\nMoved to: ${movedTo}`;
  return diff.endsWith(note) ? diff.slice(0, -note.length) : diff;
};

/** The diff of one changed file; `null` when Codex gave none. */
const changeDiff = (
  change: CodexFileChangeItem["changes"][number],
): string | null => {
  const { kind, diff } = change;
  if (diff === null || diff === undefined) {
    return null;
  }
  const movedTo = movedToOf(change);
  if (movedTo !== null) {
    return withoutMoveNote(diff, movedTo);
  }
  return kind.type === "update" ? diff : wholeFileDiff(diff, kind.type);
};

/** What a change asks to do to each file. */
export const givenChanges = (item: CodexFileChangeItem): GivenChange[] =>
  item.changes.map((change) => ({
    ...fileChange(change),
    content: changeDiff(change) ?? "",
    drawn: [],
  }));

/**
 * What a step produced, kept on the computer: a command's output once it ran,
 * and each changed file's diff. Codex reports an added or deleted file's text,
 * which reads as its added or removed lines.
 */
const localOutputOf = (
  item: Extract<CodexItem, { type: "commandExecution" | "fileChange" }>,
): { localOutput: HarnessStepOutput } | Record<string, never> => {
  if (item.type === "commandExecution") {
    return typeof item.aggregatedOutput === "string"
      ? { localOutput: { type: "command", output: item.aggregatedOutput } }
      : {};
  }
  const files = item.changes.flatMap((change): HarnessFileDiff[] => {
    const diff = changeDiff(change);
    const movedTo = movedToOf(change);
    return diff === null
      ? []
      : [{ path: change.path, ...(movedTo === null ? {} : { movedTo }), diff }];
  });
  return files.length === 0 ? {} : { localOutput: { type: "diff", files } };
};

/** `stellaServer` is the server name the stella MCP binding is under. */
export const toolCallForItem = (
  item: CodexToolItem,
  stellaServer: string,
): HarnessToolCall => {
  switch (item.type) {
    case "commandExecution":
      return nativeToolCall(item.id, {
        name: HARNESS_TOOL_NAMES.commandExecution,
        input: { command: item.command },
      });
    case "fileChange":
      return nativeToolCall(item.id, {
        name: HARNESS_TOOL_NAMES.fileChange,
        input: { changes: fileChanges(item) },
      });
    case "mcpToolCall":
      return mcpToolCall({
        id: item.id,
        input: item.arguments ?? {},
        server: item.server,
        stellaServer,
        tool: item.tool,
      });
    case "webSearch":
      return nativeToolCall(item.id, {
        name: HARNESS_TOOL_NAMES.webSearch,
        input: { query: item.query },
      });
    case "imageView":
      // The file's name; the image itself is the step's content.
      return nativeToolCall(item.id, {
        name: HARNESS_TOOL_NAMES.nativeTool,
        input: {
          tool: IMAGE_VIEW_TOOL,
          detail: { kind: "image", path: item.path },
        },
      });
    default:
      item satisfies never;
      return panic("Unhandled Codex tool item");
  }
};

/** Codex's own name for the tool that views a local image. */
const IMAGE_VIEW_TOOL = "view_image";

/**
 * The step of a subagent a spawn call started. Codex reports the prompt and
 * the model it asked for, and neither a description nor a kind of agent, so
 * the step names nothing beyond being a subagent; the prompt is part of
 * the step's content.
 */
export const subagentCall = (
  item: Extract<CodexItem, { type: "collabAgentToolCall" }>,
): HarnessToolCall =>
  nativeToolCall(item.id, {
    name: HARNESS_TOOL_NAMES.nativeTool,
    input: { tool: item.tool, detail: { kind: "subagent", description: "" } },
  });

/** How a subagent's step ended; what the subagent reported is the step's content. */
export const subagentResult = (
  outcome: CodexAgentOutcome,
): HarnessToolResult => ({
  content: chatLocalRunToolResultContent({
    name: HARNESS_TOOL_NAMES.nativeTool,
    result: { status: outcome === "failed" ? "failed" : "completed" },
  }),
  status: outcome,
});

/**
 * Codex's own name for the tool that updates its plan, as a Claude
 * `TodoWrite` is named after the tool.
 */
const PLAN_TOOL = "update_plan";

/**
 * A plan update as a completed step: its steps' titles, never their
 * statuses or the explanation around them. Each update is its own step, so
 * `sequence` (the update's number in the turn) keeps the ids apart.
 */
export const planUpdateStep = (
  update: CodexPlanUpdate,
  sequence: number,
): { toolCall: HarnessToolCall; result: HarnessToolResult } => ({
  toolCall: nativeToolCall(`${update.turnId}:plan:${String(sequence)}`, {
    name: HARNESS_TOOL_NAMES.nativeTool,
    input: {
      tool: PLAN_TOOL,
      detail: { kind: "plan", items: update.plan.map(({ step }) => step) },
    },
  }),
  result: {
    content: chatLocalRunToolResultContent({
      name: HARNESS_TOOL_NAMES.nativeTool,
      result: { status: "completed" },
    }),
    status: "succeeded",
  },
});

const status = (failed: boolean): HarnessToolResult["status"] =>
  failed ? "failed" : "succeeded";

/**
 * A stella tool's text block is the JSON of its validated output (or of its
 * error envelope), exactly the content a cloud chat turn stores for the call.
 */
const mcpResult = (
  item: Extract<CodexItem, { type: "mcpToolCall" }>,
): HarnessToolResult => {
  if (item.error !== null && item.error !== undefined) {
    return { content: item.error.message, status: "failed" };
  }
  const failed = status(item.status === "failed");
  const text = (item.result?.content ?? [])
    .filter(isMcpTextBlock)
    .map((block) => block.text ?? "")
    .join("");
  if (text !== "") {
    return { content: text, status: failed };
  }
  const structured = item.result?.structuredContent;
  if (structured !== undefined && structured !== null) {
    return { content: JSON.stringify(structured), status: failed };
  }
  return {
    content: JSON.stringify({ status: EXEC_STATUS[item.status] }),
    status: failed,
  };
};

export const toolResultForItem = (item: CodexToolItem): HarnessToolResult => {
  switch (item.type) {
    case "commandExecution":
      // The exit code and status only; the command's output is the step's
      // content.
      return {
        content: chatLocalRunToolResultContent({
          name: HARNESS_TOOL_NAMES.commandExecution,
          result: {
            status: EXEC_STATUS[item.status],
            ...(typeof item.exitCode === "number"
              ? { exit_code: item.exitCode }
              : {}),
          },
        }),
        status: status(item.status === "failed" || item.status === "declined"),
        ...localOutputOf(item),
      };
    case "fileChange":
      return {
        content: chatLocalRunToolResultContent({
          name: HARNESS_TOOL_NAMES.fileChange,
          result: {
            changes: fileChanges(item),
            status: EXEC_STATUS[item.status],
          },
        }),
        status: status(item.status === "failed" || item.status === "declined"),
        ...localOutputOf(item),
      };
    case "mcpToolCall":
      return mcpResult(item);
    case "webSearch":
      return {
        content: chatLocalRunToolResultContent({
          name: HARNESS_TOOL_NAMES.webSearch,
          result: { status: "completed" },
        }),
        status: "succeeded",
      };
    case "imageView":
      return {
        content: chatLocalRunToolResultContent({
          name: HARNESS_TOOL_NAMES.nativeTool,
          result: { status: "completed" },
        }),
        status: "succeeded",
        // The file it viewed, for the member to open on this computer.
        localOutput: { type: "image", path: item.path },
      };
    default:
      item satisfies never;
      return panic("Unhandled Codex tool item");
  }
};

/** Codex streams a reasoning summary; raw reasoning is the fallback. */
export const reasoningText = (
  item: Extract<CodexItem, { type: "reasoning" }>,
) =>
  (item.summary.length > 0 ? item.summary : item.content).join("\n\n").trim();
