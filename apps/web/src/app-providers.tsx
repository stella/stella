import { useRef } from "react";
import type { PropsWithChildren } from "react";

import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect } from "@stll/ui/effects";
import { ToastProvider } from "@stll/ui/toast";

import { WebReaderPresentationProvider } from "@/components/legal-reader/web-reader-presentation";
import { PendingCacheScope } from "@/components/pending-cache";
import { ThemeProvider } from "@/components/theme-provider";
import { WebHangRecoveryNotice } from "@/components/web-hang-recovery-notice";
import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import { selectLoadedLang, useI18nStore } from "@/i18n/i18n-store";
import { I18nProvider } from "@/i18n/provider";
import { NO_FRAME_HINTS } from "@/lib/account/presentation-prefs/preferences";
import {
  getBrowserPresentationPrefs,
  writeBrowserPresentationPrefs,
} from "@/lib/account/presentation-prefs/provider";
import { AnalyticsProvider } from "@/lib/analytics/analytics-provider";
import { useAnalytics } from "@/lib/analytics/provider";
import type { AnalyticsValue } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

const LocaleHeadSync = () => {
  const locale = useI18nStore(selectLoadedLang);
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const onPublicSsrPath = isPublicSsrPath(pathname);

  // Head content (the document title) renders outside this provider and
  // only re-evaluates on router invalidation; refresh it when a new
  // locale finishes loading post-hydration so the title localizes
  // without a navigation. Ref-guarded to locale CHANGES so the initial
  // mount does not re-run route loaders.
  const router = useRouter();
  const previousLocaleRef = useRef(locale);
  useExternalSyncEffect(() => {
    if (!onPublicSsrPath || previousLocaleRef.current === locale) {
      return;
    }
    previousLocaleRef.current = locale;
    detached(router.invalidate(), "app-providers.locale-change");
  }, [router, locale, onPublicSsrPath]);

  return null;
};

const AnalyticsAuthIdentity = () => {
  const analytics = useAnalytics();
  const authStatus = useClientAuthStatus();

  useExternalSyncEffect(() => {
    switch (authStatus.status) {
      // An unknown session keeps whatever identity analytics already holds.
      case "checking":
      case "unavailable":
        return;
      case "anonymous":
        analytics.reset({ onlyIfIdentified: true });
        return;
      case "authenticated":
        analytics.identifyUser({
          id: authStatus.user.id,
          activeOrganizationId: authStatus.user.activeOrganizationId,
        });
        return;
      default:
        authStatus satisfies never;
        panic(`Unhandled session status: ${String(authStatus)}`);
    }
  }, [analytics, authStatus]);

  return null;
};

/** Keeps the public pages' first paint on the side of the last answer. */
const AudienceHintSync = () => {
  const { status } = useClientAuthStatus();

  useExternalSyncEffect(() => {
    // A session still being read, or one that could not be, says nothing.
    if (status !== "authenticated" && status !== "anonymous") {
      return;
    }
    const audienceHint = status === "authenticated" ? "member" : "visitor";
    if (getBrowserPresentationPrefs().audienceHint === audienceHint) {
      return;
    }
    detached(
      writeBrowserPresentationPrefs({
        audienceHint,
        // Signed out: nothing of the member's frame stays.
        ...(status === "anonymous" && NO_FRAME_HINTS),
      }),
      "app-providers.write-audience-hint",
    );
  }, [status]);

  return null;
};

/** Names every toast's close button in the reader's language. */
const TranslatedToastProvider = ({ children }: PropsWithChildren) => {
  const t = useTranslations();
  return (
    <ToastProvider closeLabel={t("common.closeNotification")}>
      {children}
    </ToastProvider>
  );
};

export const AppProviders = ({
  analyticsValue,
  children,
  queryClient,
}: PropsWithChildren<{
  analyticsValue: AnalyticsValue;
  queryClient: QueryClient;
}>) => (
  <QueryClientProvider client={queryClient}>
    <PendingCacheScope client={queryClient}>
      <AnalyticsProvider value={analyticsValue}>
        <AnalyticsAuthIdentity />
        <AudienceHintSync />
        <I18nProvider>
          <LocaleHeadSync />
          <ThemeProvider>
            <TranslatedToastProvider>
              <WebHangRecoveryNotice />
              <WebReaderPresentationProvider>
                {children}
              </WebReaderPresentationProvider>
            </TranslatedToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </AnalyticsProvider>
    </PendingCacheScope>
  </QueryClientProvider>
);
