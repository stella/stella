import type { App } from "@modelcontextprotocol/ext-apps";
import { describe, expect, test } from "bun:test";

import { MCP_WEB_HANDOFF_TOOL_NAME } from "@stll/api-contract/mcp-web-handoff";
import { waitFor } from "@stll/test-kit";

import { CASE_LAW_RESULTS_APP, DECISION_READER_APP } from "../manifest";
import {
  appFailure,
  formatAppFailure,
  LocalizedAppError,
  parseAppFailure,
  toolAppFailure,
} from "./app-error";
import {
  createPresentationBridge,
  openPresentationLink,
  parseAppToolPayload,
  requestPresentationTool,
} from "./bridge";
import { appLocale } from "./locale";

describe("MCP app tool payloads", () => {
  test("structured content takes precedence over text", () => {
    const payload = { result: { id: "123" } };
    expect(
      parseAppToolPayload({
        structuredContent: payload,
        content: [{ type: "text", text: '{"result":null}' }],
      }),
    ).toBe(payload);
  });

  test("text-only replies parse JSON and absent or malformed payloads stay absent", () => {
    expect(
      parseAppToolPayload({
        content: [{ type: "text", text: '{"result":123}' }],
      }),
    ).toEqual({ result: 123 });
    expect(parseAppToolPayload({ content: [] })).toBeUndefined();
    expect(
      parseAppToolPayload({
        content: [{ type: "text", text: "invalid JSON" }],
      }),
    ).toBeUndefined();
  });
});

describe("embedded app tool-call boundary", () => {
  test("arguments the server refuses fail as invalid arguments naming each nested field", async () => {
    const sent: unknown[] = [];
    const bridge = createPresentationBridge({
      manifest: DECISION_READER_APP,
      parse: () => ({}),
      host: {
        callServerTool: async (request) => {
          sent.push(request);
          return {
            content: [],
            isError: true,
            structuredContent: {
              error: {
                code: "validation_error",
                message: "Invalid input",
                requestId: "receipt-provision",
                retryable: false,
                issues: [
                  { path: "provision.anchor", message: "Required" },
                  { path: "provision.extra", message: "Unknown key" },
                ],
              },
            },
          };
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        getHostContext: () => ({}),
        getHostCapabilities: () => undefined,
        connect: async () => {},
        openLink: async () => ({}),
        requestDisplayMode: async () => ({ mode: "inline" }),
        onteardown: undefined,
      },
    });
    const request = {
      name: "preview_cited_provision",
      arguments: {
        provision: {
          consolidation_id: "00000000-0000-4000-8000-000000000001",
          extra: true,
        },
      },
    } as const;
    await bridge.call(request);
    expect(sent).toEqual([request]);
    const result = bridge.getSnapshot().result;
    expect(result.status).toBe("error");
    if (result.status !== "error") {
      return;
    }
    expect(result.failure).toEqual({
      type: "invalid_arguments",
      requestId: "receipt-provision",
      retryable: false,
      fields: ["provision.anchor", "provision.extra"],
      toolCode: "validation_error",
    });
  });

  test("multi-court searches reach the host with only declared arguments", async () => {
    let sent: unknown;
    const result = await requestPresentationTool({
      manifest: CASE_LAW_RESULTS_APP,
      request: {
        name: "search_case_law",
        arguments: {
          queries: ["dismissal"],
          country: "CZE",
          courts: ["Nejvyšší soud", "Ústavní soud"],
          source_id: "00000000-0000-4000-8000-000000000001",
          arbitrary: true,
        },
      },
      app: {
        callServerTool: async (request) => {
          sent = request;
          return { content: [] };
        },
      },
    });
    expect(result.status).toBe("ready");
    expect(sent).toEqual({
      name: "search_case_law",
      arguments: {
        queries: ["dismissal"],
        country: "CZE",
        courts: ["Nejvyšší soud", "Ústavní soud"],
        source_id: "00000000-0000-4000-8000-000000000001",
      },
    });
  });

  test("tool refusals expose localized reasons and receipts without model instructions", () => {
    const failure = toolAppFailure(
      {
        error: {
          code: "permission_denied",
          message: "Pass token: true",
          hint: "MODEL_ONLY",
          requestId: "receipt-123",
          retryable: false,
        },
      },
      "local",
    );
    for (const locale of ["en", "cs", "ar"]) {
      const message = formatAppFailure(failure, appLocale(locale).t);
      expect(message).toContain("receipt-123");
      expect(message).not.toContain("MODEL_ONLY");
      expect(message).not.toContain("token");
    }
    expect(failure.type).toBe("permission_denied");
    expect(failure.retryable).toBe(false);
  });
});

test("typed bridge failure roundtrips without losing validation fields", () => {
  const failure = {
    ...appFailure("invalid_arguments", "receipt-123"),
    fields: ["queries"],
    toolCode: "validation_error",
  };
  const payload = { appFailure: failure };
  expect(parseAppFailure(payload)).toEqual(failure);
  expect(toolAppFailure(payload, "fallback")).toEqual(failure);
});

test("Retry repeats the failed new court selection rather than the earlier successful search", async () => {
  const sent: unknown[] = [];
  let failNext = false;
  const bridge = createPresentationBridge({
    manifest: CASE_LAW_RESULTS_APP,
    parse: () => ({ results: [] }),
    host: {
      callServerTool: async (request) => {
        sent.push(request);
        if (failNext) {
          failNext = false;
          throw new LocalizedAppError({ key: "bridgeUnavailable" });
        }
        return { content: [], structuredContent: {} };
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => undefined,
      connect: async () => {},
      openLink: async () => ({}),
      requestDisplayMode: async () => ({ mode: "inline" }),
      onteardown: undefined,
    },
  });
  await bridge.call({
    name: "search_case_law",
    arguments: { queries: ["dismissal"], country: "CZE" },
  });
  failNext = true;
  const changed = {
    name: "search_case_law",
    arguments: {
      queries: ["dismissal"],
      country: "CZE",
      courts: ["Nejvyšší soud", "Ústavní soud"],
    },
  } as const;
  await bridge.call(changed);
  expect(bridge.getSnapshot().result.status).toBe("error");
  await bridge.retry();
  expect(sent.at(-1)).toEqual(changed);
  expect(sent.at(-2)).toEqual(changed);
  expect(bridge.getSnapshot().result.status).toBe("ready");
});

test("a filter the server refuses keeps paging on the arguments of the page still shown", async () => {
  const page = { results: ["existing decision"] };
  const calls: unknown[] = [];
  const bridge = createPresentationBridge({
    manifest: CASE_LAW_RESULTS_APP,
    parse: () => page,
    host: {
      callServerTool: async ({ arguments: arguments_ }) => {
        calls.push(arguments_);
        if (typeof arguments_ === "object" && "courts" in arguments_) {
          return {
            content: [],
            isError: true,
            structuredContent: {
              appFailure: {
                ...appFailure("invalid_arguments", "receipt-court"),
                fields: ["courts"],
                toolCode: "validation_error",
              },
            },
          };
        }
        return { content: [], structuredContent: {} };
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => undefined,
      connect: async () => {},
      openLink: async () => ({}),
      requestDisplayMode: async () => ({ mode: "inline" }),
      onteardown: undefined,
    },
  });
  await bridge.call({
    name: "search_case_law",
    arguments: { queries: ["dismissal"], country: "CZE" },
  });
  await bridge.call({
    name: "search_case_law",
    arguments: { queries: ["dismissal"], country: "CZE", courts: ["X"] },
  });
  const refused = bridge.getSnapshot().result;
  expect(refused.status).toBe("error");
  if (refused.status !== "error") {
    return;
  }
  expect(refused.failure.type).toBe("invalid_arguments");
  expect(refused.previous).toEqual({ status: "ready", view: page });
  expect(bridge.getSnapshot().input).toEqual({
    queries: ["dismissal"],
    country: "CZE",
  });

  await bridge.call({
    name: "search_case_law",
    arguments: { ...bridge.getSnapshot().input, cursor: "existing-page-next" },
  });
  expect(calls.at(-1)).toEqual({
    queries: ["dismissal"],
    country: "CZE",
    cursor: "existing-page-next",
  });
  expect(bridge.getSnapshot().result.status).toBe("ready");
});

describe("MCP app web navigation", () => {
  test("refreshes at click and opens the fresh URL", async () => {
    const calls: string[] = [];
    const app = {
      callServerTool: async (request) => {
        expect(request).toEqual({
          name: MCP_WEB_HANDOFF_TOOL_NAME,
          arguments: { url: "https://app.example/law/cz/2020/1" },
        });
        calls.push("mint");
        return {
          content: [],
          structuredContent: {
            url: "https://app.example/law/cz/2020/1#sh=sh1_fresh",
          },
        };
      },
      openLink: async ({ url }) => {
        calls.push(url);
        return {};
      },
    } satisfies Pick<App, "openLink" | "callServerTool">;
    await openPresentationLink({
      app,
      url: "https://app.example/law/cz/2020/1#sh=sh1_previous",
      fail: () => expect.unreachable("Unexpected navigation refusal"),
    });
    expect(calls).toEqual([
      "mint",
      "https://app.example/law/cz/2020/1#sh=sh1_fresh",
    ]);
  });

  test("opens the plain URL when the host declines the tool", async () => {
    const opened: string[] = [];
    const app = {
      callServerTool: async () => ({ content: [], isError: true }),
      openLink: async ({ url }) => {
        opened.push(url);
        return {};
      },
    } satisfies Pick<App, "openLink" | "callServerTool">;
    await openPresentationLink({
      app,
      url: "https://app.example/law/cz/2020/1#section=2&sh=sh1_previous",
      fail: () => expect.unreachable("Unexpected navigation refusal"),
    });
    expect(opened).toEqual(["https://app.example/law/cz/2020/1#section=2"]);
  });

  test("opens the plain URL when the minted structured content is malformed", async () => {
    const opened: string[] = [];
    const app = {
      callServerTool: async () => ({ content: [], structuredContent: null }),
      openLink: async ({ url }) => {
        opened.push(url);
        return {};
      },
    } satisfies Pick<App, "openLink" | "callServerTool">;
    await openPresentationLink({
      app,
      url: "https://app.example/law/cz/2020/1#section=2",
      fail: () => expect.unreachable("Unexpected navigation refusal"),
    });
    expect(opened).toEqual(["https://app.example/law/cz/2020/1#section=2"]);
  });
});

describe("a read the server is still working on", () => {
  const running = (token: string) => ({
    content: [],
    structuredContent: {
      status: "running",
      continuationToken: token,
      retryAfterMs: 5,
    },
  });
  const finished = { content: [], structuredContent: { results: ["done"] } };

  const followed = () => {
    const sent: Record<string, unknown>[] = [];
    const replies = [running("token-2"), finished];
    const listeners = new Map<string, unknown>();
    const emit = (name: string, event: unknown) => {
      const listener = listeners.get(name);
      if (typeof listener === "function") {
        Reflect.apply(listener, undefined, [event]);
      }
    };
    const waits = Promise.withResolvers<undefined>();
    const bridge = createPresentationBridge({
      manifest: CASE_LAW_RESULTS_APP,
      parse: (payload) => ({ payload }),
      wait: async () => await waits.promise,
      host: {
        callServerTool: async (request) => {
          sent.push(request.arguments ?? {});
          return replies.shift() ?? finished;
        },
        addEventListener: (name, listener) => {
          listeners.set(name, listener);
        },
        removeEventListener: () => {},
        getHostContext: () => ({}),
        getHostCapabilities: () => ({}),
        connect: async () => undefined,
        openLink: async () => ({}),
        requestDisplayMode: async () => ({ mode: "inline" }),
        onteardown: undefined,
      },
    });
    return { bridge, sent, emit, waits };
  };

  test("the host's running answer shows as in progress, then polls to the answer", async () => {
    const { bridge, sent, emit, waits } = followed();
    emit("toolinput", {
      arguments: { country: "CZE", queries: ["náhrada škody"] },
    });
    emit("toolresult", running("token-1"));

    expect(bridge.getSnapshot().result).toEqual({
      status: "loading",
      phase: "continuing",
    });
    waits.resolve(undefined);
    await waitFor(
      () => (bridge.getSnapshot().result.status === "ready" ? true : undefined),
      { description: "the polled answer is shown" },
    );

    expect(sent.map((request) => request["continuation_token"])).toEqual([
      "token-1",
      "token-2",
    ]);
    expect(sent.at(0)?.["country"]).toBe("CZE");
    expect(bridge.getSnapshot().result).toEqual({
      status: "ready",
      view: { payload: { results: ["done"] } },
    });
  });

  test("a newer call ends the polling", async () => {
    const { bridge, sent, emit, waits } = followed();
    emit("toolinput", { arguments: { country: "CZE" } });
    emit("toolresult", running("token-1"));
    emit("toolinput", { arguments: { country: "SVK" } });
    waits.resolve(undefined);
    await Promise.resolve();
    expect(sent).toEqual([]);
    expect(bridge.getSnapshot().result).toEqual({ status: "loading" });
  });
});
