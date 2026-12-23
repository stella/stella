import { StrictMode, useRef, useState } from "react";
import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Root as ReactRoot } from "react-dom/client";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { panic } from "better-result";

import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { TooltipProvider } from "@stll/ui/tooltip";

import { CLIPBOARD_WINDOW_CLASS } from "../clipboard/clipboard-window-class";
import { installClipsCopyRouting } from "../clipboard/clips-copy-routing";
import {
  applyDocumentLanguage,
  defaultMessages,
  DESKTOP_LANGUAGE_CHANGED_EVENT,
  DesktopIntlProvider,
  getPreferredLanguage,
  isSupportedLanguage,
  loadMessages,
  synchronizeDesktopLanguage,
} from "../i18n";
import type { DesktopMessages } from "../i18n";
import { installAccountActivity } from "../shared/account-activity";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { installNativeContextMenuPolicy } from "../shared/native-context-menu";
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

/** The screen of every window but Settings, by window label. */
const WINDOW_SCREENS: ReadonlyMap<string, WindowScreen> = new Map([
  [
    "clipboard",
    {
      load: async () => import("../clipboard/ClipboardApp"),
      // The mark keeps the window's own material on show.
      frame: `${CLIPBOARD_WINDOW_CLASS} min-h-dvh`,
    },
  ],
  [
    "clipboard-editor",
    {
      load: async () => import("../clipboard/ClipboardEditor"),
      frame: `clipboard-editor-window ${PAGE_FRAME}`,
    },
  ],
  [
    "activity",
    {
      load: async () => import("../activity/ActivityApp"),
      frame: PAGE_FRAME,
    },
  ],
  [
    "onboarding",
    {
      load: async () => import("../onboarding/OnboardingApp"),
      frame: PAGE_FRAME,
    },
  ],
  [
    "transcribe",
    {
      load: async () => import("../transcribe/TranscribeApp"),
      frame: PAGE_FRAME,
    },
  ],
  [
    "accessibility-guide",
    {
      load: async () => import("../onboarding/AccessibilityGuideApp"),
      frame: null,
    },
  ],
  [
    "dictation-notice",
    { load: async () => import("./DictationNoticeApp"), frame: null },
  ],
  [
    "dictation-preview",
    {
      load: async () => import("../dictation/DictationPreviewApp"),
      frame: null,
    },
  ],
  [
    "dictation-fix",
    { load: async () => import("../dictation/DictationFixApp"), frame: null },
  ],
]);

const isReactRoot = (value: unknown): value is ReactRoot =>
  typeof value === "object" &&
  value !== null &&
  "render" in value &&
  typeof value.render === "function";

// Applied before the first render so an RTL window never paints left-to-right
// first; the effect below follows later switches.
const initialLanguage = getPreferredLanguage();
applyDocumentLanguage(initialLanguage);

const Root = ({ Screen }: { Screen: ComponentType }) => {
  const appearance = useAppliedDesktopAppearance(telemetryWindow);

  const [language, setLanguage] = useState(initialLanguage);
  const [messages, setMessages] = useState<DesktopMessages>(defaultMessages);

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
    let disposed = false;
    void loadMessages(language).then((nextMessages) => {
      if (!disposed) {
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
// Loaded before the first render, not through `lazy`: React keeps a screen back
// for 300 ms once it has shown a `Suspense` fallback.
windowScreen
  .load()
  .then(({ default: Screen }) => {
    reactRoot.render(<Root Screen={Screen} />);
    return undefined;
  })
  .catch((error: unknown) => {
    reportDesktopError({
      code: DESKTOP_TELEMETRY_ERROR_CODES.reactUncaught,
      detail: describeError(error),
      operation: DESKTOP_TELEMETRY_OPERATIONS.render,
      window: telemetryWindow,
    });
  });

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeAccountActivity();
    removeClipsCopyRouting();
    removeDesktopErrorTelemetry();
    removeNativeContextMenuPolicy();
  });
}
