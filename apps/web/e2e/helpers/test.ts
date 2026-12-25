import { expect } from "@playwright/test";
import type { ConsoleMessage, Page } from "@playwright/test";
import { panic } from "better-result";
import { STATUS_CODES } from "node:http";

import { RENDER_STORM_CANARY_TAG } from "../../src/lib/render-storm-canary";
import { watchWorkflow } from "../core/evidence";
import { missingEvidence } from "../core/workflows";
import { isRetriedBusyNavigationError } from "./busy-navigation";
import { installRecoverableErrorEcho } from "./recoverable-error-echo";
import { isRepeatedSessionRefusal } from "./repeated-session-refusal";
import { test as base } from "./storm-watch-fixture";

// Every message the dev render-storm canary logs carries its tag. Such an
// entry fails the spec whatever it tolerates or expects: storms are the
// storm watch's to judge, and no spec may excuse one.
const isRenderStormEntry = (entry: string) =>
  entry.includes(`[${RENDER_STORM_CANARY_TAG}]`);

const FIRST_ERROR_STATUS = 400;

export type BrowserErrorCollector = {
  entries: () => string[];
  assertEmpty: (label: string) => void;
  /**
   * Declare that this spec deliberately drives the app into a state that
   * emits a matching console error (e.g. a forced stream failure whose
   * captureError echoes in dev). At assert time every declared pattern must
   * have matched at least one collected error — a fixed error path that no
   * longer emits fails the spec, forcing the stale expectation to be
   * removed — and matching entries are excluded from the final
   * empty-collection assertion. Everything unmatched (a render storm, an
   * unrelated crash) still fails the spec. A failed response is declared with
   * the path of its request; a pattern without one is refused.
   */
  expectCaptured: (pattern: RegExp) => void;
  /**
   * Declare a console error this spec emits on some runs only, for a known
   * cause outside what the spec exercises. Matching entries are excluded from
   * the final empty-collection assertion and none has to be observed. Prefer
   * `expectCaptured` whenever the error is deterministic: this one cannot
   * tell when the cause is gone, so each call states the cause and the change
   * that removes the call, and the `e2e-tolerated-browser-errors` ratchet
   * metric counts the call sites, which only shrink.
   */
  tolerate: (tolerated: ToleratedBrowserError) => void;
  trackPage: (page: Page) => () => void;
};

type ToleratedBrowserError = {
  pattern: RegExp;
  /** Why the error appears on some runs, and why this spec is not its cause. */
  reason: string;
  /** The change that ends the cause, after which this call is deleted. */
  removedBy: string;
};

type BrowserErrorFixtures = {
  browserErrors: BrowserErrorCollector;
};

// Transport-layer connection drops the browser reports as console errors.
// These are dev-server infra flakes, not app errors. Match only dropped
// connection codes, not the broader "failed to load resource" family.
// IO_SUSPENDED and SOCKET_NOT_CONNECTED fire when the host sleeps or the
// network stack resets mid-request (laptop lid, VPN reconnect) — possible on
// local runs, same transport family, never an app bug.
const TRANSIENT_NETWORK_ERROR =
  /net::(?:ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|ERR_SOCKET_NOT_CONNECTED)/u;
/** A failed response as an entry, without the address the browser gives. */
const STATUS_ENTRIES_WITHOUT_PATH = Object.entries(STATUS_CODES)
  .filter(([status]) => Number(status) >= FIRST_ERROR_STATUS)
  .map(
    ([status, text]) =>
      `console.error: Failed to load resource: the server responded with a status of ${status} (${text})`,
  );

/** A pattern for a failed response names the address: one that does not would
 * excuse the same status of every other request too. */
const checkNamesPath = (pattern: RegExp) => {
  if (STATUS_ENTRIES_WITHOUT_PATH.some((entry) => pattern.test(entry))) {
    panic(
      `${String(pattern)} matches a failed response of any address: add the path of the request`,
    );
  }
  return pattern;
};
const RESOURCE_NOT_FOUND_CONSOLE_ERROR =
  /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/u;

// Static assets (lazy route chunks, wasm runtimes, styles, fonts, images) must
// never 404: a missing chunk surfaces only as this console error while the
// shell still renders, so those stay fatal. Smoke specs deliberately probe
// non-existent records (random thread/entity ids), so 404s from data/API
// requests are tolerated.
const STATIC_ASSET_URL =
  /\.(?:js|mjs|cjs|wasm|css|map|woff2?|ttf|otf|eot|png|jpe?g|gif|svg|webp|avif|ico)(?:[?#]|$)/u;

// React's dev-only warning when a non-suspense useQuery on a cold cache resolves
// its fetch before the rendering fiber commits (TanStack Query starts the fetch
// during render). It is harmless in production (no warning, and the update lands
// after mount) and never reflects an app bug here. Persistent chrome defers these
// fetches past mount via useChromeQuery, but route content reaches the same
// pattern through dozens of components, so gating route-smoke on this specific
// warning would be unbounded whack-a-mole. route-smoke opts in to tolerate
// exactly this message (see tolerateColdMountWarning); other specs keep it
// fatal, and every other console.error always fails the run.
const REACT_QUERY_COLD_MOUNT_WARNING =
  /Can't perform a React state update on a component that hasn't mounted yet/u;

const isToleratedResourceNotFound = (message: ConsoleMessage): boolean =>
  RESOURCE_NOT_FOUND_CONSOLE_ERROR.test(message.text()) &&
  !STATIC_ASSET_URL.test(message.location().url);

const redactUrlQuery = (url: string): string => {
  if (url === "") {
    return "";
  }

  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const suffixIndex = url.search(/[?#]/u);
    return suffixIndex === -1 ? url : url.slice(0, suffixIndex);
  }
};

type BrowserErrorCollectorOptions = {
  // Only route-smoke opts in: it walks every authenticated route and so hits
  // the unbounded route-content tail of the cold-mount warning. Other specs
  // (e.g. upload-docx) keep the warning fatal, preserving a runtime guard
  // against a useChromeQuery regression or a new bare-useQuery chrome path.
  tolerateColdMountWarning?: boolean;
};

export const createBrowserErrorCollector = (
  options: BrowserErrorCollectorOptions = {},
): BrowserErrorCollector & {
  add: (message: string) => void;
} => {
  const errors: { entry: string; message?: ConsoleMessage }[] = [];
  const capturedEntries = () =>
    errors.flatMap(({ entry, message }) =>
      message !== undefined &&
      (isRetriedBusyNavigationError(message) ||
        isRepeatedSessionRefusal(message))
        ? []
        : [entry],
    );
  const expectedPatterns: RegExp[] = [];
  const toleratedPatterns: RegExp[] = [];
  // A global or sticky RegExp carries `lastIndex` between `test()` calls, so
  // a later matching pass could miss an entry an earlier one matched.
  const stateless = (pattern: RegExp) =>
    new RegExp(pattern.source, pattern.flags.replace(/[gy]/gu, ""));

  return {
    add: (message) => {
      errors.push({ entry: message });
    },
    entries: capturedEntries,
    expectCaptured: (pattern) => {
      expectedPatterns.push(checkNamesPath(stateless(pattern)));
    },
    tolerate: ({ pattern }) => {
      toleratedPatterns.push(checkNamesPath(stateless(pattern)));
    },
    assertEmpty: (label) => {
      const collected = capturedEntries();
      errors.length = 0;
      const patterns = expectedPatterns.splice(0);
      const tolerated = toleratedPatterns.splice(0);
      const unmatched = collected.filter(
        (entry) =>
          isRenderStormEntry(entry) ||
          ![...patterns, ...tolerated].some((pattern) => pattern.test(entry)),
      );
      const unobserved = patterns.filter(
        (pattern) => !collected.some((entry) => pattern.test(entry)),
      );
      expect(
        unobserved,
        `expected browser errors never observed — the error path this spec exercises no longer emits; remove the stale expectCaptured call\n\n${unobserved.map(String).join("\n")}`,
      ).toEqual([]);
      expect(unmatched, `${label}\n\n${unmatched.join("\n\n")}`).toEqual([]);
    },
    trackPage: (page) => {
      // Playwright sends commands in call order, so the echo is in place
      // before the caller's first navigation of this page.
      installRecoverableErrorEcho(page).catch((error: unknown) => {
        errors.push({
          entry: `recoverable-error echo not installed: ${String(error)}`,
        });
      });

      const onPageError = (error: Error) => {
        errors.push({ entry: `pageerror: ${error.message}` });
      };

      const onConsole = (message: ConsoleMessage) => {
        if (message.type() !== "error") {
          return;
        }

        const text = message.text();
        if (TRANSIENT_NETWORK_ERROR.test(text)) {
          return;
        }

        if (
          options.tolerateColdMountWarning &&
          REACT_QUERY_COLD_MOUNT_WARNING.test(text)
        ) {
          return;
        }

        if (isToleratedResourceNotFound(message)) {
          return;
        }

        // "Failed to load resource" console errors carry the failing URL only
        // in message.location(); without it a 4xx/5xx failure is undebuggable
        // from the assertion output alone.
        const failedUrl = redactUrlQuery(message.location().url);
        errors.push({
          entry:
            failedUrl === ""
              ? `console.error: ${text}`
              : `console.error: ${text} (${failedUrl})`,
          message,
        });
      };

      page.on("pageerror", onPageError);
      page.on("console", onConsole);

      return () => {
        page.off("pageerror", onPageError);
        page.off("console", onConsole);
      };
    },
  };
};

export const test = base.extend<BrowserErrorFixtures>({
  browserErrors: [
    async ({ page }, runFixture, testInfo) => {
      const browserErrors = createBrowserErrorCollector();
      const detachPage = browserErrors.trackPage(page);
      const stopWatching = watchWorkflow(page, testInfo);

      try {
        await runFixture(browserErrors);
      } finally {
        await stopWatching?.();
        detachPage();
      }

      browserErrors.assertEmpty("unexpected browser errors");
      // Every run of a journey holds it to its registered evidence, so a
      // changed journey is refused before the nightly verdict reads it.
      if (testInfo.status === "passed") {
        expect(
          missingEvidence(testInfo),
          "the journey shows the evidence registered in core/areas",
        ).toEqual([]);
      }
    },
    { auto: true },
  ],
});

export { expect };
