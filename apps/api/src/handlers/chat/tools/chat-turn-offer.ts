import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import * as v from "valibot";

import type { StellaSandboxRunInput } from "@stll/agent-engine";

import {
  CHAT_SUBAGENTS,
  type ChatSubagentName,
} from "@/api/handlers/chat/tools/chat-subagents";
import type { StellaMcpToolSource } from "@/api/handlers/chat/tools/external-mcp-tools";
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
  place: ChatTurnPlace["type"];
  sandboxRun: StellaSandboxRunInput | undefined;
  /** What the turn registered, a sub-agent's tools included. */
  tools: ChatToolMap;
};

/**
 * What a turn hands its model to call. The run builds its requests from it,
 * and the answer's calls are checked against it before they are stored, so a
 * call the model was offered is one the thread can hold.
 */
export class ChatTurnOffer {
  readonly connectorTools: StellaMcpToolSource | undefined;
  /**
   * The sub-agents the model may call, with the turn's own tools each child
   * gets. stella's models call them; a run on the member's computer or in a
   * sandbox has none, and keeps those tools itself.
   */
  readonly subagents: OfferedSubagents;
  /** What the model calls itself, the connectors' tools included. */
  readonly tools: ChatToolMap;

  private constructor({
    connectorTools,
    subagents,
    tools,
  }: Pick<ChatTurnOfferOptions, "connectorTools" | "tools"> & {
    subagents: OfferedSubagents;
  }) {
    this.connectorTools = connectorTools;
    this.subagents = subagents;
    this.tools = tools;
  }

  static of({
    connectorTools,
    place,
    sandboxRun,
    tools,
  }: ChatTurnOfferOptions): ChatTurnOffer {
    const subagents =
      place === "cloud" && sandboxRun === undefined
        ? offeredSubagents(tools)
        : new Map<ChatSubagentName, ChatToolMap>();
    const childNames = new Set(
      [...subagents.values()].flatMap((childTools) => Object.keys(childTools)),
    );
    return new ChatTurnOffer({
      connectorTools,
      subagents,
      tools: Object.fromEntries(
        Object.entries(tools).filter(([name]) => !childNames.has(name)),
      ),
    });
  }

  /** Every call the turn's own answer may carry, by name. */
  callable(): ChatToolMap {
    return {
      ...this.tools,
      ...(this.connectorTools === undefined
        ? {}
        : { [DISCOVERY_TOOL_NAME]: CONNECTOR_DISCOVERY_TOOL }),
      ...Object.fromEntries(
        Object.values(CHAT_SUBAGENTS).flatMap(({ call }) =>
          this.subagents.has(call.name) ? [[call.name, call]] : [],
        ),
      ),
    };
  }
}

/** The sub-agents whose every child tool the turn registered. */
const offeredSubagents = (tools: ChatToolMap): OfferedSubagents =>
  new Map(
    Object.values(CHAT_SUBAGENTS).flatMap(
      ({ call, childTools }): [ChatSubagentName, ChatToolMap][] => {
        const registered = Object.keys(childTools).map(
          (name) => [name, registeredChatTool(tools, name)] as const,
        );
        return registered.every(([, tool]) => tool !== undefined)
          ? [[call.name, Object.fromEntries(registered)]]
          : [];
      },
    ),
  );
