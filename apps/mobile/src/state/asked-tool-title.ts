import { localRunToolView } from "@stll/api-contract/chat-local-run-steps";
import { connectorActionName } from "@stll/api-contract/chat-started-actions";
import {
  chatToolLabel,
  isKnownChatToolName,
} from "@stll/api-contract/chat-tool-activity";
import { humanizeIdentifier } from "@stll/api-contract/chat-tool-input-rows";

/**
 * What an approval calls the tool it is about: a coding agent's step by its
 * kind, as its row does, any other tool the chat knows by its title, and a
 * connected one by its action and program. An older phone can still name a
 * newer tool from its identifier.
 */
export const askedToolTitle = (
  {
    name,
    input,
  }: {
    name: string;
    input: unknown;
  },
  unknownAction: string,
) => {
  const step = localRunToolView({ name, input, output: undefined });
  if (step !== null && step.titleKind !== null) {
    return { type: "step", kind: step.titleKind } as const;
  }
  if (!isKnownChatToolName(name) && !/^mcp__[_\s-]*$/u.test(name)) {
    const text =
      connectorActionName(name, unknownAction) ?? humanizeIdentifier(name);
    if (text) {
      return { type: "name", text } as const;
    }
  }
  return { type: "tool", label: chatToolLabel(name) } as const;
};
