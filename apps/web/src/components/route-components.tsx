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
import { MattersNavIcon } from "@stll/ui/matter-icon";
import { cn } from "@stll/ui/utils";

import { ActionAdmissionOutcome } from "@/components/action-admission-outcome";
import { BrowserUpdateNotice } from "@/components/browser-update-notice";
import { CopyControl } from "@/components/copy-control";
import { FEEDBACK_CHANNELS } from "@/components/feedback-dialog.logic";
import { useDeclineInspectorPane } from "@/components/inspector/route-inspector-entry";
import { MessagePage } from "@/components/message-page";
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
/** A retried loader takes the error page away until it answers. A page that
 *  stays away this long has recovered, and its next failure starts over. */
const RECOVERED_AFTER_MS = 30_000;
const PENDING_ERROR_REFERENCE = "—";
let networkRetryCount = 0;
let recoveredTimer: ReturnType<typeof setTimeout> | undefined;

type UseNetworkRetryOptions = {
  networkError: boolean;
  retry: () => void;
};

/** Drive the auto-retry lifecycle for transient network errors, and say
 *  whether every automatic retry is used up.
 *  - Resets the module-scoped counter when the error is cleared
 *    or the component stays unmounted (i.e. recovery succeeded).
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
}: UseNetworkRetryOptions): boolean => {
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

  useMountEffect(() => {
    clearTimeout(recoveredTimer);
    return () => {
      recoveredTimer = setTimeout(() => {
        networkRetryCount = 0;
      }, RECOVERED_AFTER_MS);
    };
  });

  return networkError && networkRetryCount >= AUTO_RETRY_LIMIT;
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

  const retriesExhausted = useNetworkRetry({
    networkError,
    retry: retryErroredQueries,
  });

  // Capture exhausted network failures. Unexpected errors are captured by
  // their recovery panel so the visible support reference can be attached.
  useExternalSyncEffect(() => {
    if (showUnauthorizedError || isCancelledError || !networkError) {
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
    networkError,
    isCancelledError,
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

  if (networkError) {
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
          retriesExhausted && !isPending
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
    <>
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
              <Button
                onClick={() => {
                  analytics.captureFeedbackDialogOpened({
                    source: "route_error",
                  });
                  setReportOpen(true);
                  setReportMounted(true);
                }}
                size="sm"
                variant="outline"
              >
                {t("routeError.reportProblem")}
              </Button>
            )}
          </>
        }
        headingId="route-error-title"
        headingRef={focusHeading}
        role="alert"
        title={t("routeError.title")}
      />
      {reportMounted && errorReference !== null && (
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
