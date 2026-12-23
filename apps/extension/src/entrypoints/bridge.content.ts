import { Result } from "better-result";

import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_EXTENSION_MESSAGE_SOURCE,
  type BrowserExtensionResponse,
  parseBrowserExtensionRequest,
  parseBrowserExtensionResponse,
  parseBrowserWebPeerVersion,
} from "@stll/api-contract/browser-control";

import { createContentScriptContext } from "../lib/content-script-context";
import {
  STELLA_ORIGIN_QUERY,
  trustedStellaOriginFromUrl,
} from "../lib/trusted-origin";

const startBridge = (): void => {
  if (trustedStellaOriginFromUrl(window.location.href) === null) {
    return;
  }

  const ctx = createContentScriptContext("bridge");

  const announce = () => {
    if (!ctx.isValid) {
      return;
    }
    window.postMessage(
      {
        allSitesGranted: false,
        controlledTabId: null,
        controllerId: null,
        protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
        requestId: "extension-ready",
        source: BROWSER_EXTENSION_MESSAGE_SOURCE.extension,
        type: "pong",
      } satisfies BrowserExtensionResponse,
      window.location.origin,
    );
  };

  // Registered through the context, so a script left behind when the
  // extension is updated or disabled stops answering this tab.
  ctx.addEventListener(window, "message", ({ data, origin, source }) => {
    if (
      !ctx.isValid ||
      source !== window ||
      origin !== window.location.origin
    ) {
      return;
    }

    const request = parseBrowserExtensionRequest(data);
    if (!request) {
      // A tab on another protocol version hears this one, so it shows an
      // update or a reload rather than an install. Same-version requests
      // never get here, so the answer cannot loop.
      const webVersion = parseBrowserWebPeerVersion(data);
      if (
        webVersion !== null &&
        webVersion !== BROWSER_CONTROL_PROTOCOL_VERSION
      ) {
        announce();
      }
      return;
    }

    chrome.runtime.sendMessage(request).catch(() => undefined);
  });

  const onRuntimeMessage = (
    rawResponse: unknown,
    _sender: chrome.runtime.MessageSender,
    reply: (response?: unknown) => void,
  ): void => {
    if (!ctx.isValid) {
      return;
    }
    if (rawResponse === STELLA_ORIGIN_QUERY) {
      reply(window.location.origin);
      return;
    }
    const response = parseBrowserExtensionResponse(rawResponse);
    if (!response) {
      return;
    }
    window.postMessage(response, window.location.origin);
  };

  const readChromeRuntime = (): typeof chrome.runtime | undefined =>
    typeof chrome === "undefined" ? undefined : chrome.runtime;

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  ctx.onInvalidated(() => {
    Result.try(() => {
      const runtime = readChromeRuntime();
      if (runtime?.id !== undefined) {
        runtime.onMessage.removeListener(onRuntimeMessage);
      }
    });
  });

  announce();
};

startBridge();
