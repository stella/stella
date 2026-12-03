import { lazy, StrictMode, Suspense, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Root as ReactRoot } from "react-dom/client";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { panic } from "better-result";

import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { TooltipProvider } from "@stll/ui/tooltip";

import ClipboardApp from "../clipboard/ClipboardApp";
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
  failureReason,
  installDesktopErrorTelemetry,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import App from "./App";
import "./index.css";

const REACT_ROOT_KEY = Symbol.for("legal.stella.desktop.react-root");
const ClipboardEditorWindow = lazy(
  async () => import("../clipboard/ClipboardEditor"),
);
const ActivityApp = lazy(async () => import("../activity/ActivityApp"));
const OnboardingApp = lazy(async () => import("../onboarding/OnboardingApp"));
const TranscribeApp = lazy(async () => import("../transcribe/TranscribeApp"));

const AccessibilityGuideApp = lazy(
  async () => import("../onboarding/AccessibilityGuideApp"),
);
const DictationNoticeApp = lazy(async () => import("./DictationNoticeApp"));
const DictationPreviewApp = lazy(
  async () => import("../dictation/DictationPreviewApp"),
);
const DictationFixApp = lazy(
  async () => import("../dictation/DictationFixApp"),
);

const isReactRoot = (value: unknown): value is ReactRoot =>
  typeof value === "object" &&
  value !== null &&
  "render" in value &&
  typeof value.render === "function";

// Applied before the first render so an RTL window never paints left-to-right
// first; the effect below follows later switches.
const initialLanguage = getPreferredLanguage();
applyDocumentLanguage(initialLanguage);

const Root = () => {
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
          reason: failureReason(rejection),
          window: telemetryWindow,
        });
      },
    }),
  );

  const windowLabel = getCurrentWindow().label;
  let content = <App />;
  if (windowLabel === "clipboard") {
    content = <ClipboardApp />;
  } else if (windowLabel === "activity") {
    content = (
      <Suspense fallback={<main className="bg-background min-h-dvh" />}>
        <ActivityApp />
      </Suspense>
    );
  } else if (windowLabel === "accessibility-guide") {
    content = (
      <Suspense fallback={null}>
        <AccessibilityGuideApp />
      </Suspense>
    );
  } else if (windowLabel === "dictation-notice") {
    content = (
      <Suspense fallback={null}>
        <DictationNoticeApp />
      </Suspense>
    );
  } else if (windowLabel === "dictation-fix") {
    content = (
      <Suspense fallback={null}>
        <DictationFixApp />
      </Suspense>
    );
  } else if (windowLabel === "dictation-preview") {
    content = (
      <Suspense fallback={null}>
        <DictationPreviewApp />
      </Suspense>
    );
  } else if (windowLabel === "onboarding") {
    content = (
      <Suspense fallback={<main className="bg-background min-h-dvh" />}>
        <OnboardingApp />
      </Suspense>
    );
  } else if (windowLabel === "transcribe") {
    content = (
      <Suspense fallback={<main className="bg-background min-h-dvh" />}>
        <TranscribeApp />
      </Suspense>
    );
  } else if (windowLabel === "clipboard-editor") {
    content = (
      <Suspense
        fallback={
          <main className="clipboard-editor-window bg-background min-h-dvh" />
        }
      >
        <ClipboardEditorWindow />
      </Suspense>
    );
  }

  return (
    <StrictMode>
      <TooltipProvider>
        <DesktopIntlProvider language={language} messages={messages}>
          <DesktopAppearanceProvider value={appearance}>
            {content}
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
reactRoot.render(<Root />);

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeAccountActivity();
    removeClipsCopyRouting();
    removeDesktopErrorTelemetry();
    removeNativeContextMenuPolicy();
  });
}
