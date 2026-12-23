import { Result } from "better-result";

const SCRIPT_STARTED_EVENT = "stella:content-script-started";

type ScriptStartedDetail = {
  readonly contentScriptName: string;
  readonly messageId: string;
};

type ContentScriptContextOptions = {
  /** Target document used to coordinate with older/newer copies of the script. */
  readonly document?: EventTarget;
  /** Unique id for this script instance. */
  readonly id?: string;
  /** Reports unexpected errors thrown by `onInvalidated` callbacks. */
  readonly onError?: (error: unknown) => void;
  /** Returns the active extension id, or undefined once updated/disabled. */
  readonly runtimeId?: () => string | undefined;
};

export type ContentScriptContext = {
  readonly isValid: boolean;
  readonly signal: AbortSignal;
  addEventListener: {
    <K extends keyof WindowEventMap>(
      target: Window,
      type: K,
      handler: (event: WindowEventMap[K]) => void,
      options?: AddEventListenerOptions,
    ): void;
    (
      target: EventTarget,
      type: string,
      handler: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions,
    ): void;
  };
  invalidate: () => void;
  onInvalidated: (listener: () => void) => () => void;
};

const isScriptStartedDetail = (
  detail: unknown,
): detail is ScriptStartedDetail =>
  typeof detail === "object" &&
  detail !== null &&
  "contentScriptName" in detail &&
  typeof detail.contentScriptName === "string" &&
  "messageId" in detail &&
  typeof detail.messageId === "string";

const readChromeRuntime = (): typeof chrome.runtime | undefined =>
  typeof chrome === "undefined" ? undefined : chrome.runtime;

/**
 * Reads `chrome.runtime?.id` defensively: when Chrome has unloaded or updated
 * the extension, `chrome.runtime` may be missing or accessing it may throw
 * "Extension context invalidated".
 */
const defaultRuntimeId = (): string | undefined =>
  Result.try(() => readChromeRuntime()?.id).unwrapOr(undefined);

const defaultId = (): string => crypto.randomUUID();

const isContextInvalidatedError = (error: unknown): boolean =>
  error instanceof Error &&
  error.message.includes("Extension context invalidated");

const defaultReportError = (error: unknown): void => {
  if (typeof reportError === "function") {
    reportError(error);
  }
};

/**
 * Tracks the lifetime of a content script instance.
 *
 * When a newer copy of the same content script starts in the same document, or
 * when Chrome tears down the extension runtime (update, reload, disable), the
 * context aborts so every registered listener is removed and the old script
 * stops answering the page.
 */
export const createContentScriptContext = (
  contentScriptName: string,
  options: ContentScriptContextOptions = {},
): ContentScriptContext => {
  const doc = options.document ?? document;
  const id = options.id ?? defaultId();
  const onError = options.onError ?? defaultReportError;
  const readRuntimeId = options.runtimeId ?? defaultRuntimeId;
  const controller = new AbortController();

  const invalidate = (): void => {
    if (!controller.signal.aborted) {
      controller.abort("Content script context invalidated");
    }
  };

  const checkValid = (): boolean => {
    const activeId = Result.try(() => readRuntimeId()).unwrapOr(undefined);
    if (activeId === undefined) {
      invalidate();
    }
    return !controller.signal.aborted;
  };

  // Notify any earlier copy of this content script in the same document to stop.
  doc.dispatchEvent(
    new CustomEvent<ScriptStartedDetail>(SCRIPT_STARTED_EVENT, {
      detail: { contentScriptName, messageId: id },
    }),
  );

  // Stop this copy if a newer copy starts later.
  doc.addEventListener(
    SCRIPT_STARTED_EVENT,
    (event) => {
      if (!(event instanceof CustomEvent)) {
        return;
      }
      if (!isScriptStartedDetail(event.detail)) {
        return;
      }
      if (
        event.detail.contentScriptName === contentScriptName &&
        event.detail.messageId !== id
      ) {
        invalidate();
      }
    },
    { signal: controller.signal },
  );

  function addEventListener<K extends keyof WindowEventMap>(
    target: Window,
    type: K,
    handler: (event: WindowEventMap[K]) => void,
    listenerOptions?: AddEventListenerOptions,
  ): void;
  function addEventListener(
    target: EventTarget,
    type: string,
    handler: EventListenerOrEventListenerObject,
    listenerOptions?: AddEventListenerOptions,
  ): void;
  function addEventListener(
    target: EventTarget,
    type: string,
    handler: EventListenerOrEventListenerObject,
    listenerOptions?: AddEventListenerOptions,
  ): void {
    if (!checkValid()) {
      return;
    }
    target.addEventListener(type, handler, {
      ...listenerOptions,
      signal: controller.signal,
    });
  }

  return {
    get isValid() {
      return checkValid();
    },
    get signal() {
      return controller.signal;
    },
    addEventListener,
    invalidate,
    onInvalidated(listener) {
      const safeListener = () => {
        // One failing teardown callback must never block remaining teardown
        // listeners, but unexpected errors are still reported.
        const outcome = Result.try({
          try: listener,
          catch: (cause) => cause,
        });
        if (
          Result.isError(outcome) &&
          !isContextInvalidatedError(outcome.error)
        ) {
          onError(outcome.error);
        }
      };
      if (controller.signal.aborted) {
        safeListener();
        return () => undefined;
      }
      controller.signal.addEventListener("abort", safeListener, { once: true });
      return () => {
        controller.signal.removeEventListener("abort", safeListener);
      };
    },
  };
};
