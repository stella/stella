import floor from "./browser-floor.gen.json" with { type: "json" };

// What the update notices tell someone whose browser is below a floor: the
// pinned minimum versions, and where each vendor explains updating. The boot
// gate (apps/web/scripts/browser-gate.ts) and the in-app notices
// (BrowserUpdateNotice) both read these, so they say the same thing.

/** The floors the notices name: the app's, and the PDF viewer's. */
export type BrowserUpdateScope = keyof typeof floor;

/**
 * Each browser's official help page on updating it; `general` ones are
 * offered when the browser cannot be told.
 */
export const BROWSER_UPDATE_HELP = {
  chrome: {
    name: "Chrome",
    href: "https://support.google.com/chrome/answer/95414",
    message: "updateBrowser",
    general: true,
  },
  edge: {
    name: "Edge",
    href: "https://support.microsoft.com/topic/microsoft-edge-update-settings-af8aaca2-1b69-4870-94fe-18822dbb7ef1",
    message: "updateBrowser",
    general: true,
  },
  firefox: {
    name: "Firefox",
    href: "https://support.mozilla.org/kb/update-firefox-latest-release",
    message: "updateBrowser",
    general: true,
  },
  // Safari updates with the system it ships in.
  safari: {
    name: "Safari",
    href: "https://support.apple.com/108382",
    message: "updateMacos",
    general: true,
  },
  ios: {
    name: "Safari",
    href: "https://support.apple.com/118575",
    message: "updateIos",
    general: false,
  },
} as const;

export type BrowserHelpId = keyof typeof BROWSER_UPDATE_HELP;

/** The `minimums` message values for a floor. */
export const minimumVersions = (scope: BrowserUpdateScope) => ({
  chrome: floor[scope].chrome,
  edge: floor[scope].edge,
  firefox: floor[scope].firefox,
  safari: floor[scope].safari,
});

/** Where the boot gate leaves what it read from the user agent. */
export const DETECTED_BROWSER_GLOBAL = "__stellaBrowser";
/** Where the boot gate leaves its error classifier. */
export const CLASSIFY_ERROR_GLOBAL = "__stellaClassifyError";
/** What the app sets once it has hydrated, ending the boot watchdog. */
export const BOOTED_GLOBAL = "__stellaBooted";
/** What the gate sets when it stopped the app from starting. */
export const BOOT_STOPPED_GLOBAL = "__stellaBootStopped";

/** The browser the boot gate read from the user agent: for display only. */
export type DetectedBrowser = {
  readonly id: BrowserHelpId;
  /** Name and version, e.g. `Firefox 128`. */
  readonly label: string;
};

const isHelpId = (value: unknown): value is BrowserHelpId =>
  typeof value === "string" && Object.hasOwn(BROWSER_UPDATE_HELP, value);

/** The help pages to offer when the browser cannot be told. */
export const GENERAL_BROWSER_HELP: readonly BrowserHelpId[] = Object.entries(
  BROWSER_UPDATE_HELP,
)
  .filter(([, help]) => help.general)
  .map(([id]) => id)
  .filter(isHelpId);

/** What the boot gate read, if it could tell the browser. */
export const detectedBrowser = (): DetectedBrowser | undefined => {
  const value: unknown = Reflect.get(globalThis, DETECTED_BROWSER_GLOBAL);
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const id: unknown = Reflect.get(value, "id");
  const label: unknown = Reflect.get(value, "label");
  return isHelpId(id) && typeof label === "string" ? { id, label } : undefined;
};

/** Whether the boot gate stopped the app from starting. */
export const bootStopped = (): boolean =>
  Reflect.get(globalThis, BOOT_STOPPED_GLOBAL) === true;

/** The id of the boot gate's "something went wrong" bar. */
export const BOOT_NOTICE_ID = "stella-boot-notice";

/**
 * Ends the boot watchdog: the app is running. A slow start may have shown
 * the "something went wrong" bar already; the app works, so it goes.
 */
export const markBooted = (): void => {
  Reflect.set(globalThis, BOOTED_GLOBAL, true);
  document.querySelector(`#${BOOT_NOTICE_ID}`)?.remove();
};

/**
 * Whether `error` means the browser is too old (a missing API, or syntax it
 * cannot parse), as the boot gate's probes and classifier judge it.
 */
export const isOutdatedBrowserError = (error: unknown): boolean => {
  const classify: unknown = Reflect.get(globalThis, CLASSIFY_ERROR_GLOBAL);
  return (
    typeof classify === "function" &&
    Reflect.apply(classify, undefined, [error]) === "update"
  );
};
