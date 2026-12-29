import { computerAgents } from "@stll/api-contract/law-suggestion-computer";
import type { ComputerAgents } from "@stll/api-contract/law-suggestion-computer";

import { useMemberComputer } from "@/lib/organization/feature-access/capability-actions";

import type { LawSuggestionComputerState } from "./law-suggestion-computer-query";

/**
 * Whether agents may run on the member's own computers. `state` is their
 * answer as it was read, which carries both switches.
 */
export const useComputerAgents = (
  state: LawSuggestionComputerState | null,
): ComputerAgents =>
  computerAgents({
    stored: state?.agentsOnComputer,
    computer: useMemberComputer(),
  });
