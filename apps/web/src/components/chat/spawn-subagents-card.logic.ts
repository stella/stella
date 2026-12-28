import { panic } from "better-result";

import { isDeclinedChatToolCall } from "@stll/api-contract/chat-declined-call";
import {
  type SpawnSubagentsInput,
  startEffortOf,
  SUBAGENT_ACTION,
  SUBAGENT_EFFORT,
  type SubagentEffort,
} from "@stll/api-contract/spawn-subagents";
import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import type { RegisteredChatUIToolCallPart } from "@/components/chat/chat-ui-tools-types";
import type { TranslationKey } from "@/i18n/types";

export type SpawnSubagentsToolCallState = Extract<
  RegisteredChatUIToolCallPart,
  { name: "spawn_subagents" }
>["state"];

export const SPAWN_SUBAGENTS_CALL_STATUS = {
  awaitingApproval: "awaitingApproval",
  running: "running",
  unfollowed: "unfollowed",
  declined: "declined",
  done: "done",
  failed: "failed",
} as const;

export type SpawnSubagentsCallStatus =
  (typeof SPAWN_SUBAGENTS_CALL_STATUS)[keyof typeof SPAWN_SUBAGENTS_CALL_STATUS];

// `approval-requested` waits on the user, so nothing executes yet;
// `approval-responded` hands off into execution. `error` is terminal: a call
// hydrated in that state never produces output. A declined call reads as
// declined whatever its state (see `getSpawnSubagentsCallStatus`).
export const SPAWN_SUBAGENTS_CALL_STATUS_BY_STATE = {
  "awaiting-input": SPAWN_SUBAGENTS_CALL_STATUS.running,
  "input-streaming": SPAWN_SUBAGENTS_CALL_STATUS.running,
  "input-complete": SPAWN_SUBAGENTS_CALL_STATUS.running,
  "approval-requested": SPAWN_SUBAGENTS_CALL_STATUS.awaitingApproval,
  "approval-responded": SPAWN_SUBAGENTS_CALL_STATUS.running,
  complete: SPAWN_SUBAGENTS_CALL_STATUS.done,
  error: SPAWN_SUBAGENTS_CALL_STATUS.failed,
} as const satisfies Record<
  SpawnSubagentsToolCallState,
  SpawnSubagentsCallStatus
>;

/** Whether the page still follows the turn a call belongs to. */
export type SubagentsTurnStatus = "running" | "finished";

/**
 * A call without an outcome: work goes on as long as the page follows the
 * turn. After that nothing on the page says how it stands.
 */
export const OPEN_SUBAGENTS_CALL_STATUS = {
  running: SPAWN_SUBAGENTS_CALL_STATUS.running,
  finished: SPAWN_SUBAGENTS_CALL_STATUS.unfollowed,
} as const satisfies Record<SubagentsTurnStatus, SpawnSubagentsCallStatus>;

type SpawnSubagentsCallStatusInput = {
  /** The user's answer, once an approval was responded to. */
  approval?: { approved?: boolean | undefined } | undefined;
  state: SpawnSubagentsToolCallState;
  turnStatus: SubagentsTurnStatus;
};

/**
 * A declined approval (`isDeclinedChatToolCall`) never runs, so it must read
 * neither as execution in progress nor as a failure, although it is stored
 * settled as an error.
 */
export const getSpawnSubagentsCallStatus = ({
  approval,
  state,
  turnStatus,
}: SpawnSubagentsCallStatusInput): SpawnSubagentsCallStatus => {
  if (isDeclinedChatToolCall({ approval, type: "tool-call" })) {
    return SPAWN_SUBAGENTS_CALL_STATUS.declined;
  }
  const status = SPAWN_SUBAGENTS_CALL_STATUS_BY_STATE[state];
  return status === SPAWN_SUBAGENTS_CALL_STATUS.running
    ? OPEN_SUBAGENTS_CALL_STATUS[turnStatus]
    : status;
};

/** A subagent as the contract parses it. */
type SpawnSubagent = SpawnSubagentsInput["subagents"][number];

export type KeyedSpawnSubagent<T extends SpawnSubagent> = {
  index: number;
  key: string;
  subagent: T;
};

/** What tells two rows of one call apart: what each was asked to do. */
const subagentIdentity = (subagent: SpawnSubagent): string => {
  switch (subagent.action) {
    case undefined:
    case SUBAGENT_ACTION.start:
      return JSON.stringify([
        SUBAGENT_ACTION.start,
        subagent.title,
        subagent.task,
        subagent.context ?? null,
        subagent.expectedOutput ?? null,
        startEffortOf(subagent),
        subagent.documentRefs ?? null,
        subagent.model ?? null,
      ]);
    case SUBAGENT_ACTION.continue:
      return JSON.stringify([
        subagent.action,
        subagent.runId,
        subagent.title,
        subagent.instruction,
      ]);
    default:
      subagent satisfies never;
      return panic(`Unhandled subagent action: ${String(subagent)}`);
  }
};

export const keySpawnSubagents = <T extends SpawnSubagent>(
  subagents: readonly T[],
): KeyedSpawnSubagent<T>[] => {
  const occurrences = new Map<string, number>();

  return subagents.map((subagent, index) => {
    const identity = subagentIdentity(subagent);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);

    return {
      index,
      key: `${identity}:${String(occurrence)}`,
      subagent,
    };
  });
};

/** The instructions a row was given, as one block of text. */
export const subagentPromptText = (subagent: SpawnSubagent): string => {
  switch (subagent.action) {
    case undefined:
    case SUBAGENT_ACTION.start:
      return [subagent.task, subagent.context, subagent.expectedOutput]
        .filter(
          (text): text is string =>
            typeof text === "string" && text.trim() !== "",
        )
        .join("\n\n");
    case SUBAGENT_ACTION.continue:
      return subagent.instruction;
    default:
      subagent satisfies never;
      return panic(`Unhandled subagent action: ${String(subagent)}`);
  }
};

export const SUBAGENT_EFFORT_LABEL_KEY = {
  [SUBAGENT_EFFORT.quick]: "chat.subagentTask.effort.quick",
  [SUBAGENT_EFFORT.standard]: "chat.subagentTask.effort.standard",
  [SUBAGENT_EFFORT.deep]: "chat.subagentTask.effort.deep",
} as const satisfies Record<SubagentEffort, TranslationKey>;

const MASKED_IDENTIFIER = "[…]";
const UUID_IN_PROMPT =
  /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/giu;
// Mask values labeled by the identifier naming conventions, including JSON
// and prose assignments, without removing ordinary legal references.
const LABELED_IDENTIFIER_IN_PROMPT =
  /\b((?:id|ID|[a-zA-Z][\w]*(?:Id|ID)|[a-zA-Z][\w]*_(?:id|ID))["']?\s*[:=]\s*)(?:\[…\]|"[^"\n]*"|'[^'\n]*'|[^\s,;.)}\]]+)/gu;

export const maskSubagentIdentifiers = (text: string) =>
  text
    .replace(UUID_IN_PROMPT, () => MASKED_IDENTIFIER)
    .replace(
      LABELED_IDENTIFIER_IN_PROMPT,
      (_match, prefix: string) => `${prefix}${MASKED_IDENTIFIER}`,
    );

/**
 * A subagent's question as the member reads it: the question itself, without
 * the untrusted-content fence and notice the parent model reads it in, then
 * the notes the result carries after the fence (proposed writes, documents
 * that left its scope). The fenced question holds no delimiter, so the first
 * closing one ends it, whatever the notes after it repeat.
 */
export const subagentQuestionText = (question: string) => {
  const open = question.indexOf(UNTRUSTED_CONTENT_OPEN);
  const start = open + UNTRUSTED_CONTENT_OPEN.length;
  const end =
    open === -1 ? -1 : question.indexOf(UNTRUSTED_CONTENT_CLOSE, start);
  if (end === -1) {
    return maskSubagentIdentifiers(question);
  }
  return maskSubagentIdentifiers(
    [
      question.slice(start, end),
      question.slice(end + UNTRUSTED_CONTENT_CLOSE.length),
    ]
      .map((text) => text.trim())
      .filter((text) => text !== "")
      .join("\n\n"),
  );
};

// Start a numerical range only at the beginning of a number run: failed
// matches must not retry the remaining suffix at every digit.
const TITLE_CITATION_RUN =
  /§{1,2}\s*\p{N}+(?:[./:–—-]\p{N}+)*|(?<!\p{N})\p{N}+(?:[./:–—-]\p{N}+)+/gu;

type SubagentTitleRun = {
  type: "text" | "citation";
  text: string;
  start: number;
};

/** Keep numerical legal references in their source order within RTL titles. */
export const subagentTitleRuns = (title: string) => {
  const runs: SubagentTitleRun[] = [];
  let start = 0;
  for (const match of title.matchAll(TITLE_CITATION_RUN)) {
    // SAFETY: A regex match always contains its full matched text at index zero.
    const citation = match[0];
    if (match.index > start) {
      runs.push({ type: "text", text: title.slice(start, match.index), start });
    }
    runs.push({ type: "citation", text: citation, start: match.index });
    start = match.index + citation.length;
  }
  if (start < title.length) {
    runs.push({ type: "text", text: title.slice(start), start });
  }
  return runs;
};
