import { StrictMode, useRef, useState } from "react";
import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Root as ReactRoot } from "react-dom/client";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { panic } from "better-result";

import { withTimeout } from "@stll/concurrency/with-timeout";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { TooltipProvider } from "@stll/ui/tooltip";

import { CLIPBOARD_WINDOW_CLASS } from "../clipboard/clipboard-window-class";
import { installClipsCopyRouting } from "../clipboard/clips-copy-routing";
import {
  applyDocumentLanguage,
  DESKTOP_LANGUAGE_CHANGED_EVENT,
  DesktopIntlProvider,
  getPreferredLanguage,
  isSupportedLanguage,
  loadMessages,
  readOpeningLanguage,
  synchronizeDesktopLanguage,
} from "../i18n";
import type { DesktopMessages, SupportedLanguage } from "../i18n";
import { installAccountActivity } from "../shared/account-activity";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { installNativeContextMenuPolicy } from "../shared/native-context-menu";
import { loadTypefaces, reportTypeface } from "../shared/typefaces";
import {
  DesktopAppearanceProvider,
  useAppliedDesktopAppearance,
} from "../shared/use-desktop-appearance";
import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  desktopTelemetryWindowFromLabel,
  installDesktopErrorTelemetry,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { NamedWindow } from "./named-windows";
import "./index.css";

const REACT_ROOT_KEY = Symbol.for("legal.stella.desktop.react-root");
const PAGE_FRAME = "bg-background min-h-dvh";

type WindowScreen = {
  load: () => Promise<{ default: ComponentType }>;
  /** The class of the empty page shown while the screen's code loads. */
  frame: string | null;
};

const SETTINGS_SCREEN: WindowScreen = {
  load: async () => import("./App"),
  frame: PAGE_FRAME,
};

const NAMED_WINDOW_SCREENS: Record<NamedWindow, WindowScreen> = {
  clipboard: {
    load: async () => import("../clipboard/ClipboardApp"),
    // The mark keeps the window's own material on show.
    frame: `${CLIPBOARD_WINDOW_CLASS} min-h-dvh`,
  },
  "clipboard-editor": {
    load: async () => import("../clipboard/ClipboardEditor"),
    frame: `clipboard-editor-window ${PAGE_FRAME}`,
  },
  activity: {
    load: async () => import("../activity/ActivityApp"),
    frame: PAGE_FRAME,
  },
  onboarding: {
    load: async () => import("../onboarding/OnboardingApp"),
    frame: PAGE_FRAME,
  },
  transcribe: {
    load: async () => import("../transcribe/TranscribeApp"),
    frame: PAGE_FRAME,
  },
  "accessibility-guide": {
    load: async () => import("../onboarding/AccessibilityGuideApp"),
    frame: null,
  },
  "dictation-notice": {
    load: async () => import("./DictationNoticeApp"),
    frame: null,
  },
  "dictation-preview": {
    load: async () => import("../dictation/DictationPreviewApp"),
    frame: null,
  },
  "dictation-fix": {
    load: async () => import("../dictation/DictationFixApp"),
    frame: null,
  },
};

/** The screen of every window but Settings, by window label. */
const WINDOW_SCREENS: ReadonlyMap<string, WindowScreen> = new Map(
  Object.entries(NAMED_WINDOW_SCREENS),
);

const isReactRoot = (value: unknown): value is ReactRoot =>
  typeof value === "object" &&
  value !== null &&
  "render" in value &&
  typeof value.render === "function";

/** How long the first frame waits for the native side to say the app's
 *  language when no window has stored it yet. */
const LANGUAGE_WAIT_MS = 1000;

/** Waits until the web view has said that the page is loaded, which is when the
 *  native side shows a window. WebKit counts a typeface asked for before then
 *  as part of the page, and asks for one by itself, even for an empty page: a
 *  file that is never answered would keep the window hidden. So the page hears
 *  of the typefaces only after this. */
const pageLoaded = async () => {
  if (document.readyState !== "complete") {
    await new Promise<void>((resolve) => {
      window.addEventListener(
        "load",
        () => {
          resolve();
        },
        { once: true },
      );
    });
  }
  // WebKit says so once the event is over, so before the next task. A message
  // is one that comes at once in a hidden page too, where timers come late.
  const { port1, port2 } = new MessageChannel();
  await new Promise<void>((resolve) => {
    port1.addEventListener(
      "message",
      () => {
        resolve();
      },
      { once: true },
    );
    port1.start();
    port2.postMessage(null);
  });
  port1.close();
};

/** A language's catalogue, once the typefaces are there for its letters. */
const loadTexts = async (language: SupportedLanguage) => {
  const messages = await loadMessages(language);
  await pageLoaded();
  await loadTypefaces(
    JSON.stringify(messages),
    async () => await import("@stll/brand/fonts.css"),
  ).catch((error: unknown) => {
    reportTypeface(telemetryWindow, error);
  });
  return messages;
};

type RootProps = {
  /** The language the window opens in, and its catalogue. */
  initialLanguage: SupportedLanguage;
  initialMessages: DesktopMessages;
  Screen: ComponentType;
};

const Root = ({ initialLanguage, initialMessages, Screen }: RootProps) => {
  const appearance = useAppliedDesktopAppearance(telemetryWindow);

  const [language, setLanguage] = useState(initialLanguage);
  const [messages, setMessages] = useState(initialMessages);
  const messagesLanguage = useRef(initialLanguage);

  useExternalSyncEffect(() => {
    applyDocumentLanguage(language);
  }, [language]);

  // A language event that lands while start-up synchronisation is still
  // awaiting the backend carries the newer choice; the synchronisation
  // result must not roll it back.
  const languageEvents = useRef(0);

  useMountEffect(() => {
    const eventsAtStart = languageEvents.current;
    void synchronizeDesktopLanguage()
      .then((desktopLanguage) => {
        if (languageEvents.current === eventsAtStart) {
          setLanguage(desktopLanguage);
        }
        return;
      })
      .catch((error: unknown) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          window: telemetryWindow,
        });
      });
  });

  useExternalSyncEffect(() => {
    if (messagesLanguage.current === language) {
      return undefined;
    }
    let disposed = false;
    void loadTexts(language).then((nextMessages) => {
      if (!disposed) {
        messagesLanguage.current = language;
        setMessages(nextMessages);
      }
      return;
    });

    return () => {
      disposed = true;
    };
  }, [language]);

  useMountEffect(() =>
    subscribeDesktopEvent<{ language: string }>({
      event: DESKTOP_LANGUAGE_CHANGED_EVENT,
      handler: ({ payload }) => {
        if (isSupportedLanguage(payload.language)) {
          languageEvents.current += 1;
          setLanguage(payload.language);
        }
      },
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          ...rejectionReason(rejection),
          window: telemetryWindow,
        });
      },
    }),
  );

  return (
    <StrictMode>
      <TooltipProvider>
        <DesktopIntlProvider language={language} messages={messages}>
          <DesktopAppearanceProvider value={appearance}>
            <Screen />
          </DesktopAppearanceProvider>
        </DesktopIntlProvider>
      </TooltipProvider>
    </StrictMode>
  );
};

const rootElement = document.querySelector("#root");

if (!(rootElement instanceof HTMLDivElement)) {
  panic("Missing root element for stella desktop.");
}

const telemetryWindow = desktopTelemetryWindowFromLabel(
  getCurrentWindow().label,
);
const removeDesktopErrorTelemetry =
  installDesktopErrorTelemetry(telemetryWindow);

const removeAccountActivity = installAccountActivity({
  document,
  windowLabel: getCurrentWindow().label,
  recordUse: async () => await invoke("account_record_use"),
  onFailure: () => {
    reportDesktopError({
      code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
      operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
      window: telemetryWindow,
    });
  },
});

// Every window renders from this entry: none shows the webview's browser menu.
const removeNativeContextMenuPolicy = installNativeContextMenuPolicy(document);
const removeClipsCopyRouting = installClipsCopyRouting({
  document,
  windowLabel: getCurrentWindow().label,
  onFailure: (error) => {
    reportDesktopError({
      code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
      detail: describeError(error),
      operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardCopy,
      window: telemetryWindow,
    });
  },
});

const windowScreen =
  WINDOW_SCREENS.get(getCurrentWindow().label) ?? SETTINGS_SCREEN;
const existingRoot: unknown = Reflect.get(rootElement, REACT_ROOT_KEY);
if (!isReactRoot(existingRoot) && windowScreen.frame !== null) {
  // React clears it with its first render.
  const frame = document.createElement("main");
  frame.className = windowScreen.frame;
  rootElement.replaceChildren(frame);
}
// The pre-paint background stands in for the stylesheet, loaded by now, and
// would cover a window that shows its own material.
document.documentElement.style.removeProperty("background-color");
const reactRoot = isReactRoot(existingRoot)
  ? existingRoot
  : createRoot(rootElement, {
      onCaughtError: (error) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.reactCaught,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.render,
          window: telemetryWindow,
        });
      },
      onRecoverableError: (error) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.reactRecoverable,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.render,
          window: telemetryWindow,
        });
      },
      onUncaughtError: (error) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.reactUncaught,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.render,
          window: telemetryWindow,
        });
      },
    });
Reflect.set(rootElement, REACT_ROOT_KEY, reactRoot);
const reportStart = (error: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.reactUncaught,
    detail: describeError(error),
    operation: DESKTOP_TELEMETRY_OPERATIONS.render,
    window: telemetryWindow,
  });
};

/** Loads what the first frame needs before the first render, so a window never
 *  opens in another language or changes the shape of its letters. The screen
 *  comes with it, not through `lazy`: React keeps a screen back for 300 ms once
 *  it has shown a `Suspense` fallback. */
const openScreen = async () => {
  const [{ default: Screen }, language] = await Promise.all([
    windowScreen.load(),
    // `Root` asks again: it follows a change made since, and reports a
    // language that cannot be read.
    withTimeout(readOpeningLanguage, {
      label: "language",
      timeoutMs: LANGUAGE_WAIT_MS,
    }).catch(getPreferredLanguage),
  ]);
  // Before the first render, so an RTL window never paints left-to-right
  // first; `Root` follows later switches.
  applyDocumentLanguage(language);
  const messages = await loadTexts(language);
  reactRoot.render(
    <Root
      initialLanguage={language}
      initialMessages={messages}
      Screen={Screen}
    />,
  );
};
void openScreen().catch(reportStart);

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeAccountActivity();
    removeClipsCopyRouting();
    removeDesktopErrorTelemetry();
    removeNativeContextMenuPolicy();
  });
}
