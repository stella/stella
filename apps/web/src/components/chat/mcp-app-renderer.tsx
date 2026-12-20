import { useRef, useState } from "react";
import type { ReactElement } from "react";

import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Result, TaggedError } from "better-result";

import { MCP_APP_CHANNEL_HASH_PARAM } from "@stll/api-contract/mcp-app-sandbox-policy";
import type { StellaMcpAppCall } from "@stll/api-contract/stella-mcp-app";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { createAppTransport } from "@/components/chat/mcp-app-message-transport";
import type {
  createStellaAppToolCaller,
  openStellaAppLink,
  STELLA_APP_HOST_CAPABILITIES,
  stellaAppHostContext,
  stellaAppToolResult,
} from "@/components/chat/stella-mcp-app-bridge";
import { detached } from "@/lib/detached";
import { createRandomUuid } from "@/lib/uuid";

export type McpAppBridge = {
  toolInput: StellaMcpAppCall["input"];
  toolResult: ReturnType<typeof stellaAppToolResult>;
  hostContext: ReturnType<typeof stellaAppHostContext>;
  hostCapabilities: typeof STELLA_APP_HOST_CAPABILITIES;
  onCallTool: ReturnType<typeof createStellaAppToolCaller>;
  onOpenLink: (request: {
    url: string;
  }) => Promise<ReturnType<typeof openStellaAppLink>>;
};

const HOST = { name: "stella", version: "1.0.0" };
const READY_TIMEOUT_MS = 15_000;
const MAX_FRAME_HEIGHT = 4096;
class AppFrameError extends TaggedError("AppFrameError")<{ message: string }> {}

type RendererProps = {
  bridge?: McpAppBridge | undefined;
  frameTitle: string;
  html: string;
  sandboxUrl: URL;
  onError: (error: Error) => void;
  fallback: ReactElement;
};

export const McpAppRenderer = ({
  bridge,
  frameTitle,
  html,
  sandboxUrl,
  onError,
  fallback,
}: RendererProps) => {
  const frame = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const connected = useRef<AppBridge | null>(null);
  const [failed, setFailed] = useState(false);
  const current = useLatestCallback(() => bridge);
  const reportFailure = useLatestCallback(onError);
  const href = sandboxUrl.href;
  const interactive = bridge !== undefined;
  useExternalSyncEffect(() => {
    const element = frame.current;
    if (!element || failed) {
      return undefined;
    }
    const url = new URL(href);
    // A fragment change alone would reuse the previous proxy document.
    loads.current += 1;
    url.searchParams.set("load", String(loads.current));
    const nonce = createRandomUuid();
    const fragment = new URLSearchParams(url.hash.slice(1));
    fragment.set(MCP_APP_CHANNEL_HASH_PARAM, nonce);
    url.hash = fragment.toString();
    const app = current();
    const host = new AppBridge(
      null,
      HOST,
      app?.hostCapabilities ?? {},
      app ? { hostContext: app.hostContext } : {},
    );
    let disposed = false;
    let phase: "proxy" | "app" | "ready" = "proxy";
    const fail = () => {
      if (disposed) {
        return;
      }
      setFailed(true);
      reportFailure(
        new AppFrameError({ message: "MCP App frame communication failed" }),
      );
    };
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- Protocol errors use the SDK callback, outside the UI event map.
    host.onerror = fail;
    const run = async (operation: () => Promise<void>) => {
      const result = await Result.tryPromise(operation);
      if (Result.isError(result)) {
        fail();
      }
    };
    const timeout = window.setTimeout(fail, READY_TIMEOUT_MS);
    host.addEventListener("sandboxready", () => {
      if (disposed || phase !== "proxy") {
        return;
      }
      phase = "app";
      // Display-only HTML need not implement the Apps protocol.
      if (!app) {
        window.clearTimeout(timeout);
      }
      detached(
        run(async () => await host.sendSandboxResourceReady({ html })),
        "mcp-app.resource",
      );
    });
    host.addEventListener("initialized", () => {
      if (disposed || phase !== "app") {
        return;
      }
      phase = "ready";
      window.clearTimeout(timeout);
      const call = current();
      if (!call) {
        return;
      }
      detached(
        run(async () => {
          await host.sendToolInput({ arguments: call.toolInput });
          if (!disposed) {
            await host.sendToolResult(call.toolResult);
          }
        }),
        "mcp-app.initialize",
      );
    });
    host.addEventListener("sizechange", ({ height }) => {
      if (
        !disposed &&
        height !== undefined &&
        Number.isFinite(height) &&
        height > 0
      ) {
        element.height = String(Math.min(Math.ceil(height), MAX_FRAME_HEIGHT));
      }
    });
    if (app) {
      host.oncalltool = async (request) => {
        if (disposed || phase !== "ready") {
          return { isError: true, content: [] };
        }
        return await app.onCallTool(request);
      };
      host.onopenlink = async (request) =>
        disposed || phase !== "ready"
          ? { isError: true }
          : await app.onOpenLink(request);
    }
    const connect = (event: MessageEvent<unknown>) => {
      const port = event.ports.at(0);
      if (
        disposed ||
        !port ||
        event.ports.length !== 1 ||
        !event.source ||
        event.source !== element.contentWindow ||
        event.origin !== "null" ||
        event.data !== nonce
      ) {
        return;
      }
      window.removeEventListener("message", connect);
      const transport = createAppTransport(port);
      detached(
        run(async () => {
          await host.connect(transport);
          if (disposed) {
            return;
          }
          connected.current = host;
          const context = current()?.hostContext;
          if (context) {
            host.setHostContext(context);
          }
        }),
        "mcp-app.connect",
      );
    };
    window.addEventListener("message", connect);
    element.src = url.href;
    return () => {
      window.removeEventListener("message", connect);
      disposed = true;
      window.clearTimeout(timeout);
      connected.current = null;
      detached(host.close(), "mcp-app.close");
    };
  }, [current, failed, href, html, interactive, reportFailure]);
  useExternalSyncEffect(() => {
    if (bridge) {
      connected.current?.setHostContext(bridge.hostContext);
    }
  }, [bridge]);
  if (failed) {
    return fallback;
  }
  return (
    <iframe
      ref={frame}
      title={frameTitle}
      sandbox="allow-scripts allow-forms"
      height={600}
      className="block w-full border-0"
    />
  );
};
