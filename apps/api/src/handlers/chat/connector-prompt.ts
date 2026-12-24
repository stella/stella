import { panic, Result } from "better-result";

import type { ConnectableMcpConnectorCatalog } from "@stll/api-contract/chat-connector";

import type { SafeDbError } from "@/api/db/safe-db-types";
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

/** Whether `promptTarget`'s prompt has a place for connector sections. */
const promptShowsConnectors = (promptTarget: ChatPromptTarget): boolean => {
  switch (promptTarget.type) {
    case "cloud":
    case "local_run":
      return true;
    case "consult_answer":
      return false;
    default:
      promptTarget satisfies never;
      return panic("Unhandled chat prompt target");
  }
};

type LoadPromptConnectorCatalogOptions = {
  /** Whether the turn's tool set includes `connect_connector`. */
  hasConnectTool: boolean;
  load: () => Promise<Result<ConnectableMcpConnectorCatalog, SafeDbError>>;
};

/**
 * Load the connectable connector catalog only when both the prompt target has
 * a place for it and the turn can connect a connector.
 */
export const loadPromptConnectorCatalog = (
  promptTarget: ChatPromptTarget,
  { hasConnectTool, load }: LoadPromptConnectorCatalogOptions,
): Promise<Result<ConnectableMcpConnectorCatalog | undefined, SafeDbError>> =>
  promptShowsConnectors(promptTarget) && hasConnectTool
    ? load()
    : Promise.resolve(Result.ok(undefined));

/** The turn's connectors, for a reader that can call or connect them. */
export const connectorPromptSections = (
  promptTarget: ChatPromptTarget,
  { connectable, connected }: TurnConnectors,
): readonly PromptSection[] =>
  promptShowsConnectors(promptTarget)
    ? [
        promptSection("connectors", (maxChars) =>
          buildExternalMcpSystemHint(connected, maxChars),
        ),
        promptSection("connectableConnectors", (maxChars) =>
          buildConnectableMcpConnectorsSystemHint(connectable, maxChars),
        ),
      ]
    : [];
