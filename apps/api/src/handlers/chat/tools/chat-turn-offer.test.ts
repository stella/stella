import { type AnyServerTool, DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import type { StellaSandboxRunInput } from "@stll/agent-engine";
import {
  BROWSE_WEB_TOOL_NAME,
  BROWSER_CONTROL_TOOL_NAME,
} from "@stll/api-contract/browser-control";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";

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

  const CONNECTOR_TOOL = {
    __toolSide: "server",
    description: "Looks a company up.",
    inputSchema: { properties: {}, type: "object" },
    lazy: true,
    name: "mcp__external__lookup_company",
  } as const satisfies AnyServerTool;
  const connectorTools = createStellaMcpToolSource({
    accounts: new Map(),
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
    { answeredBy: "sandbox", place: "cloud", sandboxRun: SANDBOX_RUN },
    { answeredBy: "computer", place: "computer", sandboxRun: undefined },
    { answeredBy: "consult", place: "local_consult", sandboxRun: undefined },
  ] as const)(
    "an answer from elsewhere is offered none of the turn's tools ($answeredBy)",
    async ({ place, sandboxRun }) => {
      const offer = await offerOf({
        connectorTools,
        place,
        sandboxRun,
        tools: { ...WITH_CONNECTOR, ...BROWSING_TOOLS },
      });

      expect(offer).toEqual(ChatTurnOffer.none());
      expect(namesOf(offer.callable())).toEqual([]);
    },
  );

  const CLOUD_CONSULT = {
    workers: [
      { kind: "cloud", modelId: "gpt-5.4-mini", provider: "openai" },
      { kind: "cloud", modelId: "claude-sonnet-4-6", provider: "anthropic" },
    ],
  } as const satisfies ChatConsultRequest;

  test("a consult is offered nothing", async () => {
    const offer = await offerOf({
      connectorTools,
      consult: CLOUD_CONSULT,
      tools: { ...WITH_CONNECTOR, ...BROWSING_TOOLS },
    });

    expect(offer).toEqual(ChatTurnOffer.none());
    expect(namesOf(offer.callable())).toEqual([]);
    expect(namesOf(ChatTurnOffer.none().callable())).toEqual([]);
  });
});
