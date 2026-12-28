import { createElement, type ReactNode } from "react";

import { CancelledError } from "@tanstack/react-query";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { createDetached, type DetachedOperand } from "@stll/errors";
import { stellaToast } from "@stll/ui/toast";

import { providerLabel } from "@/components/ai-config-role-models.logic";
import { aiSettingsFailureMessage } from "@/components/ai-settings-failure.logic";
import { ProviderSetupGuidanceNotice } from "@/components/provider-diagnostic-content";
import { getCoreTranslator, getTranslator } from "@/i18n/translator";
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
  aiSettingsFailureKind,
  APIError,
  apiFieldIssueMessage,
  isCancellation,
} from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { GENERIC_FAILURE_TEXT_KEYS } from "@/lib/errors/generic-failure-texts";
import { notifyPageHeld } from "@/lib/errors/page-held";
import { providerDiagnosticFromThrown } from "@/lib/errors/provider-diagnostic";
import { providerSetupGuidance } from "@/lib/errors/provider-setup-guidance";
import { notifySessionExpired } from "@/lib/errors/session-expired";
import {
  connectionFailureMessage,
  userErrorFromThrown,
} from "@/lib/errors/user-safe";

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
  "title" | "type"
> & {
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

let openAISettings: (() => void) | null = null;

/** How a notice opens the AI settings, or null while the member may not
 *  change them. */
export const setAISettingsWay = (open: (() => void) | null): void => {
  openAISettings = open;
};

/** The button of a notice about a failure fixed in the AI settings. */
const aiSettingsAction = (error: unknown) =>
  openAISettings !== null && aiSettingsFailureKind(error) !== null
    ? {
        action: {
          label: getTranslator()("ai.keyRequired.cta"),
          onClick: openAISettings,
        },
      }
    : {};

/** What a member who may change the AI settings is told to do there, or null
 *  where the failure's own text stands. */
const aiSettingsText = (error: unknown): string | null => {
  const kind = aiSettingsFailureKind(error);
  if (openAISettings === null || kind === null) {
    return null;
  }
  const t = getTranslator();
  const step = aiSettingsFailureMessage({
    kind,
    labelProvider: (provider) =>
      providerLabel(provider, (key) => t(`organization.aiConfig.${key}`)),
    provider: providerDiagnosticFromThrown(error)?.provider,
  });
  return step === null ? null : t(step.key, step.values);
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

/** Reserve "expected" for validation, limits and unmet preconditions.
 * Use "reported" when the operation has already captured its cause.
 * A failed operation without a throwable still needs an observable outcome. */
export const notifyUserProblem = (
  reason: "expected" | "reported" | ActionFailure,
  title: string,
  { toastId, ...options }: ProblemToastOptions = {},
): void => {
  if (reason !== "expected") {
    reportActionFailure(reason);
  }
  const toast = { ...options, title, type: "error" } as const;
  if (toastId !== undefined) {
    stellaToast.update(toastId, toast);
    return;
  }
  stellaToast.add(toast);
};

const isGenericFailureText = (text: unknown): boolean => {
  const t = getCoreTranslator();
  return GENERIC_FAILURE_TEXT_KEYS.some((key) => t(key) === text);
};

type FailureTextOptions = {
  connectionFailure: string;
  description: ReactNode;
  fallback: string;
};

/**
 * What a notice says of a lost connection. A caller's own words stay: the
 * title names the action, a description names the next step or an outcome the
 * caller has verified. The connection sentence takes the place of a generic or
 * a missing text, once. A description equal to the title is an outcome to show
 * beside the reason, as with a refusal that names its reason.
 */
const connectionFailureText = ({
  connectionFailure,
  description,
  fallback,
}: FailureTextOptions): { description?: ReactNode; title: string } => {
  const ownDescription =
    description === undefined ||
    description === null ||
    description === connectionFailure ||
    isGenericFailureText(description)
      ? undefined
      : description;
  return isGenericFailureText(fallback) || ownDescription === fallback
    ? { description: ownDescription, title: connectionFailure }
    : { description: ownDescription ?? connectionFailure, title: fallback };
};

/** Whether a notice about the session says what to do, in place of the error. */
const notifyAboutSession = (error: unknown): boolean =>
  notifyStepUp(error) ||
  notifySsoSignInRequired(error) ||
  notifyTwoFactorSetupRequired(error) ||
  notifySessionExpired(error) ||
  notifyPageHeld(error);

export const notifyUserError = <Cause>(
  error: Cause & NamedCause<Cause>,
  fallback: string,
  {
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
    notifyUserProblem("missing-cause", fallback, { ...options, toastId });
    return true;
  }
  if (
    isCancellation(error) ||
    (error instanceof CancelledError && error.silent)
  ) {
    // Work that was called off says nothing, and leaves no progress toast.
    if (toastId !== undefined) {
      stellaToast.close(toastId);
    }
    return false;
  }
  // A notice about the session replaces the caller's progress toast, so none is
  // left waiting on work that stopped.
  if (notifyAboutSession(error)) {
    if (toastId !== undefined) {
      stellaToast.close(toastId);
    }
    return false;
  }
  // The stable refusal id coalesces the API client's observer and local error
  // handlers; raw fetch and SDK errors also need to emit the same notice here.
  const refusal = actionAdmissionOutcome(error);
  const connectionFailure = connectionFailureMessage(error);
  const message =
    unconfirmedWriteMessage !== undefined && connectionFailure !== null
      ? unconfirmedWriteMessage
      : (aiSettingsText(error) ?? userErrorFromThrown(error, fallback));
  reportUserVisibleError(error, feature, routeTemplate, {
    notice: refusal?.messageKey ?? message,
    occurrence,
  });
  if (refusal) {
    const t = getCoreTranslator();
    stellaToast.add({
      id: refusal.code,
      title: t(refusal.messageKey),
      type: "info",
      ...(options.action === undefined ? {} : { action: options.action }),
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
  if (showInPlace?.(message) === true) {
    if (toastId !== undefined) {
      stellaToast.close(toastId);
    }
    return true;
  }
  // A provider refusal adds its setup fix; its own wording stays out of sight.
  const setupCode = providerDiagnosticFromThrown(error)?.code ?? null;
  const toast = {
    ...aiSettingsAction(error),
    ...options,
    ...(providerSetupGuidance(setupCode ?? undefined) === null
      ? {}
      : {
          description: createElement(ProviderSetupGuidanceNotice, {
            code: setupCode,
          }),
        }),
    ...(connectionFailure === null || unconfirmedWriteMessage !== undefined
      ? { title: message }
      : connectionFailureText({
          connectionFailure,
          description: options.description,
          fallback,
        })),
    type: "error",
  } as const;
  if (toastId !== undefined) {
    stellaToast.update(toastId, toast);
    return true;
  }
  stellaToast.add(toast);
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
