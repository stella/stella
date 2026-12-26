import { lazy, Suspense, useRef, useState, useTransition } from "react";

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
import { MegaphoneIcon, RefreshCcwIcon } from "@stll/ui/icons";
import { MattersNavIcon } from "@stll/ui/matter-icon";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { ActionAdmissionOutcome } from "@/components/action-admission-outcome";
import { BrowserUpdateNotice } from "@/components/browser-update-notice";
import { CopyControl } from "@/components/copy-control";
import { FEEDBACK_CHANNELS } from "@/components/feedback-dialog.logic";
import { InPlaceOfPage, PageMain } from "@/components/page-main";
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
const FeedbackDialog = lazy(async () => {
  const module = await import("@/components/feedback-dialog");
  return { default: module.FeedbackDialog };
});

type DefaultErrorComponentProps = ErrorComponentProps & {
  className?: string;
};

/** Max number of automatic recovery attempts before
 *  falling back to the manual "Try again" button.
 *  Module-scoped so the counter survives error boundary
 *  remounts (which re-create the component instance). */
const AUTO_RETRY_LIMIT = 5;
const AUTO_RETRY_DELAY_MS = 3000;
const PENDING_ERROR_REFERENCE = "—";
let networkRetryCount = 0;

type UseNetworkRetryOptions = {
  networkError: boolean;
  retry: () => void;
};

type UseNetworkRetryResult = {
  isAutoRetrying: boolean;
  retriesExhausted: boolean;
};

/** Drive the auto-retry lifecycle for transient network errors.
 *  - Resets the module-scoped counter when the error is cleared
 *    or the component unmounts (i.e. recovery succeeded).
 *  - Schedules a single delayed retry per render where the error
 *    is still network-shaped and the counter is below the limit.
 *  - Cleans up the pending timer on unmount or when the network
 *    flag flips, so a stale retry never fires after recovery.
 *  A retry is pending exactly while the error is network-shaped and the
 *  counter is below the limit, so that is read off the counter at render
 *  rather than kept as state the effect writes. */
const useNetworkRetry = ({
  networkError,
  retry,
}: UseNetworkRetryOptions): UseNetworkRetryResult => {
  useExternalSyncEffect(() => {
    if (!networkError) {
      networkRetryCount = 0;
      return undefined;
    }

    if (networkRetryCount >= AUTO_RETRY_LIMIT) {
      return undefined;
    }

    networkRetryCount += 1;
    const timer = setTimeout(retry, AUTO_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [networkError, retry]);

  useMountEffect(() => () => {
    networkRetryCount = 0;
  });

  const retriesExhausted =
    networkError && networkRetryCount >= AUTO_RETRY_LIMIT;
  return {
    isAutoRetrying: networkError && !retriesExhausted,
    retriesExhausted,
  };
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
  const isCancelledError = error instanceof CancelledError;
  const showUnauthorizedError =
    isUnauthorizedError(error) || isMemberError(error);
  const networkError = isNetworkError(error);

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
      // Don't reset networkRetryCount here. If the error
      // persists, the error boundary re-catches and the
      // counter keeps accumulating toward AUTO_RETRY_LIMIT.
      // The counter resets when a non-network error occurs
      // or when recovery succeeds (component unmounts).
    });
  };

  const { isAutoRetrying, retriesExhausted: retriesAtLimit } = useNetworkRetry({
    networkError,
    retry: retryErroredQueries,
  });

  // Capture exhausted network failures. Unexpected errors are captured by
  // their recovery panel so the visible support reference can be attached.
  useExternalSyncEffect(() => {
    if (showUnauthorizedError || isCancelledError || !networkError) {
      return;
    }

    if (retriesAtLimit) {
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
    networkError,
    isCancelledError,
    retriesAtLimit,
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

  // Network error: show "Connection lost" with reconnecting
  // indicator instead of generic "Something went wrong".
  if (networkError) {
    const retriesExhausted = retriesAtLimit && !isPending;

    return (
      <StatusMessage
        actionButton={
          <Button
            disabled={isPending}
            disabledReason={t("common.retrying")}
            onClick={retryErroredQueries}
          >
            <RefreshCcwIcon /> {t("common.tryAgain")}
          </Button>
        }
        className={className}
        description={
          !retriesExhausted && (isAutoRetrying || isPending)
            ? t("common.reconnecting")
            : t("common.connectionLostDescription")
        }
        title={t("common.connectionLost")}
      />
    );
  }

  return (
    <UnexpectedRouteError
      className={className}
      error={error}
      isPending={isPending}
      retry={retryErroredQueries}
    />
  );
};

type UnexpectedRouteErrorProps = {
  className?: string | undefined;
  error: unknown;
  isPending: boolean;
  retry: () => void;
};

const focusHeading = (heading: HTMLHeadingElement | null) => {
  heading?.focus();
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
  const [reportOpen, setReportOpen] = useState(false);
  const recoveryStarted = useRef(false);
  // Mounted on first use so the form chunk is never fetched for an error
  // nobody reports, then kept for the exit transition.
  const [reportMounted, setReportMounted] = useState(false);
  const authStatus = useClientAuthStatus();
  const visibleErrorReference = errorReference ?? PENDING_ERROR_REFERENCE;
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
    <div
      className={cn(
        "error-gradient flex h-full w-full items-center overflow-auto px-6 py-10 sm:px-10",
        className,
      )}
    >
      <style>{`
        .error-gradient {
          background: linear-gradient(
            to bottom,
            var(--background) 40%,
            var(--error-gradient-end)
          );
        }
      `}</style>
      <section
        aria-labelledby="route-error-title"
        className="mx-auto flex w-full max-w-xl flex-col gap-6"
        role="alert"
      >
        <div className="flex flex-col gap-2">
          <Heading
            level={1}
            variant="title"
            id="route-error-title"
            ref={focusHeading}
            tabIndex={-1}
          >
            {t("routeError.title")}
          </Heading>
          <p className="text-muted-foreground max-w-lg text-sm leading-6 text-pretty">
            {description}
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            disabled={errorReference === null}
            disabledReason={t("routeError.errorReferencePending")}
            loading={isPending}
            onClick={handleRecovery}
          >
            <RefreshCcwIcon /> {t("common.tryAgain")}
          </Button>
          <Button render={<Link from="/" to="/workspaces" />} variant="outline">
            <MattersNavIcon /> {t("routeError.backToMatters")}
          </Button>
          {support.type === "report" && errorReference !== null && (
            <>
              <Button
                onClick={() => {
                  analytics.captureFeedbackDialogOpened({
                    source: "route_error",
                  });
                  setReportOpen(true);
                  setReportMounted(true);
                }}
                variant="ghost"
              >
                <MegaphoneIcon /> {t("routeError.reportProblem")}
              </Button>
              {reportMounted && (
                <Suspense fallback={null}>
                  <FeedbackDialog
                    // `report` support is offered to signed-in members only.
                    channel={FEEDBACK_CHANNELS.account}
                    errorReference={errorReference}
                    onOpenChange={setReportOpen}
                    open={reportOpen}
                    source="route_error"
                  />
                </Suspense>
              )}
            </>
          )}
        </div>

        <div className="border-border bg-muted/40 flex items-center justify-between gap-3 rounded-xl border p-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-muted-foreground text-xs">
              {t("routeError.reference")}
            </span>
            <TruncatedText
              className="text-foreground font-mono text-sm"
              render={<bdi />}
            >
              {visibleErrorReference}
            </TruncatedText>
          </div>
          <CopyControl
            disabled={errorReference === null}
            iconClassName="size-4"
            iconOnly
            label={t("routeError.copyReference")}
            size="icon"
            text={errorReference ?? ""}
            variant="ghost"
          />
        </div>
      </section>
    </div>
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
    <StatusMessage
      title={t("errors.api.unauthorized")}
      actionButton={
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

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <section className="flex max-w-md flex-col items-center gap-4 text-center">
        <Heading level={1} variant="title">
          {t("errors.api.notFound")}
        </Heading>
        <Button render={<Link to="/workspaces" />} variant="outline">
          {t("navigation.goToMatters")}
        </Button>
      </section>
    </div>
  );
};

/** The same where no frame stands around it. */
export const DefaultNotFoundComponent = () => (
  <PageMain>
    <NotFoundMessage />
  </PageMain>
);
