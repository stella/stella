// Ephemeral 127.0.0.1 listener for the loopback redirect (RFC 8252).
//
// Binds port 0 (OS-assigned) so concurrent logins and busy dev machines never
// collide. The registered client's redirect_uri has no port (see
// `constants.ts#LOOPBACK_REDIRECT_URI`); better-auth's loopback exemption
// matches on hostname/pathname/protocol/search only, so any ephemeral port
// still satisfies the registered redirect_uri.

import { panic } from "better-result";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { sha256Base64Url } from "../sha256.js";
import {
  CLIENT_NAME,
  LOOPBACK_REDIRECT_PATH,
  SIGN_IN_COMPLETION_TIMEOUT_MS,
} from "./constants.js";
import { LoopbackCallbackError, LoopbackTimeoutError } from "./errors.js";
import {
  OUTCOME_FRAGMENT_SLOTS,
  OUTCOME_PAGE_FRAGMENTS,
  OUTCOME_PAGE_SLOTS,
  OUTCOME_PAGE_TEMPLATES,
} from "./outcome-page.gen.js";

export type LoopbackCallback =
  | {
      readonly kind: "success";
      readonly code: string;
      readonly state: string;
      /** The organization chosen in the browser, where the server names it. */
      readonly organizationName: string | null;
    }
  | {
      readonly kind: "error";
      readonly error: string;
      readonly errorDescription?: string;
      readonly state?: string;
    };

/**
 * What the CLI reports once it has used a verified code: the browser waiting
 * on the redirect is answered with this, never with success before it.
 */
export type SignInOutcome =
  | {
      readonly kind: "signed_in";
      /** The signed-in account's email, when the ID token named it. */
      readonly email?: string;
    }
  | { readonly kind: "failed"; readonly step: "exchange" | "save" };

export type LoopbackListener = {
  readonly port: number;
  readonly redirectUri: string;
  readonly waitForCallback: (
    timeoutMs: number,
  ) => Promise<LoopbackCallback | LoopbackTimeoutError>;
  /**
   * Answers the browser held on the verified redirect with `outcome`, then
   * closes the listener. Only the first call answers; it resolves once the
   * page is handed to the socket (or the browser is already gone).
   */
  readonly finish: (outcome: SignInOutcome) => Promise<void>;
  /**
   * Stops listening. A browser still held on the redirect is told the sign-in
   * was not confirmed.
   */
  readonly close: () => void;
};

/** A success redirect whose `state` matched this sign-in. */
type VerifiedCallback = {
  readonly kind: "verified";
  readonly code: string;
  readonly state: string;
  readonly organizationName: string | null;
};

/**
 * Why the failure page is shown. `redirect`: the redirect itself carried an
 * error or did not match this sign-in. `exchange` / `save`: the CLI could not
 * redeem the code or store the credential. `unconfirmed`: the CLI reported no
 * outcome within the completion bound.
 */
type FailureReason = "redirect" | "exchange" | "save" | "unconfirmed";

// Only a verified callback carries query text onto the page; every failure
// page renders fixed text.
type CallbackPageOptions =
  | {
      readonly status: "success";
      readonly callback: VerifiedCallback;
      readonly email?: string;
    }
  | { readonly status: "failure"; readonly reason: FailureReason };

const CLOSE_TAB_NOTE = "You can close this tab.";

/** The command a failure page offers, set as code under its message. */
const RETRY_COMMAND = "stella auth login";

const failureText = (
  reason: FailureReason,
): { readonly title: string; readonly message: string } => {
  switch (reason) {
    case "redirect":
      return {
        message: `${CLIENT_NAME} did not receive a sign-in it could use; your terminal shows why. To try again, run:`,
        title: "Sign-in failed",
      };
    case "exchange":
      return {
        message: `${CLIENT_NAME} could not finish signing in; your terminal shows why. To try again, run:`,
        title: "Sign-in failed",
      };
    case "save":
      return {
        message: `${CLIENT_NAME} could not save your sign-in on this computer; your terminal shows why. To try again, run:`,
        title: "Sign-in not saved",
      };
    case "unconfirmed":
      return {
        message: `${CLIENT_NAME} did not confirm the sign-in in time. If your terminal does not show you signed in, run:`,
        title: "Sign-in not confirmed",
      };
    default:
      reason satisfies never;
      return panic("Unhandled sign-in failure reason");
  }
};

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

// Both tones share one stylesheet (the generator's test holds it to that), so
// one hash admits it under the CSP.
const OUTCOME_PAGE_STYLE_HASH = (() => {
  const page = OUTCOME_PAGE_TEMPLATES.success;
  const start = page.indexOf("<style>") + "<style>".length;
  return sha256Base64Url(page.slice(start, page.indexOf("</style>", start)));
})();

const slotPattern = (slots: Readonly<Record<string, string>>) =>
  new RegExp(
    Object.values(slots)
      .map((slot) => slot.replaceAll(/[{}]/gu, (brace) => `\\${brace}`))
      .join("|"),
    "gu",
  );

const PAGE_SLOT_PATTERN = slotPattern(OUTCOME_PAGE_SLOTS);
const FRAGMENT_SLOT_PATTERN = slotPattern(OUTCOME_FRAGMENT_SLOTS);

/**
 * Fills `template` in one pass, so text put into one slot is never read as
 * another slot. Every value is escaped text or a filled fragment.
 */
const fill = (
  template: string,
  pattern: RegExp,
  values: Readonly<Record<string, string>>,
) => template.replaceAll(pattern, (slot) => values[slot] ?? slot);

/** The facts the success page lists: only what this sign-in already holds. */
const signedInDetails = (
  organizationName: string | null,
  email: string | undefined,
): string => {
  const rows = [
    ...(email ? [["Account", email] as const] : []),
    ...(organizationName ? [["Organization", organizationName] as const] : []),
  ].map(([label, value]) =>
    fill(OUTCOME_PAGE_FRAGMENTS.detailRow, FRAGMENT_SLOT_PATTERN, {
      [OUTCOME_FRAGMENT_SLOTS.label]: escapeHtml(label),
      [OUTCOME_FRAGMENT_SLOTS.value]: escapeHtml(value),
    }),
  );
  return rows.length === 0
    ? ""
    : fill(OUTCOME_PAGE_FRAGMENTS.details, FRAGMENT_SLOT_PATTERN, {
        [OUTCOME_FRAGMENT_SLOTS.rows]: rows.join(""),
      });
};

/**
 * The outcome page, from the template rendered from `@stll/ui/outcome-screen`
 * (`packages/ui/scripts/generate-outcome-page.ts`). Every slot is filled with
 * escaped text; only the organization's name comes from the redirect, and only
 * once its `state` matched this sign-in.
 */
const renderCallbackPage = (page: CallbackPageOptions) => {
  const ok = page.status === "success";
  const failure = ok ? null : failureText(page.reason);
  const html = fill(
    OUTCOME_PAGE_TEMPLATES[ok ? "success" : "error"],
    PAGE_SLOT_PATTERN,
    {
      [OUTCOME_PAGE_SLOTS.lang]: "en",
      [OUTCOME_PAGE_SLOTS.dir]: "ltr",
      // A terminal has no colour scheme to pass on; the browser's decides.
      [OUTCOME_PAGE_SLOTS.theme]: "system",
      [OUTCOME_PAGE_SLOTS.title]: escapeHtml(
        failure?.title ?? `${CLIENT_NAME} is signed in`,
      ),
      [OUTCOME_PAGE_SLOTS.description]: escapeHtml(
        failure?.message ?? "Return to your terminal to continue.",
      ),
      [OUTCOME_PAGE_SLOTS.details]: ok
        ? signedInDetails(page.callback.organizationName, page.email)
        : "",
      [OUTCOME_PAGE_SLOTS.command]: ok
        ? ""
        : fill(OUTCOME_PAGE_FRAGMENTS.command, FRAGMENT_SLOT_PATTERN, {
            [OUTCOME_FRAGMENT_SLOTS.code]: escapeHtml(RETRY_COMMAND),
          }),
      // Once signed in, nothing on the page is left to do; a failure's way
      // on is the command above.
      [OUTCOME_PAGE_SLOTS.note]: ok
        ? fill(OUTCOME_PAGE_FRAGMENTS.note, FRAGMENT_SLOT_PATTERN, {
            [OUTCOME_FRAGMENT_SLOTS.text]: escapeHtml(CLOSE_TAB_NOTE),
          })
        : "",
    },
  );

  return {
    // `img-src data:` admits the inline favicon and nothing else.
    contentSecurityPolicy: `default-src 'none'; style-src 'sha256-${OUTCOME_PAGE_STYLE_HASH}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    html,
  };
};

/**
 * Sends the page and calls `onSent` once it is handed to the socket, or at once
 * when the browser has already gone, so a caller can close the server without
 * cutting the page off.
 */
const sendCallbackPage = (
  response: ServerResponse,
  statusCode: 200 | 400 | 500 | 504,
  page: CallbackPageOptions,
  onSent: () => void = () => undefined,
) => {
  if (response.destroyed || response.writableEnded) {
    onSent();
    return;
  }
  let sent = false;
  const settle = () => {
    if (!sent) {
      sent = true;
      onSent();
    }
  };
  // `close` also fires when the browser drops the connection mid-send.
  response.once("close", settle);
  const { html, contentSecurityPolicy } = renderCallbackPage(page);
  response.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": contentSecurityPolicy,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(html, settle);
};

const raceWithTimeout = async (
  received: Promise<LoopbackCallback>,
  timeoutMs: number,
): Promise<LoopbackCallback | LoopbackTimeoutError> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LoopbackTimeoutError>((resolve) => {
    timer = setTimeout(() => {
      resolve(
        new LoopbackTimeoutError({
          message: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser sign-in to complete.`,
        }),
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([received, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

const isExpectedState = (received: string, expected: string): boolean => {
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return (
    receivedBytes.length === expectedBytes.length &&
    timingSafeEqual(receivedBytes, expectedBytes)
  );
};

/**
 * Reads a success redirect. The state is compared before any other query value
 * is read, so only the redirect for this sign-in can put text on the page.
 */
const readSuccessCallback = (
  url: URL,
  expectedState: string,
): VerifiedCallback | { readonly kind: "incomplete" | "state_mismatch" } => {
  const state = url.searchParams.get("state");
  if (!state) {
    return { kind: "incomplete" };
  }
  if (!isExpectedState(state, expectedState)) {
    return { kind: "state_mismatch" };
  }
  const code = url.searchParams.get("code");
  if (!code) {
    return { kind: "incomplete" };
  }
  return {
    code,
    kind: "verified",
    organizationName:
      // It is printed to the terminal, so nothing in it may steer one.
      url.searchParams.get("organization_name")?.replace(/\p{Cc}/gu, "") ||
      null,
    state,
  };
};

type LoopbackListenerOptions = {
  /** The `state` sent in the authorize request this listener answers. */
  readonly expectedState: string;
  /**
   * How long a verified redirect is held open for the CLI's outcome before the
   * browser is told the sign-in was not confirmed.
   */
  readonly completionTimeoutMs?: number;
};

/** The browser request kept open until the CLI reports how sign-in ended. */
type HeldRedirect = {
  readonly response: ServerResponse;
  readonly callback: VerifiedCallback;
  readonly timer: ReturnType<typeof setTimeout>;
};

type BrowserAnswer = SignInOutcome | { readonly kind: "unconfirmed" };

const sendAnswer = (
  held: HeldRedirect,
  answer: BrowserAnswer,
  onSent: () => void,
) => {
  switch (answer.kind) {
    case "signed_in":
      sendCallbackPage(
        held.response,
        200,
        {
          callback: held.callback,
          status: "success",
          ...(answer.email ? { email: answer.email } : {}),
        },
        onSent,
      );
      return;
    case "failed":
      sendCallbackPage(
        held.response,
        500,
        { reason: answer.step, status: "failure" },
        onSent,
      );
      return;
    case "unconfirmed":
      sendCallbackPage(
        held.response,
        504,
        { reason: "unconfirmed", status: "failure" },
        onSent,
      );
      return;
    default:
      answer satisfies never;
      panic("Unhandled sign-in answer");
  }
};

/**
 * Starts the loopback HTTP listener. Resolves to `undefined` if binding fails
 * (sandboxed/offline environments) so callers can fall back to the manual
 * paste flow instead of crashing. Async because `node:http`'s `listen` reports
 * its OS-assigned port on the `listening` event, not synchronously.
 *
 * The listener accepts one redirect. A verified one is handed to the CLI and
 * its browser request stays open until `finish` reports the outcome (or the
 * completion bound passes), so the browser never reads "Signed in" before the
 * credential is saved.
 */
export const startLoopbackListener = async ({
  expectedState,
  completionTimeoutMs = SIGN_IN_COMPLETION_TIMEOUT_MS,
}: LoopbackListenerOptions): Promise<LoopbackListener | undefined> => {
  let deliver: ((callback: LoopbackCallback) => void) | undefined;
  const received = new Promise<LoopbackCallback>((resolve) => {
    deliver = resolve;
  });

  const server = createServer();
  // Set by the first redirect this sign-in acts on; every later one is refused.
  let accepted = false;
  let held: HeldRedirect | undefined;
  let answered: Promise<void> | undefined;
  let closed = false;

  // The CLI just needs the port freed and no more callbacks delivered;
  // `closeAllConnections` drops any lingering keep-alive socket so the event
  // loop can exit, then `close` stops accepting new connections.
  const shutDown = () => {
    if (closed) {
      return;
    }
    closed = true;
    server.closeAllConnections();
    server.close();
  };

  // The first answer wins: a late `finish` after the completion bound, or a
  // `close` after `finish`, waits for that answer instead of sending another.
  const answerBrowser = (answer: BrowserAnswer) => {
    answered ??= new Promise<void>((resolve) => {
      const done = () => {
        shutDown();
        resolve();
      };
      const current = held;
      held = undefined;
      if (!current) {
        done();
        return;
      }
      clearTimeout(current.timer);
      sendAnswer(current, answer, done);
    });
  };

  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    // `request.url` is the path+query only; rebuild a full URL against the
    // fixed loopback host to parse the query string.
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== LOOPBACK_REDIRECT_PATH) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }

    if (accepted || closed) {
      sendCallbackPage(response, 400, {
        reason: "redirect",
        status: "failure",
      });
      return;
    }

    const error = url.searchParams.get("error");
    if (error) {
      accepted = true;
      const errorDescription = url.searchParams.get("error_description");
      const state = url.searchParams.get("state");
      sendCallbackPage(
        response,
        200,
        { reason: "redirect", status: "failure" },
        () => {
          deliver?.({
            error,
            kind: "error",
            ...(errorDescription ? { errorDescription } : {}),
            ...(state ? { state } : {}),
          });
        },
      );
      return;
    }

    const callback = readSuccessCallback(url, expectedState);
    switch (callback.kind) {
      case "incomplete":
        sendCallbackPage(response, 400, {
          reason: "redirect",
          status: "failure",
        });
        return;
      case "state_mismatch":
        accepted = true;
        sendCallbackPage(
          response,
          400,
          { reason: "redirect", status: "failure" },
          () => {
            deliver?.({ error: "invalid_state", kind: "error" });
          },
        );
        return;
      case "verified":
        accepted = true;
        held = {
          callback,
          response,
          timer: setTimeout(() => {
            answerBrowser({ kind: "unconfirmed" });
          }, completionTimeoutMs),
        };
        deliver?.({
          code: callback.code,
          kind: "success",
          organizationName: callback.organizationName,
          state: callback.state,
        });
        return;
      default:
        callback satisfies never;
        panic("Unhandled loopback callback");
    }
  });

  const listenerPort = await new Promise<number | undefined>((resolve) => {
    // A pre-`listening` bind error (EADDRINUSE, EACCES, sandbox) resolves to
    // `undefined`; the same handler stays attached afterward so a later socket
    // error is absorbed rather than thrown as an uncaught `error` event.
    server.on("error", () => resolve(undefined));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(
        address !== null && typeof address === "object"
          ? address.port
          : undefined,
      );
    });
  });

  if (listenerPort === undefined) {
    server.close();
    return undefined;
  }

  return {
    close: () => {
      answerBrowser({ kind: "unconfirmed" });
    },
    finish: async (outcome) => {
      answerBrowser(outcome);
      await answered;
    },
    port: listenerPort,
    redirectUri: `http://127.0.0.1:${listenerPort}${LOOPBACK_REDIRECT_PATH}`,
    waitForCallback: async (timeoutMs) =>
      await raceWithTimeout(received, timeoutMs),
  };
};

/** Converts a listener callback into the `TaggedError` shape the login flow expects. */
export const toLoopbackCallbackError = (
  callback: Extract<LoopbackCallback, { kind: "error" }>,
): LoopbackCallbackError =>
  new LoopbackCallbackError({
    message:
      callback.error === "set_organization"
        ? "Your account needs an active organization before granting stella CLI access. Complete organization setup in the browser (create or select one), then re-run `stella auth login`."
        : (callback.errorDescription ?? callback.error),
    oauthError: callback.error,
    oauthErrorDescription: callback.errorDescription,
  });
