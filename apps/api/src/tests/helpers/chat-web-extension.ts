import { panic } from "better-result";
import * as v from "valibot";

import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_EXTENSION_MESSAGE_SOURCE,
  browserExtensionRequestSchema,
} from "@stll/api-contract/browser-control";
import type {
  BrowserControlCommand,
  BrowserControlResult,
  BrowserExtensionResponse,
} from "@stll/api-contract/browser-control";

// The other end of the page's own bridge to the stella Chrome extension
// (`browser-extension-bridge.ts` in `apps/web`): the page posts a command to
// its window and the extension posts the result back. Only the extension is
// scripted here; the bridge and everything above it is the web app's code,
// loaded by URL as `chat-web-client.ts` loads the rest of the page.

const WEB_BROWSER_BRIDGE_URL = new URL(
  "../../../../web/src/features/chat/browser-control/browser-extension-bridge.ts",
  import.meta.url,
).href;

const PAGE_ORIGIN = "https://my.stll.app";
const CONTROLLER_ID = "controller-1";

type PageListener = (event: {
  data: BrowserExtensionResponse;
  origin: string;
  source: unknown;
}) => void;

type WebBrowserBridge = { mountBrowserExtensionBridge: () => () => void };

const isWebBrowserBridge = (value: unknown): value is WebBrowserBridge =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "mountBrowserExtensionBridge") === "function";

/**
 * Connects an extension to the page: it pairs at once and answers each
 * command with what `answer` returns. `commands` lists those that reached it.
 */
export const connectWebExtension = async (
  answer: (command: BrowserControlCommand) => BrowserControlResult,
) => {
  const bridge: unknown = await import(WEB_BROWSER_BRIDGE_URL);
  if (!isWebBrowserBridge(bridge)) {
    return panic("The web app no longer exports its extension bridge");
  }
  const commands: BrowserControlCommand[] = [];
  const messageListeners = new Set<PageListener>();
  const page = {
    addEventListener: (type: string, listener: PageListener) => {
      if (type === "message") {
        messageListeners.add(listener);
      }
    },
    location: { origin: PAGE_ORIGIN },
    postMessage: (message: unknown) => {
      const request = v.parse(browserExtensionRequestSchema, message);
      const envelope = {
        protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
        requestId: request.requestId,
        source: BROWSER_EXTENSION_MESSAGE_SOURCE.extension,
      } as const;
      if (request.type === "ping") {
        deliver({
          ...envelope,
          allSitesGranted: true,
          controlledTabId: null,
          controllerId: CONTROLLER_ID,
          type: "pong",
        });
      }
      if (request.type === "command") {
        commands.push(request.command);
        deliver({
          ...envelope,
          result: answer(request.command),
          type: "command-result",
        });
      }
    },
    removeEventListener: (type: string, listener: PageListener) => {
      if (type === "message") {
        messageListeners.delete(listener);
      }
    },
  };
  // A window delivers a posted message after the call that posted it.
  const deliver = (data: BrowserExtensionResponse) => {
    queueMicrotask(() => {
      for (const listener of messageListeners) {
        listener({ data, origin: PAGE_ORIGIN, source: page });
      }
    });
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: page,
  });
  const unmount = bridge.mountBrowserExtensionBridge();
  return {
    commands,
    disconnect: () => {
      unmount();
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", previous);
      }
    },
  };
};
