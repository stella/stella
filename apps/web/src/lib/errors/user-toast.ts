import { createElement } from "react";

import { CancelledError } from "@tanstack/react-query";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { createDetached, type DetachedOperand } from "@stll/errors";
import type { DialogFailureTarget } from "@stll/ui/dialog-failure";
import { stellaToast } from "@stll/ui/toast";

import { ProviderSetupGuidanceNotice } from "@/components/provider-diagnostic-content";
import { getCoreTranslator } from "@/i18n/translator";
import { notifyStepUp } from "@/lib/account/mcp-step-up";
import {
  type ActionFailure,
  reportActionFailure,
} from "@/lib/analytics/action-failure";
import { telemetryErrorType } from "@/lib/analytics/error-diagnostics";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  isReportedError,
  resetReportedErrorsForTests,
} from "@/lib/analytics/reported-error";
import { BoundedSet } from "@/lib/bounded-set";
import type { DetachedOperationId } from "@/lib/detached";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import {
  APIError,
  apiFieldIssueMessage,
  isCancellation,
  isUnconfirmedWriteError,
} from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { providerDiagnosticFromThrown } from "@/lib/errors/provider-diagnostic";
import { providerSetupGuidance } from "@/lib/errors/provider-setup-guidance";
import { notifySessionExpired } from "@/lib/errors/session-expired";
import { userErrorFromThrown } from "@/lib/errors/user-safe";

import { notifySsoSignInRequired } from "./sso-sign-in-required";
import { notifyTwoFactorSetupRequired } from "./two-factor-setup-required";

/**
 * Metadata of a mutation that reports each of its failures itself, with its
 * own handler scope. The mutation cache leaves those failures to it.
 */
export const REPORTS_OWN_FAILURE = { failureReport: "mutation" } as const;

export const reportsOwnFailure = (
  meta: Readonly<Record<string, unknown>> | undefined,
): boolean => meta?.["failureReport"] === REPORTS_OWN_FAILURE.failureReport;

type UserErrorToastOptions = Omit<
  Parameters<typeof stellaToast.add>[0],
  "onClose" | "onRemove" | "title" | "type"
> & {
  /** A failure shown in a dialog has no toast whose end could be told. */
  onClose?: never;
  onRemove?: never;
  /**
   * The dialog the work was started from: `useDialogFailure` where the popup
   * is rendered, `useEnclosingDialogFailure` inside it. Without one, or once
   * that dialog has closed, the failure is a notice over the page.
   */
  dialog?: DialogFailureTarget | undefined;
  feature?: string | undefined;
  occurrence?: string | number | undefined;
  routeTemplate?: string | undefined;
  toastId?: string | undefined;
};

type WriteFailureOptions = UserErrorToastOptions & {
  /**
   * Shows the message in place; false leaves it to a toast. Notices with a step
   * of their own, such as signing in again, stay toasts.
   */
  showInPlace?: (message: string) => boolean;
  /** A missing reply can mean a committed write. Avoid generic retry advice. */
  unconfirmedWriteMessage?: string;
};

type ProblemToastOptions = Omit<
  UserErrorToastOptions,
  "feature" | "occurrence" | "routeTemplate"
>;

/**
 * A user-facing error names its cause. A cause that is always `undefined` or
 * `null` is a cause-free message, which goes through
 * {@link notifyUserProblem}; an optional cause that is absent gets a static failure id.
 */
type NamedCause<Cause> = [Cause] extends [undefined | null] ? never : unknown;

type UserVisibleErrorReportOptions = {
  notice?: string | undefined;
  occurrence?: string | number | undefined;
};

let currentRouteTemplate = "unknown";
const REPORTED_ERROR_LIMIT = 1000;
const reportedFingerprints = new BoundedSet<string>(REPORTED_ERROR_LIMIT);
const reportedApiErrorsWithoutNotice = new BoundedSet<string>(
  REPORTED_ERROR_LIMIT,
);

export const resetUserErrorReportDedupeForTests = (): void => {
  reportedFingerprints.clear();
  reportedApiErrorsWithoutNotice.clear();
  resetReportedErrorsForTests();
};

const featureFromRoute = (routeTemplate: string): string => {
  if (routeTemplate === "unknown") {
    return "web";
  }
  const feature = routeTemplate.split("/").find((part) => part !== "");
  return feature?.replace(/^_protected\.?/u, "") || "web";
};

export const setUserErrorRouteTemplate = (routeTemplate: string): void => {
  currentRouteTemplate = routeTemplate;
};

/** Report a user-visible failure by its cause; without one there is nothing to report. */
export const reportUserVisibleError = (
  error: unknown,
  feature: string | undefined,
  routeTemplate: string | undefined,
  { notice, occurrence }: UserVisibleErrorReportOptions = {},
): void => {
  if (error === undefined || error === null || isReportedError(error)) {
    return;
  }
  const reportable = error;
  const template =
    (routeTemplate ?? currentRouteTemplate).split(/[?#]/u).at(0) ?? "unknown";
  const isApiError = APIError.is(error);
  const apiIdentity = isApiError
    ? `${error.status}:${error.code ?? "unknown"}`
    : "not-api";
  const noticeIdentity =
    notice ??
    actionAdmissionOutcome(error)?.messageKey ??
    userErrorFromThrown(error, "user-visible");
  const occurrenceIdentity =
    occurrence === undefined ? "default" : `${typeof occurrence}:${occurrence}`;
  const fingerprint = [
    noticeIdentity,
    template,
    telemetryErrorType(reportable),
    apiIdentity,
    occurrenceIdentity,
  ].join("|");
  const apiOccurrence = [
    template,
    telemetryErrorType(reportable),
    apiIdentity,
    occurrenceIdentity,
  ].join("|");
  if (reportedFingerprints.has(fingerprint)) {
    return;
  }
  if (
    notice !== undefined &&
    isApiError &&
    reportedApiErrorsWithoutNotice.delete(apiOccurrence)
  ) {
    reportedFingerprints.add(fingerprint);
    return;
  }
  reportedFingerprints.add(fingerprint);
  if (notice === undefined && isApiError) {
    reportedApiErrorsWithoutNotice.add(apiOccurrence);
  }
  getAnalytics().captureError(reportable, {
    fingerprintKey: "reportUserVisibleError:failure",
    scope: { type: "request", method: "GET", routeTemplate: template },
    context: {
      type: "user-visible",
      routeTemplate: template,
      feature: feature ?? featureFromRoute(template),
    },
  });
};

type FailureNotice = Omit<
  Parameters<typeof stellaToast.add>[0],
  "onClose" | "onRemove" | "timeout" | "type"
> & { timeout?: number | undefined };

type FailurePlace = {
  dialog: DialogFailureTarget | undefined;
  toastId: string | undefined;
};

/**
 * The one place a failure becomes visible when its caller has none of its
 * own: in the dialog the caller names, and otherwise as a toast. Work that
 * reports in a toast of its own ends there.
 */
const showFailure = (
  notice: FailureNotice,
  { dialog, toastId }: FailurePlace,
): void => {
  const { action, title } = notice;
  // A cause that is all there is to say is said once.
  const description =
    notice.description === title ? undefined : notice.description;
  const toast = {
    ...notice,
    ...("description" in notice ? { description } : {}),
    type: "error",
  } as const;
  if (toastId !== undefined) {
    stellaToast.update(toastId, toast);
    return;
  }
  if (
    action?.resultReportedInToast !== true &&
    dialog?.show({ action, description, title }) === true
  ) {
    return;
  }
  stellaToast.add(toast);
};

/** Reserve "expected" for validation, limits and unmet preconditions.
 * Use "reported" when the operation has already captured its cause.
 * A failed operation without a throwable still needs an observable outcome. */
export const notifyUserProblem = (
  reason: "expected" | "reported" | ActionFailure,
  title: string,
  { dialog, toastId, ...options }: ProblemToastOptions = {},
): void => {
  if (reason !== "expected") {
    reportActionFailure(reason);
  }
  showFailure({ ...options, title }, { dialog, toastId });
};

export const notifyUserError = <Cause>(
  error: Cause & NamedCause<Cause>,
  fallback: string,
  {
    dialog,
    feature,
    occurrence,
    routeTemplate,
    showInPlace,
    toastId,
    unconfirmedWriteMessage,
    ...options
  }: WriteFailureOptions = {},
): boolean => {
  if (error === undefined || error === null) {
    notifyUserProblem("missing-cause", fallback, {
      ...options,
      dialog,
      toastId,
    });
    return true;
  }
  if (
    isCancellation(error) ||
    (error instanceof CancelledError && error.silent)
  ) {
    return false;
  }
  // A sign-in notice replaces the caller's progress toast, so none is left
  // waiting on work that stopped.
  if (
    notifyStepUp(error) ||
    notifySsoSignInRequired(error) ||
    notifyTwoFactorSetupRequired(error) ||
    notifySessionExpired(error)
  ) {
    if (toastId !== undefined) {
      stellaToast.close(toastId);
    }
    return false;
  }
  // The stable refusal id coalesces the API client's observer and local error
  // handlers; raw fetch and SDK errors also need to emit the same notice here.
  const refusal = actionAdmissionOutcome(error);
  const title =
    unconfirmedWriteMessage !== undefined && isUnconfirmedWriteError(error)
      ? unconfirmedWriteMessage
      : userErrorFromThrown(error, fallback);
  reportUserVisibleError(error, feature, routeTemplate, {
    notice: refusal?.messageKey ?? title,
    occurrence,
  });
  if (refusal) {
    const t = getCoreTranslator();
    stellaToast.add({
      id: refusal.code,
      title: t(refusal.messageKey),
      type: "info",
      ...(refusal.contactUrl
        ? {
            description: createElement(
              "a",
              {
                className: "underline underline-offset-4",
                href: sanitizeHref(refusal.contactUrl),
                rel: "noreferrer",
                target: "_blank",
              },
              t("common.contactUs"),
            ),
          }
        : {}),
    });
    if (toastId !== undefined) {
      stellaToast.close(toastId);
    }
    return false;
  }
  if (showInPlace?.(title) === true) {
    if (toastId !== undefined) {
      stellaToast.close(toastId);
    }
    return true;
  }
  // A provider refusal adds its setup fix; its own wording stays out of sight.
  const setupCode = providerDiagnosticFromThrown(error)?.code ?? null;
  const notice = {
    ...options,
    ...(providerSetupGuidance(setupCode ?? undefined) === null
      ? {}
      : {
          description: createElement(ProviderSetupGuidanceNotice, {
            code: setupCode,
          }),
        }),
    title,
  };
  showFailure(notice, { dialog, toastId });
  return true;
};

/**
 * What `notifyUserError` would say, for the open dialog that shows it instead,
 * or null when the failure raised a notice with a step of its own.
 */
export const describeUserError = <Cause>(
  error: Cause & NamedCause<Cause>,
  fallback: string,
): string | null => {
  const shown: string[] = [];
  notifyUserError<Cause>(error, fallback, {
    showInPlace: (message) => {
      shown.push(message);
      return true;
    },
  });
  return shown.at(0) ?? null;
};

/**
 * One failure, one message: the issue a rejected request names on `field`, for
 * the form to show beside it, or a toast when the failure names no such issue
 * or the form closed while the request was running.
 */
export const fieldIssueOrToast = (
  error: unknown,
  field: string,
  fallback: string,
  isFormOpen: () => boolean = () => true,
): string | undefined => {
  const issue = apiFieldIssueMessage(error, field);
  if (issue === undefined || !isFormOpen()) {
    notifyUserError(error, fallback);
    return undefined;
  }
  return issue;
};

const SERVER_ERROR_THRESHOLD = 500;

export const notifyAuthClientError = (
  error: Parameters<typeof toAuthClientError>[0],
  fallback: string,
) =>
  notifyUserError(toAuthClientError(error), fallback, {
    description:
      error.status < SERVER_ERROR_THRESHOLD
        ? (error.message ?? fallback)
        : fallback,
  });

type DetachedUserActionOptions = {
  /** A fixed label for telemetry, as `detached` takes. */
  context: DetachedOperationId;
  /** What the person is told when the action fails. */
  failureMessage: string;
};

/**
 * Run work a person started with a press, without awaiting it. Unlike
 * `detached`, a rejection is shown as well as reported: a press must never
 * end in nothing.
 */
export const detachedUserAction = <Operand>(
  operation: DetachedOperand<Operand>,
  { context, failureMessage }: DetachedUserActionOptions,
): void => {
  createDetached((error) => {
    notifyUserError(error, failureMessage);
  })<Operand>(operation, context);
};
