import { afterAll, describe, expect, mock, test } from "bun:test";
import * as fc from "fast-check";
import { runInNewContext } from "node:vm";

import { assertProperty } from "@stll/property-testing";

import { env } from "@/api/env";
import { apiApp } from "@/api/server";
import { serveForTest } from "@/api/tests/helpers/test-server";

import { MCP_APP_SANDBOX_DOCUMENT } from "./routes";

type SandboxMessageEvent = {
  data: unknown;
  origin: string;
  source: unknown;
};

const sandboxScript = () => {
  const openingTag = "<script>";
  const closingTag = "</script>";
  const start = MCP_APP_SANDBOX_DOCUMENT.indexOf(openingTag);
  const end = MCP_APP_SANDBOX_DOCUMENT.indexOf(closingTag, start);
  if (start === -1 || end === -1) {
    throw new Error("Expected the sandbox document to contain a script");
  }
  return MCP_APP_SANDBOX_DOCUMENT.slice(start + openingTag.length, end);
};

const runSandboxScript = (hash: string) => {
  const hostOrigin = new URL(env.FRONTEND_URL).origin;
  const parentPostMessage = mock(() => undefined);
  const parentWindow = { postMessage: parentPostMessage };
  const innerPostMessage = mock(() => undefined);
  const innerWindow = { postMessage: innerPostMessage };
  const innerFrame = {
    contentWindow: innerWindow,
    setAttribute: mock(() => undefined),
    srcdoc: "",
  };
  let messageHandler: ((event: SandboxMessageEvent) => void) | undefined;

  const channels: TestChannel[] = [];
  class TestChannel {
    port1: {
      onmessage?: (event: { data: unknown }) => void;
      postMessage: (data: unknown) => void;
    } = { postMessage: mock(() => undefined) };
    port2 = { id: channels.length };
    constructor() {
      channels.push(this);
    }
  }
  runInNewContext(sandboxScript(), {
    MessageChannel: TestChannel,
    URL,
    URLSearchParams,
    document: {
      body: { appendChild: mock(() => undefined) },
      createElement: () => innerFrame,
      referrer: "",
    },
    window: {
      addEventListener: (
        _type: string,
        handler: (event: SandboxMessageEvent) => void,
      ) => {
        messageHandler = handler;
      },
      location: { hash, origin: "https://api.example.test" },
      parent: parentWindow,
      self: {},
      top: {},
    },
  });

  if (!messageHandler) {
    throw new Error("Expected the sandbox to install a message handler");
  }

  return {
    channels,
    hostOrigin,
    innerFrame,
    innerWindow,
    messageHandler,
    parentPostMessage,
    parentWindow,
  };
};

const api = serveForTest(apiApp);
afterAll(async () => {
  await api.stop();
});

describe("MCP App sandbox", () => {
  test("serves a different-origin, display-only security boundary", async () => {
    const response = await api.fetch(
      new Request("http://localhost/mcp-app-sandbox"),
    );
    const body = await response.text();
    const csp = response.headers.get("Content-Security-Policy") ?? "";

    expect(response.headers.get("Content-Type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toContain(
      `frame-ancestors ${new URL(env.FRONTEND_URL).origin}`,
    );
    expect(body).toContain("event.source === window.parent");
    expect(body).toContain("allowedHostOrigins.includes(event.origin)");
    expect(body).toContain("event.origin !== expectedHostOrigin");
    expect(body).toContain("expectedHostOrigin ??= event.origin");
    expect(body).not.toContain("Sandbox requires a referrer");
    expect(body).toContain('"allow-scripts allow-forms"');
    expect(body).not.toContain("allow-same-origin");
  });

  test("pins an allowlisted parent origin when no referrer is available", () => {
    const {
      hostOrigin,
      innerFrame,
      innerWindow,
      messageHandler,
      parentPostMessage,
      parentWindow,
    } = runSandboxScript("#frame-title=Interaktivn%C3%AD+obsah");

    expect(innerFrame.setAttribute).toHaveBeenCalledWith(
      "title",
      "Interaktivní obsah",
    );

    expect(parentPostMessage).toHaveBeenCalledWith(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/sandbox-proxy-ready",
        params: {},
      },
      hostOrigin,
    );
    messageHandler({
      data: {
        method: "ui/notifications/sandbox-resource-ready",
        params: { html: "<p>Attacker</p>" },
      },
      origin: "https://attacker.invalid",
      source: parentWindow,
    });
    expect(innerFrame.srcdoc).toBe("");

    messageHandler({
      data: {
        method: "ui/notifications/sandbox-resource-ready",
        params: { html: "<p>Widget</p>" },
      },
      origin: hostOrigin,
      source: parentWindow,
    });
    expect(innerFrame.srcdoc).toBe("<p>Widget</p>");

    parentPostMessage.mockClear();
    const guestMessage = { jsonrpc: "2.0", method: "ui/initialize" };
    messageHandler({ data: guestMessage, origin: "null", source: innerWindow });
    expect(parentPostMessage).toHaveBeenCalledWith(guestMessage, hostOrigin);
  });

  test("routes app messages through the port transferred to the host", () => {
    const {
      channels,
      innerFrame,
      innerWindow,
      messageHandler,
      parentPostMessage,
    } = runSandboxScript("#channel=frame");
    const channel = channels.at(0);
    if (!channel) {
      throw new Error("Missing frame channel");
    }
    expect(parentPostMessage).toHaveBeenCalledWith(
      "frame",
      expect.any(String),
      [channel.port2],
    );
    expect(channel.port1.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "ui/notifications/sandbox-proxy-ready",
      }),
    );
    channel.port1.onmessage?.({
      data: {
        method: "ui/notifications/sandbox-resource-ready",
        params: { html: "<p>Results</p>" },
      },
    });
    expect(innerFrame.srcdoc).toBe("<p>Results</p>");
    const data = { jsonrpc: "2.0", method: "ui/initialize" };
    messageHandler({ data, origin: "null", source: innerWindow });
    expect(channel.port1.postMessage).toHaveBeenCalledWith(data);
  });

  test("falls back to a bounded frame title", () => {
    const invalidTitles = [
      "#frame-title=+++",
      `#frame-title=${"x".repeat(201)}`,
    ];

    for (const hash of invalidTitles) {
      const { innerFrame } = runSandboxScript(hash);
      expect(innerFrame.setAttribute).toHaveBeenCalledWith("title", "MCP App");
    }
  });

  test("keeps its framable policy when mounted under global API headers", async () => {
    const response = await api.fetch(
      new Request("http://localhost/mcp-app-sandbox"),
    );
    const csp = response.headers.get("Content-Security-Policy") ?? "";

    expect(response.headers.get("X-Frame-Options")).toBeNull();
    expect(csp).toContain(
      `frame-ancestors ${new URL(env.FRONTEND_URL).origin}`,
    );
    expect(csp).not.toContain("frame-ancestors 'none'");
  });

  test("never reflects query-controlled CSP or markup", async () => {
    await assertProperty(
      "never reflects query-controlled CSP or markup",
      fc.asyncProperty(fc.string(), async (query) => {
        const injectedOrigin = `https://attacker.invalid/${query}`;
        const response = await api.fetch(
          new Request(
            `http://localhost/mcp-app-sandbox?csp=${encodeURIComponent(injectedOrigin)}`,
          ),
        );
        expect(await response.text()).toBe(MCP_APP_SANDBOX_DOCUMENT);
        expect(response.headers.get("Content-Security-Policy")).not.toContain(
          "attacker.invalid",
        );
      }),
      {},
    );
  });
});
