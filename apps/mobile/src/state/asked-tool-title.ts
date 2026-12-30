import { localRunToolView } from "@stll/api-contract/chat-local-run-steps";
import { connectorActionName } from "@stll/api-contract/chat-started-actions";
import {
  chatToolLabel,
  isKnownChatToolName,
} from "@stll/api-contract/chat-tool-activity";

/**
 * What an approval calls the tool it is about: a coding agent's step by its
 * kind, as its row does, any other tool the chat knows by its title, and a
 * connected one by its action and program. The translated fallback keeps
 * an unknown identifier out of the card.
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
  const action = isKnownChatToolName(name) ? null : connectorActionName(name);
  return action === null
    ? ({ type: "tool", label: chatToolLabel(name) } as const)
    : ({ type: "name", text: action } as const);
};
