import { panic } from "better-result";

import { createSafeId } from "@/api/lib/branded-types";
import { connectorAccountOf } from "@/api/lib/chat/placeholder-origins";
import type { ConnectorAccount } from "@/api/lib/chat/placeholder-origins";
import type { WaitingCallInputs } from "@/api/lib/chat/waiting-call-inputs";

/** One member's account with one service, which every tool of `toolNames`
 *  calls. */
export const connectorAccountsOf = (
  toolNames: Iterable<string>,
  connection: Partial<Parameters<typeof connectorAccountOf>[0]> = {},
): ReadonlyMap<string, ConnectorAccount> => {
  const account = connectorAccountOf({
    account: "1",
    url: "https://mcp.example.test/mcp",
    userConnectionId: createSafeId<"mcpUserConnection">(),
    ...connection,
  });
  return new Map(Array.from(toolNames, (name) => [name, account]));
};

/** For a turn whose connector tools ask for no approval. */
export const NO_WAITING_CALLS: WaitingCallInputs = {
  replace: () => panic("No call of this turn waits"),
  take: () => panic("No call of this turn waited"),
  notMade: new Map(),
};
