import { approvedCallEndingOf } from "./chat-approved-call";
import {
  CHAT_TOOL_DECLINED_ERROR,
  isDeclinedChatToolCall,
} from "./chat-declined-call";
import {
  type ChatActivityPart,
  isFailedToolOutput,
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
      return isFailedToolOutput(part.output) ? "unknown" : "done";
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
  readonly list: (names: readonly string[]) => string;
  readonly more: (values: { action: string; count: number }) => string;
  readonly done: (values: { done: string }) => string;
  readonly unknown: (values: { unknown: string }) => string;
  readonly mixed: (values: { done: string; unknown: string }) => string;
};

const actionName = (call: StartedCall, words: StartedActionsWords): string => {
  const connector = externalMcpConnectorSlugOf(call.name);
  if (connector === null) {
    return words.title(call);
  }
  const tool = call.name.split("__").slice(2).join("__");
  return `${humanizeIdentifier(tool)} (${humanizeIdentifier(connector)})`;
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
      isUserInputChatToolName(name) ||
      isUnaskedReadTool(name)
    ) {
      continue;
    }
    const outcome = startedCallOutcome(part);
    if (outcome !== null) {
      names[outcome].add(actionName({ input, name, output }, words));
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
