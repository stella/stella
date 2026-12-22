import { localRunToolView } from "@stll/api-contract/chat-local-run-steps";
import {
  chatToolLabel,
  isKnownChatToolName,
} from "@stll/api-contract/chat-tool-activity";
import { humanizeIdentifier } from "@stll/api-contract/chat-tool-input-rows";

/**
 * What an approval calls the tool it is about: a coding agent's step by its
 * kind, as its row does, any other tool the chat knows by its title, and a
 * connected one by its own name. Never the
 * request's one-line message, which is written in one language.
 */
export const askedToolTitle = ({
  name,
  input,
}: {
  name: string;
  input: unknown;
}) => {
  const step = localRunToolView({ name, input, output: undefined });
  if (step !== null && step.titleKind !== null) {
    return { type: "step", kind: step.titleKind } as const;
  }
  return isKnownChatToolName(name)
    ? ({ type: "tool", label: chatToolLabel(name) } as const)
    : ({ type: "name", text: humanizeIdentifier(name) } as const);
};
