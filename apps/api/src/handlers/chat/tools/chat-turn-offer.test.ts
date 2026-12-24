import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import {
  BROWSE_WEB_TOOL_NAME,
  BROWSER_CONTROL_TOOL_NAME,
} from "@stll/api-contract/browser-control";

import { createBrowserControlTool } from "@/api/handlers/chat/tools/browser-control-tool";
import { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import { createStellaMcpToolSource } from "@/api/handlers/chat/tools/external-mcp-tools";

const READ_TOOL = { description: "Reads a document.", name: "read_document" };
const PLAIN_TOOLS = { [READ_TOOL.name]: READ_TOOL };
const BROWSING_TOOLS = { ...PLAIN_TOOLS, ...createBrowserControlTool() };

const offerOf = (options: Partial<Parameters<typeof ChatTurnOffer.of>[0]>) =>
  ChatTurnOffer.of({
    connectorTools: undefined,
    place: "cloud",
    sandboxRun: undefined,
    tools: PLAIN_TOOLS,
    ...options,
  });

const namesOf = (tools: object) => Object.keys(tools).toSorted();

describe("what a turn offers its model", () => {
  test("stella's models browse through the sub-agent, which holds the browser", () => {
    const offer = offerOf({ tools: BROWSING_TOOLS });

    expect(namesOf(offer.tools)).toEqual([READ_TOOL.name]);
    expect(
      [...offer.subagents].map(([name, childTools]) => [
        name,
        namesOf(childTools),
      ]),
    ).toEqual([[BROWSE_WEB_TOOL_NAME, [BROWSER_CONTROL_TOOL_NAME]]]);
    expect(namesOf(offer.callable())).toEqual([
      BROWSE_WEB_TOOL_NAME,
      READ_TOOL.name,
    ]);
  });

  test("a turn that registered no browser has no sub-agent to call", () => {
    const offer = offerOf({});

    expect(offer.subagents.size).toBe(0);
    expect(namesOf(offer.callable())).toEqual([READ_TOOL.name]);
  });

  test.each(["computer", "local_consult"] as const)(
    "a turn answered on a computer keeps the browser itself (%s)",
    (place) => {
      const offer = offerOf({ place, tools: BROWSING_TOOLS });

      expect(offer.subagents.size).toBe(0);
      expect(namesOf(offer.callable())).toEqual(namesOf(BROWSING_TOOLS));
    },
  );

  test("connector tools bring the runtime's discovery tool", () => {
    const offer = offerOf({
      connectorTools: createStellaMcpToolSource({
        closeClients: async () => await Promise.resolve(),
        sourceTools: {},
      }),
    });

    expect(namesOf(offer.callable())).toEqual(
      [DISCOVERY_TOOL_NAME, READ_TOOL.name].toSorted(),
    );
    expect(namesOf(offer.tools)).toEqual([READ_TOOL.name]);
  });
});
