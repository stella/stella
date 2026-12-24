import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import * as v from "valibot";

import type { StellaSandboxRunInput } from "@stll/agent-engine";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";

import {
  CHAT_SUBAGENTS,
  type ChatSubagentName,
} from "@/api/handlers/chat/tools/chat-subagents";
import {
  type FoundConnectorTools,
  partitionConnectorTools,
  type StellaMcpToolSource,
} from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ChatTurnPlace } from "@/api/handlers/chat/turn-place";
import {
  type ChatTool,
  type ChatToolMap,
  registeredChatTool,
} from "@/api/lib/chat/chat-tool-types";
import { toTanStackValibotSchema } from "@/api/lib/tanstack-ai-schema";

/**
 * How the runtime lets a model find connector tools: a tool of its own, which
 * it offers beside the turn's. It reads whatever object the model sends.
 */
const CONNECTOR_DISCOVERY_TOOL = {
  name: DISCOVERY_TOOL_NAME,
  description: "Finds connector tools by name.",
  inputSchema: toTanStackValibotSchema(v.looseObject({})),
} as const satisfies ChatTool;

type OfferedSubagents = ReadonlyMap<ChatSubagentName, ChatToolMap>;

type ChatTurnOfferOptions = {
  /** Where the turn's connector tools come from; none without connectors. */
  connectorTools: StellaMcpToolSource | undefined;
  /** Present when the turn is a consult; its models answer without tools. */
  consult?: ChatConsultRequest | undefined;
  place: ChatTurnPlace["type"];
  sandboxRun: StellaSandboxRunInput | undefined;
  /** What the turn registered, a sub-agent's tools included. */
  tools: ChatToolMap;
};

/**
 * What a turn hands its model to call. The run builds its requests from it,
 * and the answer's calls are checked against it before they are stored, so a
 * call the model was offered is one the thread can hold. Only stella's own
 * runtime hands a model tools: an agent on the member's computer or in a
 * sandbox reaches stella's over MCP, so its turn offers none here.
 */
export class ChatTurnOffer {
  /** The connector tools its model may find; none without one to find. */
  readonly connectors: FoundConnectorTools | undefined;
  /** The sub-agents the model may call, with the turn's own tools each child
   *  gets. */
  readonly subagents: OfferedSubagents;
  /** The tools the model is handed from the start. */
  readonly tools: ChatToolMap;

  private constructor({
    connectors,
    subagents,
    tools,
  }: {
    connectors: FoundConnectorTools | undefined;
    subagents: OfferedSubagents;
    tools: ChatToolMap;
  }) {
    this.connectors = connectors;
    this.subagents = subagents;
    this.tools = tools;
  }

  /** An offer of nothing, as a consult's: its models answer without calling
   *  anything. */
  static none(): ChatTurnOffer {
    return new ChatTurnOffer({
      connectors: undefined,
      subagents: new Map(),
      tools: {},
    });
  }

  static async of({
    connectorTools,
    consult,
    place,
    sandboxRun,
    tools,
  }: ChatTurnOfferOptions): Promise<ChatTurnOffer> {
    if (
      consult !== undefined ||
      place !== "cloud" ||
      sandboxRun !== undefined
    ) {
      return ChatTurnOffer.none();
    }
    const { connectors, direct } = await partitionConnectorTools(
      tools,
      connectorTools,
    );
    const subagents = offeredSubagents(tools);
    const childNames = new Set(
      [...subagents.values()].flatMap((childTools) => Object.keys(childTools)),
    );
    return new ChatTurnOffer({
      connectors,
      subagents,
      tools: Object.fromEntries(
        Object.entries(direct).filter(([name]) => !childNames.has(name)),
      ),
    });
  }

  /** Every call the turn's own answer may carry, by name. */
  callable(): ChatToolMap {
    return {
      ...this.tools,
      ...(this.connectors === undefined
        ? {}
        : {
            ...this.connectors.tools,
            [DISCOVERY_TOOL_NAME]: CONNECTOR_DISCOVERY_TOOL,
          }),
      ...Object.fromEntries(
        Object.values(CHAT_SUBAGENTS).flatMap(({ parentTool }) =>
          this.subagents.has(parentTool.name)
            ? [[parentTool.name, parentTool]]
            : [],
        ),
      ),
    };
  }
}

/** The sub-agents whose every child tool the turn registered. */
const offeredSubagents = (tools: ChatToolMap): OfferedSubagents =>
  new Map(
    Object.values(CHAT_SUBAGENTS).flatMap(
      ({ childTools, parentTool }): [ChatSubagentName, ChatToolMap][] => {
        const registered = Object.keys(childTools).map(
          (name) => [name, registeredChatTool(tools, name)] as const,
        );
        return registered.every(([, tool]) => tool !== undefined)
          ? [[parentTool.name, Object.fromEntries(registered)]]
          : [];
      },
    ),
  );
