import { panic } from "better-result";

import type { ConnectableMcpConnectorCatalog } from "@stll/api-contract/chat-connector";

import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import { promptSection } from "@/api/handlers/chat/prompt-sections";
import type { PromptSection } from "@/api/handlers/chat/prompt-sections";
import {
  buildConnectableMcpConnectorsSystemHint,
  buildExternalMcpSystemHint,
} from "@/api/handlers/chat/tools/external-mcp-tools";
import type { LoadedExternalMcpConnector } from "@/api/handlers/chat/tools/external-mcp-tools";

type TurnConnectors = {
  /** The connectors the turn may call, after its source chips. */
  connected: readonly LoadedExternalMcpConnector[];
  /** Present only when the turn registers `connect_connector`. */
  connectable: ConnectableMcpConnectorCatalog | undefined;
};

/** The turn's connectors, for a reader that can call or connect them. */
export const connectorPromptSections = (
  promptTarget: ChatPromptTarget,
  { connectable, connected }: TurnConnectors,
): readonly PromptSection[] => {
  switch (promptTarget.type) {
    case "cloud":
    case "local_run":
      return [
        promptSection("connectors", (maxChars) =>
          buildExternalMcpSystemHint(connected, maxChars),
        ),
        promptSection("connectableConnectors", (maxChars) =>
          buildConnectableMcpConnectorsSystemHint(connectable, maxChars),
        ),
      ];
    case "consult_answer":
      return [];
    default:
      promptTarget satisfies never;
      return panic("Unhandled chat prompt target");
  }
};
