export const BROWSER_CONTROL_ERROR_CODE = {
  /** The chat turn or the extension connection used up its action or navigation budget. */
  budgetExceeded: "budget-exceeded",
  /** Stopped from chat or the extension before the command reached the page. */
  cancelled: "cancelled",
  controllerBusy: "controller-busy",
  disconnected: "disconnected",
  elementNotFound: "element-not-found",
  executionFailed: "execution-failed",
  invalidCommand: "invalid-command",
  navigationFailed: "navigation-failed",
  /**
   * The page asks for a sign-in (a password or one-time-code field, or an
   * identity provider's page). The member signs in themselves; nothing on
   * that page was read, typed or clicked. After a click or fill it names
   * the page the action led to: the action itself ran. Only commands from
   * stella desktop get it so far; a web connection reads such a page with
   * its secret fields withheld.
   */
  needsMember: "needs-member",
  noControlledTab: "no-controlled-tab",
  /**
   * The command reached the page but its outcome was not observed (timeout,
   * lost connection, or the page failed after the action ran). It may have
   * taken effect: read the page before retrying a mutating command.
   */
  outcomeUnknown: "outcome-unknown",
  permissionDenied: "permission-denied",
  /** `open` landed on another origin than approved; the page was not read. */
  redirected: "redirected",
  replayStateUnknown: "replay-state-unknown",
  sensitiveField: "sensitive-field",
  staleController: "stale-controller",
  staleSnapshot: "stale-snapshot",
  /** The controlled tab changed since the page was last read; take a snapshot first. */
  tabChanged: "tab-changed",
  tabClosed: "tab-closed",
  /** `open` with `newTab` while chat already has the most tabs it may keep. */
  tabLimitReached: "tab-limit-reached",
  timedOut: "timed-out",
  unsupportedPage: "unsupported-page",
} as const;

export type BrowserControlErrorCode =
  (typeof BROWSER_CONTROL_ERROR_CODE)[keyof typeof BROWSER_CONTROL_ERROR_CODE];
