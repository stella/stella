/**
 * The window event the root's `onRecoverableError` dispatches after it captures
 * a recovered render error. Capture sends the error once, under its declared
 * key; this event lets the page itself see it (the e2e browser-error checks
 * echo it) without a second, automatically keyed capture.
 */
export const RECOVERABLE_ERROR_EVENT = "stella:recoverable-error";

/** The tag the e2e echo puts on each recovered error; specs match on it. */
export const RECOVERABLE_ERROR_ECHO_TAG = "recoverable-error";

export type RecoverableErrorEventDetail = { message: string };

export const ACTION_FAILURE_EVENT = "stella:action-failure";
