import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  readStellaMcpAppCall,
  SHOW_APP_LIMITS,
  SHOW_APP_TOOL_NAME,
  STELLA_MCP_APP_MIME_TYPE,
  stellaMcpAppPartSchema,
} from "@stll/api-contract/stella-mcp-app";
import { chatPresentationTools } from "@stll/mcp-apps/manifest";
import { CASE_LAW_RESULTS_RESOURCE_URI } from "@stll/mcp-apps/resource-uri";

import { classifyChatPartForPersistence } from "@/api/handlers/chat/chat-message-parts";
import {
  callInputRefs,
  READ_TOOL_REF_FIELD_MAP,
} from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { isRegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import type { ChatPart } from "@/api/handlers/chat/types";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import { CHAT_MCP_APPS } from "@/api/lib/chat/mcp-app-catalog";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  createShowAppTool,
  createTurnAppLedger,
  readForApp,
  storedTurnApps,
} from "./show-app-tool";
import type { TurnAppRead } from "./show-app-tool";

const searchRead = {
  toolName: "search_case_law",
  call: {
    input: { query: "unfair dismissal" },
    result: { structuredContent: { results: [{ id: "decision-one" }] } },
  },
};

/** The ledger of a turn's first request, which has nothing stored. */
const turnLedger = () =>
  createTurnAppLedger({
    stored: [],
    readAgain: () => panic("A first request holds its reads"),
  });

/** The read `appId` shows, as `show_app` gets it. */
const take = async (
  ledger: ReturnType<typeof createTurnAppLedger>,
  appId: string,
) => await ledger.show(appId, (read) => Result.ok(read));

type Emitted = { name: string; value: unknown };

const runTool = async ({
  tool,
  appId,
  toolCallId = "show-call-one",
}: {
  tool: ReturnType<typeof createShowAppTool>;
  appId: unknown;
  toolCallId?: string;
}) => {
  const emitted: Emitted[] = [];
  const execute =
    tool[SHOW_APP_TOOL_NAME].execute ?? panic("The app tool has no executor");
  const outcome = await Result.tryPromise({
    try: async () =>
      await Promise.resolve(
        execute(
          // A model can send anything; the tool's own parse decides.
          asTestRaw<{ app_id: string }>({ app_id: appId }),
          {
            toolCallId,
            emitCustomEvent: (name: string, value: unknown) => {
              emitted.push({ name, value });
            },
          },
        ),
      ),
    catch: (cause) => cause,
  });
  return { outcome, emitted };
};

describe("the turn's ledger of reads an app can show", () => {
  test("names each read a chat app presents, and no other", () => {
    const ledger = turnLedger();
    expect(ledger.record(searchRead)).toBe("app_1");
    expect(
      ledger.record({ ...searchRead, toolName: "read_provision_history" }),
    ).toBe("app_2");
    for (const toolName of [
      "list_matters",
      "read_document",
      "list_case_law_courts",
    ]) {
      expect(ledger.record({ ...searchRead, toolName })).toBeUndefined();
    }
  });

  test("holds a bounded number of reads per turn", () => {
    const ledger = turnLedger();
    for (let index = 0; index < SHOW_APP_LIMITS.appsPerTurn; index += 1) {
      expect(ledger.record(searchRead)).toBe(`app_${String(index + 1)}`);
    }
    expect(ledger.record(searchRead)).toBeUndefined();
  });

  test("gives a read out once, and never one of another turn", async () => {
    const thisTurn = turnLedger();
    const otherTurn = turnLedger();
    const appId = thisTurn.record(searchRead) ?? panic("Read not kept");
    expect(Result.isError(await take(otherTurn, appId))).toBe(true);
    expect((await take(thisTurn, appId)).unwrap()).toEqual(searchRead);
    expect(Result.isError(await take(thisTurn, appId))).toBe(true);
    expect(Result.isError(await take(thisTurn, "app_9"))).toBe(true);
  });
});

describe("the ledger of a turn that goes on in another request", () => {
  const stored = {
    appId: "app_2",
    input: searchRead.call.input,
    shown: false,
    toolName: searchRead.toolName,
  };

  test("runs a stored read again when it is shown, once", async () => {
    const asked: unknown[] = [];
    const ledger = createTurnAppLedger({
      stored: [stored],
      readAgain: async (read) => {
        asked.push(read);
        return await Promise.resolve(Result.ok(searchRead));
      },
    });
    expect(asked).toEqual([]);
    const [first, second] = await Promise.all([
      take(ledger, "app_2"),
      take(ledger, "app_2"),
    ]);
    expect(first.unwrap()).toEqual(searchRead);
    expect(Result.isError(second)).toBe(true);
    expect(asked).toEqual([{ input: stored.input, toolName: stored.toolName }]);
  });

  test("passes on why a read no longer answers, and lets it be shown later", async () => {
    const refused = new ChatToolError({
      kind: "not-found",
      message: "Decision not found",
    });
    const answers: Result<TurnAppRead, ChatToolError>[] = [
      Result.err(refused),
      Result.ok(searchRead),
    ];
    const ledger = createTurnAppLedger({
      stored: [stored],
      readAgain: async () =>
        await Promise.resolve(answers.shift() ?? panic("Read too often")),
    });
    const first = await take(ledger, "app_2");
    expect(Result.isError(first) ? first.error : undefined).toBe(refused);
    expect((await take(ledger, "app_2")).unwrap()).toEqual(searchRead);
  });

  test("says a read whose input was not kept can no longer be shown, and keeps its id", async () => {
    const ledger = createTurnAppLedger({
      stored: [{ ...stored, input: null }],
      readAgain: async (read) =>
        await readForApp(read, () => panic("There is no input to read with")),
    });
    const shown = await take(ledger, "app_2");
    expect(Result.isError(shown) ? shown.error.message : undefined).toContain(
      "can no longer be shown",
    );
    expect(ledger.record(searchRead)).toBe("app_3");
  });

  test("refuses a stored read already shown and names new reads after the stored ones", async () => {
    const ledger = createTurnAppLedger({
      stored: [{ ...stored, shown: true }],
      readAgain: () => panic("A shown read is not run again"),
    });
    expect(Result.isError(await take(ledger, "app_2"))).toBe(true);
    expect(ledger.record(searchRead)).toBe("app_3");
  });

  test("reads the turn's reads from its stored parts", () => {
    const step = (name: string, apps: readonly object[]) => ({
      type: "tool-call",
      id: `call-${name}`,
      name,
      arguments: "{}",
      state: "complete",
      input: {},
      output: {
        success: true,
        stepLedger: { calls: [], callsOmitted: 0, apps },
      },
    });
    const read = (appId: string) => ({
      appId,
      input: { query: "unfair dismissal" },
      tool: "search_case_law",
    });
    const show = (appId: string, output: unknown) => ({
      type: "tool-call",
      id: `call-show-${appId}`,
      name: SHOW_APP_TOOL_NAME,
      arguments: JSON.stringify({ app_id: appId }),
      state: "complete",
      input: { app_id: appId },
      output,
    });
    expect(
      storedTurnApps(
        asTestRaw<ChatPart[]>([
          step("execute_typescript", [read("app_1"), read("app_2")]),
          // Another tool's output never names a read.
          step("connector_tool", [read("app_9")]),
          show("app_1", { shown: true, tool: "search_case_law" }),
          show("app_2", { error: "Too large to show" }),
        ]),
      ).map(({ appId, shown }) => ({ appId, shown })),
    ).toEqual([
      { appId: "app_1", shown: true },
      { appId: "app_2", shown: false },
    ]);
  });
});

// A read is kept with the input its handler ran with, after refs became ids.
// A ref parameter would store a tenant id with the answer, and the read run
// again would refuse the id where it expects a ref.
test("no tool an app presents takes a ref", () => {
  const presented = CHAT_MCP_APPS.flatMap((app) => chatPresentationTools(app));
  expect(presented.length).toBeGreaterThan(0);
  for (const toolName of presented) {
    if (!isRegistryReadToolName(toolName)) {
      panic("A chat app presents a tool that is no registry read");
    }
    const entry = READ_TOOL_REF_FIELD_MAP[toolName];
    expect(
      entry.chatProjectable ? callInputRefs(toolName, entry.inputRefs) : [],
      toolName,
    ).toEqual([]);
  }
});

describe("show_app", () => {
  test("leaves a read free that it could not show", async () => {
    const ledger = turnLedger();
    const appId = ledger.record(searchRead) ?? panic("Read not kept");
    const origin = createVisualResourceOrigin();
    const refused = await runTool({
      tool: createShowAppTool({
        ledger,
        origin: { issueMcpApp: () => Result.err("Too large") },
      }),
      appId,
    });
    expect(Result.isError(refused.outcome)).toBe(true);
    expect(refused.emitted).toEqual([]);
    const { outcome } = await runTool({
      tool: createShowAppTool({ ledger, origin }),
      appId,
    });
    expect(outcome.unwrap()).toEqual({ shown: true, tool: "search_case_law" });
  });

  test("mints the app for a read of this turn under the tool's own call", async () => {
    const ledger = turnLedger();
    const origin = createVisualResourceOrigin();
    const appId = ledger.record(searchRead) ?? panic("Read not kept");
    const { outcome, emitted } = await runTool({
      tool: createShowAppTool({ ledger, origin }),
      appId,
    });
    expect(outcome.unwrap()).toEqual({ shown: true, tool: "search_case_law" });
    expect(emitted.map(({ name }) => name)).toEqual(["ui-resource"]);
    const part = v.parse(stellaMcpAppPartSchema, emitted.at(0)?.value);
    expect(part).toMatchObject({
      resource: {
        uri: CASE_LAW_RESULTS_RESOURCE_URI,
        mimeType: STELLA_MCP_APP_MIME_TYPE,
      },
      toolCallId: "show-call-one",
      toolName: "search_case_law",
    });
    expect(readStellaMcpAppCall(part)).toEqual(searchRead.call);
    // The turn's origin accepts what it minted; another origin does not.
    expect(
      classifyChatPartForPersistence(structuredClone(part), origin).type,
    ).toBe("persist");
    expect(
      classifyChatPartForPersistence(
        structuredClone(part),
        createVisualResourceOrigin(),
      ).type,
    ).toBe("drop");
  });

  test("refuses an unknown, repeated or malformed app id and shows nothing", async () => {
    const ledger = turnLedger();
    const tool = createShowAppTool({
      ledger,
      origin: createVisualResourceOrigin(),
    });
    const appId = ledger.record(searchRead) ?? panic("Read not kept");
    await runTool({ tool, appId });
    for (const candidate of [appId, "app_7", "decision-one", 1, ""]) {
      const { outcome, emitted } = await runTool({ tool, appId: candidate });
      expect(Result.isError(outcome)).toBe(true);
      if (Result.isError(outcome)) {
        expect(outcome.error).toBeInstanceOf(ChatToolError);
      }
      expect(emitted).toEqual([]);
    }
  });
});
