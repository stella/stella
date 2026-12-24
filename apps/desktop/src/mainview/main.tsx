import { StrictMode, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Root as ReactRoot } from "react-dom/client";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { panic } from "better-result";

import { withTimeout } from "@stll/concurrency/with-timeout";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { TooltipProvider } from "@stll/ui/tooltip";

import { ClipboardWindowOutline } from "../clipboard/ClipboardWindowOutline";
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
const PAGE_FRAME = <main className="bg-background min-h-dvh" />;

type WindowScreen = {
  load: () => Promise<{ default: ComponentType }>;
  /** Shown while the screen's code loads. */
  frame: ReactNode;
};

const SETTINGS_SCREEN: WindowScreen = {
  load: async () => import("./App"),
  frame: PAGE_FRAME,
};

const NAMED_WINDOW_SCREENS: Record<NamedWindow, WindowScreen> = {
  clipboard: {
    load: async () => import("../clipboard/ClipboardApp"),
    frame: <ClipboardWindowOutline />,
  },
  "clipboard-editor": {
    load: async () => import("../clipboard/ClipboardEditor"),
    frame: <main className="clipboard-editor-window bg-background min-h-dvh" />,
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

/** A language's catalogue, once the typefaces are there for its letters. */
const loadTexts = async (language: SupportedLanguage) => {
  const messages = await loadMessages(language);
  await loadTypefaces(JSON.stringify(messages)).catch((error: unknown) => {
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
if (!isReactRoot(existingRoot) && windowScreen.frame !== null) {
  // The frame already runs in the direction its screen will.
  applyDocumentLanguage(getPreferredLanguage());
  // Drawn before anything else loads: the native side may show the window as
  // soon as the page itself has.
  flushSync(() => reactRoot.render(windowScreen.frame));
}
// The pre-paint background stands in for the stylesheet, loaded by now, and
// would cover a window that shows its own material.
document.documentElement.style.removeProperty("background-color");
const reportStart = (error: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.reactUncaught,
    detail: describeError(error),
    operation: DESKTOP_TELEMETRY_OPERATIONS.render,
    window: telemetryWindow,
  });
};

/** The native side shows the clips window once its page has loaded, and WebKit
 *  counts an import begun before that as part of the page: begun after it, the
 *  import no longer holds back the outline that stands in for it. */
const clipsOutlineMayShow = async () => {
  if (
    windowScreen !== NAMED_WINDOW_SCREENS.clipboard ||
    document.readyState === "complete"
  ) {
    return;
  }
  const loaded = Promise.withResolvers<undefined>();
  window.addEventListener("load", () => loaded.resolve(undefined), {
    once: true,
  });
  await loaded.promise;
};

/** Loads what the first frame needs before the first render, so a window never
 *  opens in another language or changes the shape of its letters. The screen
 *  comes with it, not through `lazy`: React keeps a screen back for 300 ms once
 *  it has shown a `Suspense` fallback. */
const openScreen = async () => {
  await clipsOutlineMayShow();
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
void openScreen().catch((error: unknown) => {
  reportStart(error);
  if (windowScreen === NAMED_WINDOW_SCREENS.clipboard) {
    // Its outline promises clips that no longer come.
    reactRoot.render(null);
  }
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeAccountActivity();
    removeClipsCopyRouting();
    removeDesktopErrorTelemetry();
    removeNativeContextMenuPolicy();
  });
}
