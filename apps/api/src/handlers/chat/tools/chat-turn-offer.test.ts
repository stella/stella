import { type AnyServerTool, DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import type { StellaSandboxRunInput } from "@stll/agent-engine";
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

const offerOf = async (
  options: Partial<Parameters<typeof ChatTurnOffer.of>[0]>,
) =>
  await ChatTurnOffer.of({
    connectorTools: undefined,
    place: "cloud",
    sandboxRun: undefined,
    tools: PLAIN_TOOLS,
    ...options,
  });

const SANDBOX_RUN = {
  cloudImage: "stella/agent-sandbox:latest",
  cloudNetworkMode: "stella-egress-restricted",
  engine: "cloud",
  harness: "codex",
  harnessApiKey: "sk-test",
  harnessModel: "gpt-4o-mini",
  harnessProvider: "openai",
  instructions: "Use the stella MCP tools.",
  mcp: {
    serverName: "stella",
    token: "scoped-token",
    url: "https://mcp.example.test/v1",
  },
  runId: "run_123",
} as const satisfies StellaSandboxRunInput;

const namesOf = (tools: object) => Object.keys(tools).toSorted();

describe("what a turn offers its model", () => {
  test("stella's models browse through the sub-agent, which holds the browser", async () => {
    const offer = await offerOf({ tools: BROWSING_TOOLS });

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

  test("a turn that registered no browser has no sub-agent to call", async () => {
    const offer = await offerOf({});

    expect(offer.subagents.size).toBe(0);
    expect(namesOf(offer.callable())).toEqual([READ_TOOL.name]);
  });

  test.each(["computer", "local_consult"] as const)(
    "a turn answered on a computer keeps the browser itself (%s)",
    async (place) => {
      const offer = await offerOf({ place, tools: BROWSING_TOOLS });

      expect(offer.subagents.size).toBe(0);
      expect(namesOf(offer.callable())).toEqual(namesOf(BROWSING_TOOLS));
    },
  );

  const CONNECTOR_TOOL = {
    __toolSide: "server",
    description: "Looks a company up.",
    inputSchema: { properties: {}, type: "object" },
    lazy: true,
    name: "mcp__external__lookup_company",
  } as const satisfies AnyServerTool;
  const connectorTools = createStellaMcpToolSource({
    closeClients: async () => await Promise.resolve(),
    sourceTools: { [CONNECTOR_TOOL.name]: CONNECTOR_TOOL },
  });
  const WITH_CONNECTOR = {
    ...PLAIN_TOOLS,
    [CONNECTOR_TOOL.name]: CONNECTOR_TOOL,
  };

  test("a connector tool is found through the runtime's discovery tool", async () => {
    const offer = await offerOf({ connectorTools, tools: WITH_CONNECTOR });

    expect(namesOf(offer.tools)).toEqual([READ_TOOL.name]);
    expect(namesOf(offer.connectors?.tools ?? {})).toEqual([
      CONNECTOR_TOOL.name,
    ]);
    expect(namesOf(offer.callable())).toEqual(
      [CONNECTOR_TOOL.name, DISCOVERY_TOOL_NAME, READ_TOOL.name].toSorted(),
    );
  });

  test("connectors whose tools the turn does not have offer nothing to find", async () => {
    const offer = await offerOf({ connectorTools });

    expect(offer.connectors).toBeUndefined();
    expect(namesOf(offer.callable())).toEqual([READ_TOOL.name]);
  });

  test.each([
    { place: "cloud", sandboxRun: SANDBOX_RUN },
    { place: "computer", sandboxRun: undefined },
  ] as const)(
    "a harness is offered no tool it would have to find ($place)",
    async (answeredBy) => {
      const offer = await offerOf({
        ...answeredBy,
        connectorTools,
        tools: { ...WITH_CONNECTOR, ...BROWSING_TOOLS },
      });

      expect(offer.subagents.size).toBe(0);
      expect(namesOf(offer.callable())).toEqual(namesOf(BROWSING_TOOLS));
    },
  );

  test("a consult is offered nothing", () => {
    expect(namesOf(ChatTurnOffer.none().callable())).toEqual([]);
  });
});
