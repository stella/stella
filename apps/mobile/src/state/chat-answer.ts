// An assistant message as the thread draws it, built the same way from a
// stored message and from an answer still streaming, so the answer does not
// change shape when the stored copy replaces it. The steps the model took
// read as the web shows them (`@stll/api-contract/chat-tool-activity`):
// each run of steps between two texts is one summary of what it got done,
// opening onto each step's translated title, never a tool's internal name.
// A coding agent's subagent is a row of its own holding the steps it took
// (`@stll/api-contract/chat-local-run-steps`, which the web reads too).

import { panic } from "better-result";
import * as v from "valibot";

import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import {
  approvedCallEndingOf,
  toolReturnOf,
} from "@stll/api-contract/chat-approved-call";
import type { ApprovedCallStart } from "@stll/api-contract/chat-approved-call";
import {
  askUserAnswersByQuestion,
  askUserAnswerValues,
  askUserInputSchema,
  askUserOutputSchema,
  askUserReplyOf,
} from "@stll/api-contract/chat-ask-user";
import {
  codeStepResearch,
  type CodeToolResearch,
  isCodeToolName,
} from "@stll/api-contract/chat-code-step";
import {
  answeredLocalRunQuestions,
  type ChatLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import {
  isLocalRunInterruptedOutput,
  type LocalRunStepCall,
  localRunStepFailed,
  localRunStepOutputKind,
  type LocalRunStepStanding,
  localRunSubagentGroups,
  type LocalRunSubagentStatus,
  localRunSubagentStatus,
  localRunSubagentType,
  type LocalRunToolSubtitle,
  type LocalRunToolTitleKind,
  localRunToolView,
} from "@stll/api-contract/chat-local-run-steps";
import {
  chatLocalRunParentCallId,
  isChatLocalRunToolName,
} from "@stll/api-contract/chat-local-run-tool";
import {
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  CHAT_LOCAL_RUN_STEER_TOOL,
  chatLocalRunSteerInputSchema,
} from "@stll/api-contract/chat-run-target";
import {
  chatToolLabel,
  groupProcessParts,
  isFailedToolOutput,
  isProcessPart,
  isVisibleProcessStep,
  narratedIntentIndex,
  summarizeProcessRun,
} from "@stll/api-contract/chat-tool-activity";
import type {
  ChatActivityPart,
  ChatToolLabel,
  ProcessSummaryPiece,
} from "@stll/api-contract/chat-tool-activity";

import { storedToolInput } from "@/state/chat-tool-input";

/**
 * A message part as an answer reads it: a tool call also by id and input,
 * and by its metadata, where a call of a coding agent's subagent names the
 * subagent's own step (`chatLocalRunParentCallId`).
 */
type AnswerPart = ChatActivityPart & {
  readonly arguments?: unknown;
  readonly id?: unknown;
  readonly input?: unknown;
  readonly metadata?: unknown;
};

/**
 * How a step stands. One whose turn ended before it started (an approved
 * call stored as not run) did not fail: it never ran, as the web shows it.
 */
type StepStatus = "running" | "done" | "failed" | "notStarted";

/** How an approved call whose turn ended without its result stands as a
 *  step, by its stored ending (`EndedApprovedCallOutput`). */
const ENDED_CALL_STEP_STATUS = {
  "may-have-started": "failed",
  "not-started": "notStarted",
} as const satisfies Record<ApprovedCallStart, StepStatus>;

/**
 * One step of a run: a tool call by its title, a step a coding agent took
 * on the person's computer by its kind and what it was about (a command, a
 * file's name, a search), or the model's reasoning.
 */
export type AnswerStep =
  | {
      readonly type: "tool";
      readonly label: ChatToolLabel;
      readonly status: StepStatus;
      /**
       * The legal research a code step does, which titles it in place of
       * its tool, as on the web (`codeStepResearch`).
       */
      readonly research?: CodeToolResearch;
    }
  | {
      readonly type: "local";
      readonly label: ChatToolLabel;
      /** The kind the title names, or null to keep the tool's own title. */
      readonly titleKind: LocalRunToolTitleKind | null;
      readonly subtitle: LocalRunToolSubtitle | null;
      readonly status: StepStatus;
      /**
       * The call whose stored content (a command's output, a diff, an image
       * it viewed) the step opens onto; null for a step still running, and
       * for one that produced nothing to open.
       */
      readonly contentCallId: string | null;
    }
  | { readonly type: "reasoning"; readonly text: string };

/** A piece of an answer, in the order it was written. */
export type AnswerBlock =
  | {
      readonly type: "text";
      /** The block's place in the message, stable while it streams. */
      readonly key: string;
      readonly markdown: string;
    }
  | {
      /**
       * The plan the model wrote before its first step, shown as quiet
       * prose above the steps rather than as the answer
       * (`narratedIntentIndex`, as on the web).
       */
      readonly type: "intent";
      readonly key: string;
      readonly text: string;
    }
  | {
      readonly type: "steps";
      /** The run's place in the message, stable while it streams. */
      readonly key: string;
      readonly steps: readonly AnswerStep[];
      /** What the run got done, in its settled summary's phrases. */
      readonly summary: readonly ProcessSummaryPiece[];
    }
  | {
      /**
       * A message the person sent while a coding agent worked, which the
       * agent took into its turn: their own words, where it took them.
       */
      readonly type: "steered";
      readonly key: string;
      readonly text: string;
    }
  | {
      /** Questions the model asked, with what the person answered. */
      readonly type: "asked";
      readonly key: string;
      readonly questions: readonly {
        readonly question: string;
        /** Its place or id: two questions may be worded alike. */
        readonly key: string;
        /** Its own answers; none for one only the reply may cover. */
        readonly answers: readonly string[];
        /** Its answer is never shown back, only that it was given. */
        readonly secret?: true;
      }[];
      /** The person's words to all of them together, if they wrote any. */
      readonly reply: string | null;
    }
  | {
      /** A subagent a coding agent started, holding the steps it took. */
      readonly type: "subagent";
      /** The subagent's place in the message, stable while it streams. */
      readonly key: string;
      /** What it was started for, in the agent's few words. */
      readonly description: string | null;
      readonly agentType: string | null;
      readonly status: LocalRunSubagentStatus;
      /**
       * The call its own conversation (what it was told, wrote and reported)
       * is read by, once it ended with a result; null while it works.
       */
      readonly conversationCallId: string | null;
      /** Every step it took, one that waits on an approval included. */
      readonly stepCount: number;
      /**
       * The steps that show inside. One that waits on an approval is not
       * among them: it stays in the answer's own steps, and the card under
       * the thread asks about it, so it is seen without opening this row.
       */
      readonly steps: readonly AnswerStep[];
    };

const toStep = (part: AnswerPart): AnswerStep => {
  if (part.type === "thinking") {
    return {
      type: "reasoning",
      text: typeof part.content === "string" ? part.content.trim() : "",
    };
  }
  const name = typeof part.name === "string" ? part.name : "";
  const label = chatToolLabel(name);
  const status = stepStatus(part);
  // What the tool returned: none for an approved call that ended without
  // its result, whose output holds only how it ended.
  const returned = toolReturnOf(part.output);
  const local = localRunToolView({
    name,
    input: part.input,
    output: returned,
  });
  const research = codeStepResearch({
    input: part.input,
    name,
    output: returned,
  });
  return local === null
    ? {
        type: "tool",
        label,
        status,
        ...(research === undefined ? {} : { research }),
      }
    : {
        type: "local",
        label,
        status,
        ...local,
        contentCallId: contentCallId(part),
      };
};

/**
 * The call a step's stored content is read by: only a call that ended with
 * a result, as the web offers it, of a kind a coding agent's step stores. A
 * call that ended without its result holds only how it ended.
 */
const contentCallId = (part: AnswerPart): string | null =>
  typeof part.id === "string" &&
  toolReturnOf(part.output) !== undefined &&
  localRunStepOutputKind({
    name: typeof part.name === "string" ? part.name : "",
    input: part.input,
  }) !== null
    ? part.id
    : null;

/** A call runs until it completes; it failed when it errored or said so,
 *  unless it is stored as never run. */
const stepStatus = (part: AnswerPart): StepStatus => {
  if (part.state === "error") {
    const ending = approvedCallEndingOf(part.output);
    return ending === undefined ? "failed" : ENDED_CALL_STEP_STATUS[ending];
  }
  if (part.state !== "complete") {
    return "running";
  }
  return isFailedToolOutput(part.output) ||
    localRunStepFailed(
      typeof part.name === "string" ? part.name : "",
      part.output,
    )
    ? "failed"
    : "done";
};

/**
 * How a step stands for its subagent's one status. A call its turn cut off
 * ended with no result, or with the run's cancellation result: it reads as
 * stopped, not as the step failing.
 */
const stepStanding = (part: AnswerPart): LocalRunStepStanding => {
  if (part.state === "approval-requested") {
    return "awaiting_approval";
  }
  const status = stepStatus(part);
  switch (status) {
    case "running":
    case "done":
      return status;
    // A step its turn ended before it started stopped, as the web draws it.
    case "notStarted":
      return "interrupted";
    case "failed":
      break;
    default:
      status satisfies never;
      return panic("Unhandled step status");
  }
  return part.state === "error" &&
    (part.output === undefined || isLocalRunInterruptedOutput(part.output))
    ? "interrupted"
    : "failed";
};

/** A stretch of a run of steps: steps of the answer's own, or a subagent. */
type Stretch =
  | {
      readonly type: "run";
      readonly start: number;
      readonly items: AnswerPart[];
    }
  | {
      readonly type: "subagent";
      readonly id: string;
      readonly part: AnswerPart;
    }
  | { readonly type: "steered"; readonly key: string; readonly text: string };

/**
 * Whether an answer shows what a call of `name` was given, which a live one
 * then keeps as it streams in. Every other call shows by its name alone.
 */
export const readsToolInput = (name: string): boolean =>
  isChatLocalRunToolName(name) ||
  isCodeToolName(name) ||
  name === CHAT_LOCAL_RUN_STEER_TOOL;

/**
 * The words of a message the person steered a running turn with, stored as
 * the API's own `user_message` call; `null` for any other part, and for one
 * whose input is not readable yet (it streams in before the call ends).
 */
const steeredText = (part: AnswerPart): string | null => {
  if (part.type !== "tool-call" || part.name !== CHAT_LOCAL_RUN_STEER_TOOL) {
    return null;
  }
  const input = v.safeParse(chatLocalRunSteerInputSchema, part.input);
  return input.success ? input.output.text : null;
};

/**
 * The questions of an answered ask-user call with the person's answers;
 * `null` for any other part, and for one still open, which the card under
 * the thread asks.
 */
const askedBlock = (
  part: AnswerPart,
): Extract<AnswerBlock, { type: "asked" }> | null => {
  if (
    part.type !== "tool-call" ||
    part.name !== ASK_USER_TOOL_NAME ||
    typeof part.id !== "string"
  ) {
    return null;
  }
  const input = v.safeParse(
    askUserInputSchema,
    storedToolInput({
      input: part.input,
      arguments:
        typeof part.arguments === "string" ? part.arguments : undefined,
    }),
  );
  const output = v.safeParse(askUserOutputSchema, part.output);
  if (!input.success || !output.success) {
    return null;
  }
  const { questions } = input.output;
  const answers = askUserAnswersByQuestion(questions, output.output);
  return {
    type: "asked",
    key: part.id,
    questions: questions.map(({ question }, index) => {
      const answer = answers.at(index);
      return {
        key: String(index),
        question,
        answers: answer ? askUserAnswerValues(answer) : [],
      };
    }),
    reply: askUserReplyOf(output.output),
  };
};

/**
 * The questions a run on the person's computer asked, answered, as the web
 * shows them; `null` for any other part, and for one still open.
 */
const localRunAskedBlock = (
  part: AnswerPart,
  localRunRequests: readonly ChatLocalRunRequest[],
): Extract<AnswerBlock, { type: "asked" }> | null => {
  if (
    part.type !== "tool-call" ||
    part.name !== CHAT_LOCAL_RUN_QUESTION_TOOL ||
    typeof part.id !== "string" ||
    // A subagent's question stays among the steps it took.
    chatLocalRunParentCallId(part.metadata) !== null
  ) {
    return null;
  }
  const answered = answeredLocalRunQuestions(localRunRequests, {
    result: part.output,
    toolCallId: part.id,
  });
  return answered === null
    ? null
    : {
        type: "asked",
        key: part.id,
        questions: answered.map(({ answers, question }) => ({
          key: question.id,
          question: question.prompt,
          answers,
          ...(question.secret ? { secret: true } : {}),
        })),
        reply: null,
      };
};

/**
 * The answered questions among `parts`. They are the person's own words, so
 * they stand beside the steps instead of folded among them.
 */
const askedBlocksOf = (
  parts: readonly AnswerPart[],
  localRunRequests: readonly ChatLocalRunRequest[],
) =>
  new Map(
    parts.flatMap((part) => {
      const asked =
        askedBlock(part) ?? localRunAskedBlock(part, localRunRequests);
      return asked === null ? [] : [[part, asked] as const];
    }),
  );

/** A tool call the grouping can name: one with an id. */
type IdentifiedCall = { readonly id: string; readonly part: AnswerPart };

const identifiedCalls = (parts: readonly AnswerPart[]): IdentifiedCall[] =>
  parts.flatMap((part) =>
    part.type === "tool-call" && typeof part.id === "string" && isStep(part)
      ? [{ id: part.id, part }]
      : [],
  );

// The phone has no sources tray, so a finished search stays a step.
const isStep = (part: AnswerPart): boolean =>
  isVisibleProcessStep(part, { searchesShownApart: false });

/**
 * A message's parts as blocks: its texts, and between them each run of
 * steps. A run with nothing to show (only a finished web search, a result,
 * a skill that failed to load) draws nothing, as on the web; so do parts
 * that are neither text nor steps (files, and the cards a person has yet to
 * answer). Questions they answered stay, with their answers.
 * A subagent's step is a block of its own, where the step stood, with the
 * steps it took inside, wherever in the answer they were taken. `localRunRequests`
 * are what a run on the person's computer asked in it.
 */
export const answerBlocks = (
  parts: readonly AnswerPart[],
  localRunRequests: readonly ChatLocalRunRequest[] = [],
): AnswerBlock[] => {
  const blocks: AnswerBlock[] = [];
  // A text with nothing in it (a stream opens one before its first word)
  // must not split a run of steps.
  const drawn = parts.filter(
    (part) =>
      part.type !== "text" ||
      (typeof part.content === "string" && part.content.trim() !== ""),
  );
  // The plan the model wrote joins the run it introduces, so the run reads
  // it above its steps, as on the web.
  const intentIndex = narratedIntentIndex(drawn);
  const intent = intentIndex === null ? undefined : drawn[intentIndex];
  const calls = identifiedCalls(drawn.filter(isProcessPart));
  const partOf = new Map(calls.map(({ id, part }) => [id, part]));
  const groups = localRunSubagentGroups(
    calls.map(({ id, part }): LocalRunStepCall => ({
      id,
      name: typeof part.name === "string" ? part.name : "",
      input: part.input,
      parentCallId: chatLocalRunParentCallId(part.metadata),
      // The card under the thread asks about a call that waits on the
      // person; every other call is a row.
      shownAs: part.state === "approval-requested" ? "card" : "row",
    })),
  );
  const subagentBlock = (id: string, own: AnswerPart): AnswerBlock => {
    const taken = (groups.stepsOf.get(id) ?? []).flatMap((step) => {
      const part = partOf.get(step);
      return part === undefined ? [] : [{ id: step, part }];
    });
    const call = {
      name: typeof own.name === "string" ? own.name : "",
      input: own.input,
    };
    const description = localRunToolView({
      ...call,
      output: undefined,
    })?.subtitle;
    const ownStanding = stepStanding(own);
    return {
      type: "subagent",
      key: `subagent:${id}`,
      description: description?.type === "text" ? description.text : null,
      agentType: localRunSubagentType(call),
      status: localRunSubagentStatus({
        own: ownStanding,
        steps: taken.map(({ part }) => stepStanding(part)),
      }),
      conversationCallId: contentCallId(own),
      stepCount: taken.length,
      steps: taken
        .filter((step) => groups.rowIn.has(step.id))
        .map(({ part }) => toStep(part)),
    };
  };
  const askedBlocks = askedBlocksOf(drawn, localRunRequests);
  for (const group of groupProcessParts(
    drawn,
    (part) =>
      part === intent || (isProcessPart(part) && !askedBlocks.has(part)),
  )) {
    if (group.kind === "standard") {
      const { item } = group;
      const asked = askedBlocks.get(item);
      if (asked !== undefined) {
        blocks.push(asked);
        continue;
      }
      const text =
        item.type === "text" && typeof item.content === "string"
          ? item.content.trim()
          : "";
      if (text === "") {
        continue;
      }
      const previous = blocks.at(-1);
      if (previous?.type === "text") {
        blocks[blocks.length - 1] = {
          ...previous,
          markdown: `${previous.markdown}\n\n${text}`,
        };
      } else {
        blocks.push({ type: "text", key: String(group.index), markdown: text });
      }
      continue;
    }
    // The run's parts between its subagents, each stretch a run of its own.
    const stretches: Stretch[] = [];
    if (intent !== undefined && group.items.includes(intent)) {
      blocks.push({
        type: "intent",
        key: String(intentIndex),
        text: typeof intent.content === "string" ? intent.content.trim() : "",
      });
    }
    for (const [offset, part] of group.items.entries()) {
      if (part === intent) {
        continue;
      }
      // A steered message splits the run: the steps before it, its words,
      // then the steps after.
      const steered = steeredText(part);
      if (steered !== null) {
        stretches.push({
          type: "steered",
          key: `steered:${String(group.startIndex + offset)}`,
          text: steered,
        });
        continue;
      }
      const id = typeof part.id === "string" && isStep(part) ? part.id : null;
      if (id !== null && groups.rowIn.has(id)) {
        continue;
      }
      if (id !== null && groups.stepsOf.has(id)) {
        stretches.push({ type: "subagent", id, part });
        continue;
      }
      const last = stretches.at(-1);
      if (last?.type === "run") {
        last.items.push(part);
      } else {
        stretches.push({ type: "run", start: offset, items: [part] });
      }
    }
    for (const stretch of stretches) {
      if (stretch.type === "subagent") {
        blocks.push(subagentBlock(stretch.id, stretch.part));
        continue;
      }
      if (stretch.type === "steered") {
        blocks.push(stretch);
        continue;
      }
      const steps = stretch.items.filter(isStep).map(toStep);
      if (steps.length > 0) {
        blocks.push({
          type: "steps",
          key: String(group.startIndex + stretch.start),
          steps,
          summary: summarizeProcessRun(stretch.items, {
            stepCount: steps.length,
          }),
        });
      }
    }
  }
  return blocks;
};

/** A message's text parts joined, as copying it gives them. */
export const messageText = (parts: readonly AnswerPart[]): string =>
  parts
    .flatMap((part) =>
      part.type === "text" && typeof part.content === "string"
        ? [part.content.trim()]
        : [],
    )
    .filter((content) => content !== "")
    .join("\n\n");
