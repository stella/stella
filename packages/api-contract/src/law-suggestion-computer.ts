import { panic } from "better-result";

import { CHAT_TURN_ON_COMPUTER } from "./organization-ai-availability";
import type { ComputerAIAvailability } from "./organization-ai-availability";

/**
 * Whether a member's computer takes AI actions, as the server says it with
 * their answer: `off` is their own setting, `organization_off` one that only
 * the organization can change.
 */
export const LAW_SUGGESTION_COMPUTER_AGENTS = [
  "on",
  "off",
  "organization_off",
] as const;

export type LawSuggestionComputerAgents =
  (typeof LAW_SUGGESTION_COMPUTER_AGENTS)[number];

/** Whether agents may run on the member's own computers, as far as is known. */
export type ComputerAgents = LawSuggestionComputerAgents | "unknown";

type ComputerAgentsInput = {
  /** What came with the member's answer; undefined until it is read. */
  stored: LawSuggestionComputerAgents | undefined;
  /** What was last read of their computers; undefined until it is read. */
  computer: ComputerAIAvailability["status"] | undefined;
};

/**
 * Both switches come with the member's answer, which is read again after
 * every change of them. What was read of their computers may be older, so it
 * only answers for whether the member may use AI there at all.
 */
export const computerAgents = ({
  stored,
  computer,
}: ComputerAgentsInput): ComputerAgents => {
  if (stored === undefined) {
    return "unknown";
  }
  if (stored !== "on") {
    return stored;
  }
  if (computer === undefined) {
    return "unknown";
  }
  return computer === "feature_off" ||
    computer === "organization_off" ||
    CHAT_TURN_ON_COMPUTER[computer] === "taken"
    ? "on"
    : "unknown";
};

type LawSuggestionSwitchNoteInput = {
  agents: ComputerAgents;
  /** Undefined from an API that does not say it yet: nothing is claimed. */
  organization: "on" | "off" | undefined;
  answer: "never_asked" | "agreed" | "declined";
  pausedUntil: string | null;
};

/**
 * What the member's switch for law change suggestions says beside itself, the
 * strongest reason first. While one but `stopped` stands, the switch can be
 * turned off and not on. It lives in the contract so that every client asks
 * the same rule.
 */
export const lawSuggestionSwitchNote = ({
  agents,
  organization,
  answer,
  pausedUntil,
}: LawSuggestionSwitchNoteInput):
  "organization_off" | "agents_off" | "stopped" | null => {
  if (organization === "off" || agents === "organization_off") {
    return "organization_off";
  }
  if (agents === "off") {
    return "agents_off";
  }
  return answer === "agreed" && pausedUntil !== null ? "stopped" : null;
};

export type LawSuggestionChange = "agree" | "decline" | "stop";

type StoredLawSuggestionAnswer = Pick<
  LawSuggestionSwitchNoteInput,
  "answer" | "pausedUntil"
> & { running: "running" | "idle" };

/**
 * Whether what was read after a change without an answer is what the change
 * asked for, so that it is not called a failure although it was stored.
 */
export const isLawSuggestionChangeStored = (
  change: LawSuggestionChange,
  { answer, pausedUntil, running }: StoredLawSuggestionAnswer,
): boolean => {
  switch (change) {
    case "agree":
      return answer === "agreed";
    case "decline":
      return answer === "declined";
    case "stop":
      return running === "idle" && pausedUntil !== null;
    default:
      change satisfies never;
      return panic("Unknown law suggestion change");
  }
};
