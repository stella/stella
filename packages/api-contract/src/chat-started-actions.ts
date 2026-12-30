import { approvedCallEndingOf } from "./chat-approved-call";
import {
  CHAT_TOOL_DECLINED_ERROR,
  isDeclinedChatToolCall,
} from "./chat-declined-call";
import { CHAT_LOCAL_RUN_TOOL_NAMES } from "./chat-local-run-tool";
import { CHAT_LOCAL_RUN_STEER_TOOL } from "./chat-run-target";
import {
  type ChatActivityPart,
  isFailedToolOutput,
  isKnownChatToolName,
  isUserInputChatToolName,
} from "./chat-tool-activity";
import { externalMcpConnectorSlugOf } from "./chat-tool-grants";
import { humanizeIdentifier } from "./chat-tool-input-rows";
import { isUnaskedReadTool } from "./chat-unasked-read";

/**
 * What an answer's turn did before it ended without a word, for the notice
 * beside its retry: read from the stored calls, so a reload says the same.
 */

type StartedCallPart = ChatActivityPart & {
  readonly approval?: unknown;
};

/** Whether a call that started is known to have ended well. */
type StartedCallOutcome = "done" | "unknown";

const isApprovalDecision = (
  approval: unknown,
): approval is { approved?: boolean } =>
  typeof approval === "object" && approval !== null;

const isDeclined = ({ approval, output, type }: StartedCallPart): boolean =>
  isDeclinedChatToolCall({
    type,
    approval: isApprovalDecision(approval) ? approval : undefined,
  }) ||
  // A call still on the wire carries the refusal only as its result.
  (typeof output === "object" &&
    output !== null &&
    "error" in output &&
    output.error === CHAT_TOOL_DECLINED_ERROR);

/**
 * Whether the call hands work to runs of their own: the chat's own tool for
 * it, or the same step of a run on the member's computer.
 */
const isDelegation = ({ input, name }: StartedCallPart): boolean =>
  name === "spawn_subagents" ||
  (name === CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool &&
    typeof input === "object" &&
    input !== null &&
    "detail" in input &&
    typeof input.detail === "object" &&
    input.detail !== null &&
    "kind" in input.detail &&
    input.detail.kind === "subagent");

/** How the call stands, or null for one that did not start. */
const startedCallOutcome = (
  part: StartedCallPart,
): StartedCallOutcome | null => {
  if (isDeclined(part)) {
    return null;
  }
  switch (part.state) {
    case "awaiting-input":
    case "input-streaming":
    case "approval-requested":
      return null;
    case "complete":
      // Only a result proves the call done, and a delegation's result does
      // not say how each step of its runs ended.
      return part.output === undefined ||
        isFailedToolOutput(part.output) ||
        isDelegation(part)
        ? "unknown"
        : "done";
    // A call cut off while it was written ends like one cut off while it ran,
    // so without proof that it never started it may have run.
    case "error":
      return approvedCallEndingOf(part.output) === "not-started"
        ? null
        : "unknown";
    // Answered or whole, and without a result: it may have run. So may a
    // call in a state this build does not know.
    default:
      return "unknown";
  }
};

export type StartedCall = {
  readonly input: unknown;
  readonly name: string;
  readonly output: unknown;
};

/** How many actions a notice names before it counts the rest. */
const NAMED_ACTIONS_MAX = 3;

/** The words of a surface's own catalogue. */
export type StartedActionsWords = {
  /** The title the surface's card gives a tool of stella's own. */
  readonly title: (call: StartedCall) => string;
  /** Work handed to runs of their own, whatever its card is titled. */
  readonly delegated: () => string;
  readonly list: (names: readonly string[]) => string;
  readonly more: (values: { action: string; count: number }) => string;
  readonly done: (values: { done: string }) => string;
  readonly unknown: (values: { unknown: string }) => string;
  readonly mixed: (values: { done: string; unknown: string }) => string;
};

const actionName = (
  call: StartedCall & { readonly type: string },
  words: StartedActionsWords,
): string => {
  if (isDelegation(call)) {
    return words.delegated();
  }
  return connectorActionName(call.name) ?? words.title(call);
};

/** Name the action and its program alike in the approval and the turn's notice. */
export const connectorActionName = (
  name: string,
  unknownAction = "",
): string | null => {
  const slug = externalMcpConnectorSlugOf(name);
  if (slug === null || isKnownChatToolName(name)) {
    return null;
  }
  const connector = humanizeIdentifier(slug);
  const tool = humanizeIdentifier(name.split("__").slice(2).join("__"));
  if (!connector) {
    return tool || null;
  }
  const action = tool || unknownAction;
  return action ? `${action} (${connector})` : connector;
};

const namesText = (
  names: ReadonlySet<string>,
  words: StartedActionsWords,
): string => {
  const [action, ...others] = names;
  return action === undefined || names.size <= NAMED_ACTIONS_MAX
    ? words.list([...names])
    : words.more({ action, count: others.length });
};

/**
 * What an empty answer's notice says of the calls its turn started, or null
 * when there is nothing to say. Reads that need no approval
 * (`isUnaskedReadTool`) and questions to the person are left out.
 */
export const startedActionsText = (
  parts: readonly StartedCallPart[],
  words: StartedActionsWords,
): string | null => {
  const names = {
    done: new Set<string>(),
    unknown: new Set<string>(),
  } satisfies Record<StartedCallOutcome, Set<string>>;
  for (const part of parts) {
    const { input, name, output } = part;
    if (
      part.type !== "tool-call" ||
      typeof name !== "string" ||
      // What the person sent while the turn ran is no action of the turn.
      name === CHAT_LOCAL_RUN_STEER_TOOL ||
      isUserInputChatToolName(name) ||
      isUnaskedReadTool(name)
    ) {
      continue;
    }
    const outcome = startedCallOutcome(part);
    if (outcome !== null) {
      names[outcome].add(
        actionName({ input, name, output, type: part.type }, words),
      );
    }
  }
  const done = namesText(names.done, words);
  const unknown = namesText(names.unknown, words);
  if (names.unknown.size === 0) {
    return names.done.size === 0 ? null : words.done({ done });
  }
  return names.done.size === 0
    ? words.unknown({ unknown })
    : words.mixed({ done, unknown });
};
