import type { AnyRouter } from "@tanstack/react-router";
import { panic, Result } from "better-result";

import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { Temporal } from "@stll/time";

import { isTypedTextHeld } from "@/hooks/typed-text";
import { hasUnsavedWork } from "@/hooks/unsaved-work-registry";
import { requireBrowserStorage } from "@/lib/account/browser-storage";
import { detached } from "@/lib/detached";
import { ViewerWorkerError } from "@/lib/pdf/pdf-errors";
// Recover from code that a deploy removed. Vite dispatches
// `vite:preloadError` on the window when a lazily imported module fails to
// load — typically a stale chunk after a deploy, or a transient network error.
// Viewers hit the same class when a worker script (PDF.js) cannot load.
//
// Strategy: reload once to fetch the fresh chunk. If another stale load fails
// within a short cooldown, stop reloading and let the error reach an error
// boundary, so a genuinely broken chunk cannot reload-loop. Every caller
// shares the one guard below.

const RELOAD_COOLDOWN_MS = 10_000;
const STORAGE_KEY = "stella:preload-reload-at";
const VERSION_MANIFEST_PATH = "/version.json";
const VERSION_MANIFEST_MAX_BYTES = 1024;
const VERSION_MANIFEST_IDLE_TIMEOUT_MS = 8000;

// Keep this aligned with TanStack Router's cross-browser dynamic-import
// classifier. A rejected lazy import is cached inside lazyRouteComponent, so
// resetting the route boundary can only throw the same error again; recovery
// requires a new page module graph. Vite's preload helper rejects with its
// own message when a chunk's stylesheet is gone. PDF.js reports a worker
// script it cannot load as a failed fake-worker setup.
const STALE_DEPLOYMENT_ERROR_PREFIXES = Object.freeze([
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Unable to preload CSS for",
  "Setting up fake worker failed",
]);

const HTML_MODULE_RESPONSE_PATTERNS = [
  /module script/iu,
  /mime type/iu,
  /text\/html/iu,
] as const;

const isHtmlModuleResponseError = (message: string): boolean =>
  HTML_MODULE_RESPONSE_PATTERNS.every((pattern) => pattern.test(message));

const getErrorMessage = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return undefined;
  }
  const { message } = error;
  return typeof message === "string" ? message : undefined;
};

export const isStaleDeploymentLoadError = (error: unknown): boolean => {
  if (ViewerWorkerError.is(error) && error.startup) {
    return true;
  }
  const message = getErrorMessage(error);
  return (
    message !== undefined &&
    (STALE_DEPLOYMENT_ERROR_PREFIXES.some((prefix) =>
      message.startsWith(prefix),
    ) ||
      isHtmlModuleResponseError(message))
  );
};

export type FailedChunkLoadClassification =
  { type: "build-skew" } | { type: "not-skew" };

type StaleDeploymentReloadOutcome =
  | { type: "started" }
  | { type: "refused-open-work" }
  | { type: "refused-cooldown" }
  | { type: "refused-storage" };

type VersionManifest = { commit: string };

const isVersionManifest = (value: unknown): value is VersionManifest =>
  typeof value === "object" &&
  value !== null &&
  "commit" in value &&
  typeof value.commit === "string";

/** A chunk-shaped error is only build skew after the current build is confirmed. */
export const classifyFailedChunkLoad =
  async (): Promise<FailedChunkLoadClassification> => {
    if (!navigator.onLine) {
      return { type: "not-skew" };
    }

    return fetchWithTimeout(VERSION_MANIFEST_PATH, {
      cache: "no-store",
      timeout: { type: "headers", ms: VERSION_MANIFEST_IDLE_TIMEOUT_MS },
    })
      .then(async (response): Promise<FailedChunkLoadClassification> => {
        if (!response.ok || !response.body) {
          return { type: "not-skew" };
        }
        const bodyBytes = await readBodyWithIdleDeadline(response, {
          idleMs: VERSION_MANIFEST_IDLE_TIMEOUT_MS,
          maxBytes: VERSION_MANIFEST_MAX_BYTES,
        });
        const manifest: unknown = JSON.parse(
          new TextDecoder().decode(bodyBytes),
        );
        if (!isVersionManifest(manifest)) {
          return { type: "not-skew" };
        }
        return manifest.commit !== __APP_COMMIT_SHA__
          ? { type: "build-skew" }
          : { type: "not-skew" };
      })
      .catch((error: unknown) => {
        error satisfies unknown;
        return { type: "not-skew" };
      });
  };

// The single-reload guard relies on sessionStorage persisting across the
// reload. sessionStorage can throw (private mode, sandboxed iframe, storage
// disabled), so both access points are guarded: if we cannot read or record
// the timestamp we skip the reload entirely and fall through to the error
// boundary, rather than risk a reload loop with no working guard.
const readReloadAt = (): number | null =>
  requireBrowserStorage("session")
    .andThen((storage) =>
      Result.try(() => Number(storage.getItem(STORAGE_KEY) ?? "0")),
    )
    .unwrapOr(null);

const recordReloadAt = (timestamp: number): boolean =>
  requireBrowserStorage("session")
    .andThen((storage) =>
      Result.try(() => {
        storage.setItem(STORAGE_KEY, String(timestamp));
        return true;
      }),
    )
    .unwrapOr(false);

/** Where somebody last typed, pasted or dropped something. Never what. */
type LastChange = {
  readonly pathname: string;
  readonly field: WeakRef<Element> | null;
};

let lastChange: LastChange | null = null;
let isSaving = () => false;
/** A newer build is out and open work held back its reload. */
let isUpdateHeld = false;

/** The field with the cursor; the body stands for none. */
const activeField = (): Element | null =>
  document.activeElement === document.body ? null : document.activeElement;

const noteChange = ({ isTrusted }: Event) => {
  if (isTrusted) {
    const field = activeField();
    lastChange = {
      pathname: window.location.pathname,
      field: field === null ? null : new WeakRef(field),
    };
  }
};

/** A side panel stays when the page beside it changes, with the cursor in it. */
const isChangeOpen = ({ pathname, field }: LastChange): boolean => {
  const changed = field?.deref();
  return (
    pathname === window.location.pathname ||
    (changed !== undefined && changed === activeField())
  );
};

/** Has a save the server has not answered hold the reload, until the returned
 *  function is called. */
export const holdReloadWhileSaving = (saving: () => boolean): (() => void) => {
  isSaving = saving;
  return () => {
    if (isSaving === saving) {
      isSaving = () => false;
    }
  };
};

/**
 * Whether a reload nobody asked for has to wait: it could take work with it, or
 * leave the browser's own error page where stella was. In doubt the page stays:
 * asking for the reload costs one press.
 */
export const shouldHoldReload = (): boolean =>
  !navigator.onLine || isWorkOpen();

/** Whether a reload could take something with it. Editors tell of their own
 *  work; any other field counts from the first change until the person goes on
 *  to another page. */
export const isWorkOpen = (): boolean =>
  isEditorWorkOpen() ||
  isSaving() ||
  (lastChange !== null && isChangeOpen(lastChange));

const isEditorWorkOpen = () => hasUnsavedWork() || isTypedTextHeld();

/** Who wants the failed code again. A person who presses "Try again" must get
 *  on, so only the work an editor tells of keeps the page from them. */
type ReloadAsker = "nobody" | "person";

/**
 * Reload the page for a fresh build unless it may hold unsaved work, one was
 * attempted within the cooldown or the guard cannot be recorded. Refusal outcomes tell callers to
 * render their actionable failure state instead of waiting for navigation.
 */
const reloadForStaleDeployment = (
  asker: ReloadAsker,
): StaleDeploymentReloadOutcome => {
  isUpdateHeld = asker === "person" ? isEditorWorkOpen() : shouldHoldReload();
  if (isUpdateHeld) {
    return { type: "refused-open-work" };
  }
  const last = readReloadAt();
  if (last === null) {
    return { type: "refused-storage" };
  }
  const now = Temporal.Now.instant().epochMilliseconds;
  if (now - last < RELOAD_COOLDOWN_MS) {
    // Already reloaded recently; the chunk is genuinely failing.
    return { type: "refused-cooldown" };
  }
  if (!recordReloadAt(now)) {
    // Could not record the reload, so the guard would never trip.
    return { type: "refused-storage" };
  }
  window.location.reload();
  return { type: "started" };
};

/** Takes up an update that open work held back; for moments where a reload
 *  goes unnoticed. It stays held while there is still work to lose. */
const resumeHeldUpdate = (): void => {
  if (isUpdateHeld) {
    reloadForStaleDeployment("nobody");
  }
};

/** A held update also gets its turn whenever the person opens another page. */
export const resumeHeldUpdateOnNavigation = (
  router: Pick<AnyRouter, "subscribe">,
): (() => void) =>
  router.subscribe("onResolved", ({ pathChanged }) => {
    if (pathChanged) {
      resumeHeldUpdate();
    }
  });

/** Route lazy imports and Vite preload failures share this recovery owner. */
export const recoverFromStaleDeploymentLoad = async (
  error: unknown,
  asker: ReloadAsker = "nobody",
): Promise<FailedChunkLoadClassification | null> => {
  if (!isStaleDeploymentLoadError(error)) {
    return null;
  }
  const classification = await classifyFailedChunkLoad();
  switch (classification.type) {
    case "build-skew":
      return reloadForStaleDeployment(asker).type === "started"
        ? classification
        : { type: "not-skew" };
    case "not-skew":
      return classification;
    default:
      classification satisfies never;
      return panic(
        `Unhandled failed chunk classification: ${String(classification)}`,
      );
  }
};

// Typed as Event: the WindowEventMap augmentation for "vite:preloadError" is
// not guaranteed in scope.
export const installPreloadErrorRecovery = (): void => {
  // Editors may handle a paste or a drop without an input event.
  for (const type of ["input", "paste", "drop"]) {
    window.addEventListener(type, noteChange, { capture: true, passive: true });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      resumeHeldUpdate();
    }
  });
  window.addEventListener("vite:preloadError", (event: Event) => {
    const error = "payload" in event ? event.payload : undefined;
    if (isStaleDeploymentLoadError(error)) {
      const recovery = recoverFromStaleDeploymentLoad(error);
      detached(recovery, "preload-error-recovery.classify");
    }
  });
};
