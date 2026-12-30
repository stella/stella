import { useRef, useState, useTransition } from "react";

import { CancelledError, useQueryClient } from "@tanstack/react-query";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { MattersNavIcon } from "@stll/ui/matter-icon";
import { cn } from "@stll/ui/utils";

import { ActionAdmissionOutcome } from "@/components/action-admission-outcome";
import { BrowserUpdateNotice } from "@/components/browser-update-notice";
import { CopyControl } from "@/components/copy-control";
import { FEEDBACK_CHANNELS } from "@/components/feedback-dialog.logic";
import { focusHeading } from "@/components/focus-heading";
import { useDeclineInspectorPane } from "@/components/inspector/route-inspector-entry";
import { LazyPart } from "@/components/lazy-part";
import { MessagePage } from "@/components/message-page";
import { InPlaceOfPage, PageMain } from "@/components/page-main";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import {
  isNetworkError,
  recoverRouteError,
  resolveRouteErrorRecovery,
  resolveRouteErrorSupport,
} from "@/components/route-components.logic";
import { StellaMark } from "@/components/stella-mark";
import { env } from "@/env";
import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import { useHydrated } from "@/hooks/use-hydrated";
import { useEndedSessionSignOut } from "@/hooks/use-sign-out";
import { createErrorReference } from "@/lib/analytics/error-reference";
import type { ErrorReference } from "@/lib/analytics/error-reference";
import { useAnalytics } from "@/lib/analytics/provider";
import { reportErrorOnce } from "@/lib/analytics/reported-error";
import { resolveCaughtRouteTemplate } from "@/lib/analytics/route-error-lifecycle";
import { useRouteErrorLifecycle } from "@/lib/analytics/route-error-lifecycle-context";
import { isOutdatedBrowserError } from "@/lib/browser-support/browser-update";
import { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";
import { detached } from "@/lib/detached";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { isMemberError, isUnauthorizedError } from "@/lib/errors/auth";

// Lazy so the form stack is fetched only when someone reports the error.
const loadFeedback = async () => ({
  default: (await import("@/components/feedback-dialog")).FeedbackDialog,
});

type DefaultErrorComponentProps = ErrorComponentProps & {
  className?: string;
};

/** How often a failure that may pass by itself is retried before the person is
 *  left with "Try again". A cancelled read was dropped by a newer one, so the
 *  next attempt usually finds the answer and need not wait for a connection. */
const AUTO_RETRY = {
  network: { limit: 5, delayMs: 3000 },
  cancelled: { limit: 3, delayMs: 250 },
} as const;

type PassingFailure = keyof typeof AUTO_RETRY;

/** A retried loader takes the error page away until it answers. A page that
 *  stays away this long has recovered, and its next failure starts over. */
const RECOVERED_AFTER_MS = 30_000;
const PENDING_ERROR_REFERENCE = "—";
const NO_AUTO_RETRIES: Readonly<Record<PassingFailure, number>> = {
  network: 0,
  cancelled: 0,
};
/** Module-scoped so the counts survive error boundary remounts (which
 *  re-create the component instance). */
let autoRetryCounts = NO_AUTO_RETRIES;
let recoveredTimer: ReturnType<typeof setTimeout> | undefined;

type UseAutoRetryOptions = {
  /** `undefined` for a failure that no retry clears. */
  failure: PassingFailure | undefined;
  /** Whether a retry, automatic or not, is running now. */
  isRetrying: boolean;
  retry: () => void;
};

/** Drive the auto-retry lifecycle for failures that may pass by themselves,
 *  and say whether every automatic retry has run without clearing the error.
 *  - Resets the module-scoped counters when the error is cleared
 *    or the component stays unmounted (i.e. recovery succeeded).
 *  - Schedules one delayed retry whenever none is running, the error may
 *    still pass and the counter is below its limit. A retry counts when it
 *    runs, so scheduling it again spends nothing.
 *  - Cleans up the pending timer on unmount or when the failure
 *    changes, so a stale retry never fires after recovery. */
const useAutoRetry = ({
  failure,
  isRetrying,
  retry,
}: UseAutoRetryOptions): boolean => {
  const runRetry = useLatestCallback(retry);

  useExternalSyncEffect(() => {
    if (failure === undefined) {
      autoRetryCounts = NO_AUTO_RETRIES;
      return undefined;
    }

    const { delayMs, limit } = AUTO_RETRY[failure];
    const count = autoRetryCounts[failure];
    if (isRetrying || count >= limit) {
      return undefined;
    }

    const timer = setTimeout(() => {
      autoRetryCounts = { ...autoRetryCounts, [failure]: count + 1 };
      runRetry();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [failure, isRetrying, runRetry]);

  useMountEffect(() => {
    clearTimeout(recoveredTimer);
    return () => {
      recoveredTimer = setTimeout(() => {
        autoRetryCounts = NO_AUTO_RETRIES;
      }, RECOVERED_AFTER_MS);
    };
  });

  return (
    failure !== undefined &&
    !isRetrying &&
    autoRetryCounts[failure] >= AUTO_RETRY[failure].limit
  );
};

const passingFailureOf = (error: unknown): PassingFailure | undefined => {
  if (error instanceof CancelledError) {
    return "cancelled";
  }
  return isNetworkError(error) ? "network" : undefined;
};

/**
 * A route's failure. One that means the browser is too old (a gated feature
 * it lacks, or what the boot gate's classifier judges a missing built-in or
 * syntax) says how to update instead of offering a retry that cannot work.
 */
export const DefaultErrorComponent = (props: DefaultErrorComponentProps) => (
  <InPlaceOfPage state="failed">
    <RouteFailure {...props} />
  </InPlaceOfPage>
);

const RouteFailure = (props: DefaultErrorComponentProps) => {
  useDeclineInspectorPane();
  const { error, className } = props;
  if (BrowserFeatureUnsupportedError.is(error)) {
    return (
      <OutdatedBrowserError className={className} missing={error.missing} />
    );
  }
  if (isOutdatedBrowserError(error)) {
    return <OutdatedBrowserError className={className} />;
  }
  return <RouteErrorDetails {...props} />;
};

const OutdatedBrowserError = ({
  className,
  missing,
}: {
  className?: string | undefined;
  missing?: readonly string[];
}) => (
  <div className={cn("flex w-full items-center justify-center", className)}>
    <BrowserUpdateNotice missing={missing} scope="app" />
  </div>
);

const RouteErrorDetails = ({
  error,
  reset,
  className,
}: DefaultErrorComponentProps) => {
  const analytics = useAnalytics();
  const routeTemplate = useRouterState({
    select: ({ matches }) => resolveCaughtRouteTemplate(matches),
  });
  const router = useRouter();
  // A loader's failure stays on its match until the loader runs again:
  // resetting the boundary alone would only show the same error.
  const loaderFailed = useRouterState({
    select: ({ matches }) =>
      matches.some(
        (match) => match.status === "error" && match.error === error,
      ),
  });
  const queryClient = useQueryClient();
  const [isPending, startTransition] = useTransition();
  // The error page stays, with its reference, while its own retry runs.
  const [retriedFromErrorPage, setRetriedFromErrorPage] = useState(false);
  const showUnauthorizedError =
    isUnauthorizedError(error) || isMemberError(error);
  const failure = passingFailureOf(error);

  const retryErroredQueries = () => {
    startTransition(async () => {
      await queryClient
        .refetchQueries({
          predicate: (query) =>
            query.state.fetchStatus === "idle" &&
            query.state.status === "error",
        })
        .catch((refetchError: unknown) => {
          analytics.captureError(refetchError, {
            fingerprintKey:
              "DefaultErrorComponent.retryErroredQueries:refetchError",
            scope: { type: "request", method: "GET", routeTemplate },
          });
        });

      if (loaderFailed) {
        // Running the failed loaders again replaces their matches, which
        // resets this boundary with the outcome.
        await router.invalidate({
          filter: (match) => match.status === "error",
        });
      } else {
        reset();
      }
      // Don't reset autoRetryCounts here. If the error
      // persists, the error boundary re-catches and the
      // counter keeps accumulating toward its limit.
      // The counter resets when another kind of error occurs
      // or when recovery succeeds (component unmounts).
    });
  };

  const retriesExhausted = useAutoRetry({
    failure,
    isRetrying: isPending,
    retry: retryErroredQueries,
  });

  // Capture exhausted network failures. Unexpected errors are captured by
  // their recovery panel so the visible support reference can be attached.
  useExternalSyncEffect(() => {
    if (showUnauthorizedError || failure !== "network") {
      return;
    }

    if (retriesExhausted) {
      reportErrorOnce(error, (caughtError) => {
        analytics.captureError(caughtError, {
          fingerprintKey: "DefaultErrorComponent:failure",
          scope: { type: "request", method: "GET", routeTemplate },
        });
      });
    }
  }, [
    error,
    analytics,
    showUnauthorizedError,
    failure,
    retriesExhausted,
    routeTemplate,
  ]);

  const t = useTranslations();

  if (actionAdmissionOutcome(error)) {
    return (
      <div className={cn("flex flex-col items-center gap-3 p-6", className)}>
        <ActionAdmissionOutcome
          disabled={isPending}
          error={error}
          onRetry={retryErroredQueries}
        />
        <Button render={<Link from="/" to="/workspaces" />} variant="outline">
          <MattersNavIcon /> {t("routeError.backToMatters")}
        </Button>
      </div>
    );
  }

  if (showUnauthorizedError) {
    return <UnauthorizedError />;
  }

  if (failure === "cancelled" && !retriesExhausted && !retriedFromErrorPage) {
    return (
      <MessagePage
        actions={
          <Button
            disabled={isPending}
            disabledReason={t("common.retrying")}
            onClick={retryErroredQueries}
          >
            {t("common.tryAgain")}
          </Button>
        }
        className={className}
        description={t("common.retrying")}
        title={t("common.loading")}
      />
    );
  }

  if (failure === "network") {
    return (
      <MessagePage
        actions={
          <Button
            disabled={isPending}
            disabledReason={t("common.retrying")}
            onClick={retryErroredQueries}
          >
            {t("common.tryAgain")}
          </Button>
        }
        className={className}
        description={
          retriesExhausted
            ? t("common.reconnectFailed")
            : t("common.reconnecting")
        }
        title={t("common.noConnection")}
      />
    );
  }

  return (
    <UnexpectedRouteError
      className={className}
      error={error}
      isPending={isPending}
      retry={() => {
        setRetriedFromErrorPage(true);
        retryErroredQueries();
      }}
    />
  );
};

type UnexpectedRouteErrorProps = {
  className?: string | undefined;
  error: unknown;
  isPending: boolean;
  retry: () => void;
};

const UnexpectedRouteError = ({
  className,
  error: routeError,
  isPending,
  retry,
}: UnexpectedRouteErrorProps) => {
  const analytics = useAnalytics();
  const routeErrorLifecycle = useRouteErrorLifecycle();
  const t = useTranslations();
  // Made once per mount on the client; held back until hydration ends, so
  // a server-rendered panel never shows a reference the client replaces.
  const [clientErrorReference] = useState(createErrorReference);
  const hydrated = useHydrated();
  const errorReference: ErrorReference | null = hydrated
    ? clientErrorReference
    : null;
  const [reportOpen, setReportOpen] = useState<boolean | null>(null);
  const recoveryStarted = useRef(false);
  const [retriedReport, setRetriedReport] = useState(false);
  const reportTrigger = useRef<HTMLButtonElement>(null);
  const authStatus = useClientAuthStatus();
  const recovery = resolveRouteErrorRecovery(routeError);
  const support = resolveRouteErrorSupport({
    deployment: env.VITE_SELFHOST ? "selfHosted" : "hosted",
    session: authStatus.status,
  });
  let description: string;
  switch (support.type) {
    case "report":
      description = t("routeError.descriptionReport");
      break;
    case "administrator":
      description = t("routeError.descriptionAdministrator");
      break;
    case "none":
      description = t("routeError.descriptionNone");
      break;
    default: {
      support satisfies never;
      panic(`Unhandled support: ${String(support)}`);
    }
  }

  useMountEffect(() => {
    if (recoveryStarted.current) {
      return;
    }
    recoveryStarted.current = true;
    routeErrorLifecycle.shown({
      error: routeError,
      recovery: recovery.type,
      reference: clientErrorReference,
    });
  });

  const handleRecovery = () => {
    if (errorReference === null) {
      return;
    }
    detached(
      recoverRouteError({
        error: routeError,
        recordRetryStarted: async (recoveryType) =>
          routeErrorLifecycle.retryStarted(errorReference, recoveryType),
        reloadPage: () => window.location.reload(),
        retryRoute: retry,
      }),
      "route-error.recover",
    );
  };

  return (
    <MessagePage
      actions={
        <>
          <Button
            disabled={errorReference === null}
            disabledReason={t("routeError.errorReferencePending")}
            loading={isPending}
            onClick={handleRecovery}
          >
            {t("common.tryAgain")}
          </Button>
          <Button render={<Link from="/" to="/workspaces" />} variant="ghost">
            {t("routeError.backToMatters")}
          </Button>
        </>
      }
      className={className}
      description={description}
      details={
        <>
          <div className="flex flex-wrap items-center justify-center gap-x-2">
            <span>{t("routeError.reference")}</span>
            <bdi className="text-foreground font-mono">
              {errorReference ?? PENDING_ERROR_REFERENCE}
            </bdi>
            <CopyControl
              disabled={errorReference === null}
              iconOnly
              label={t("routeError.copyReference")}
              size="icon-sm"
              text={errorReference ?? ""}
              variant="ghost"
            />
          </div>
          {support.type === "report" && errorReference !== null && (
            <>
              <Button
                disabled={reportOpen === true}
                disabledReason={t("routeError.reportProblem")}
                onClick={(event) => {
                  reportTrigger.current = event.currentTarget;
                  analytics.captureFeedbackDialogOpened({
                    source: "route_error",
                  });
                  setReportOpen(true);
                }}
                size="sm"
                variant="outline"
              >
                {t("routeError.reportProblem")}
              </Button>
              {reportOpen !== null && (
                <LazyPart
                  load={loadFeedback}
                  props={{
                    channel: FEEDBACK_CHANNELS.account,
                    errorReference,
                    onOpenChange: setReportOpen,
                    finalFocus: () => reportTrigger.current,
                    open: reportOpen,
                    source: "route_error" as const,
                  }}
                  failure={(retryReport) => (
                    <RecoverableErrorStatus
                      className="flex items-center gap-2 text-sm"
                      message={t("common.partLoadFailed")}
                      actions={
                        !retriedReport && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setRetriedReport(true);
                              retryReport();
                            }}
                          >
                            {t("common.retry")}
                          </Button>
                        )
                      }
                    />
                  )}
                />
              )}
            </>
          )}
        </>
      }
      headingId="route-error-title"
      headingRef={focusHeading}
      role="alert"
      title={t("routeError.title")}
    />
  );
};

const UnauthorizedError = () => {
  const t = useTranslations();
  const { mutate, isPending } = useEndedSessionSignOut();
  const signOut = useLatestCallback(mutate);

  useMountEffect(() => {
    signOut();
  });

  return (
    <MessagePage
      title={t("session.ended")}
      description={t("session.endedDescription")}
      actions={
        <Button
          disabled={isPending}
          disabledReason={t("common.signingOut")}
          onClick={() => signOut()}
        >
          {t("session.signIn")}
        </Button>
      }
    />
  );
};

export type StatusMessageProps = {
  title: string;
  description?: string;
  actionButton?: React.ReactNode;
  className?: string | undefined;
};

export const StatusMessage = ({
  title,
  description,
  actionButton,
  className,
}: StatusMessageProps) => (
  <div
    className={cn(
      "mx-auto flex h-full w-full max-w-md flex-col items-center justify-center gap-y-6 p-6 text-center",
      className,
    )}
  >
    <StellaMark className="text-muted-foreground size-10" />
    <div className="flex flex-col items-center gap-y-1.5">
      <Heading level={1} variant="title">
        {title}
      </Heading>
      {description && (
        <p className="text-muted-foreground text-sm">{description}</p>
      )}
    </div>
    {actionButton}
  </div>
);

export {
  DefaultPendingComponent,
  PENDING_STATUS_PROPS,
} from "./default-pending";

/** What was asked for is missing, inside the frame or layout around it. */
export const PageNotFound = () => (
  <InPlaceOfPage state="missing">
    <NotFoundMessage />
  </InPlaceOfPage>
);

const NotFoundMessage = () => {
  const t = useTranslations();
  useDeclineInspectorPane();

  return (
    <MessagePage
      actions={
        <Button render={<Link to="/workspaces" />}>
          {t("navigation.goToMatters")}
        </Button>
      }
      description={t("routeError.notAvailableDescription")}
      title={t("routeError.notAvailable")}
    />
  );
};

/** The same where no frame stands around it. */
export const DefaultNotFoundComponent = () => (
  <PageMain>
    <NotFoundMessage />
  </PageMain>
);
