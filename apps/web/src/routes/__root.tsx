import { lazy, Suspense } from "react";
import type { ComponentProps, ReactNode } from "react";

import type { QueryClient } from "@tanstack/react-query";
import {
  ClientOnly,
  createRootRouteWithContext,
  type ErrorComponentProps,
  HeadContent,
  Outlet,
  redirect,
  Scripts,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { panic } from "better-result";

import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { cn } from "@stll/ui/utils";

import { AppProviders } from "@/app-providers";
import {
  BROWSER_SYNTAX_PROBE_SCRIPT,
  browserGateScript,
} from "@/boot/browser-gate.gen";
import {
  EARLY_CLICK_SCRIPT,
  replayEarlyClick,
} from "@/boot/early-click-replay";
import { documentBootSessionPlaceholder } from "@/boot/session-read-attributes";
import { documentBootSessionScript } from "@/boot/session-read-script";
import { ApiVersionMismatchProvider } from "@/components/api-version-mismatch-refresh";
import {
  DefaultErrorComponent,
  DefaultNotFoundComponent,
} from "@/components/route-components";
import { RouteProviderScopeBoundary } from "@/components/route-provider-scope/route-provider-scope";
import { ClientDocumentPresentationBoot } from "@/i18n/client-document-presentation-boot";
import {
  documentPresentationSnapshot,
  loadDocumentPresentation,
} from "@/i18n/document-presentation";
import {
  applyClientDocumentLocale,
  getLangDir,
  loadLocaleMessages,
  RenderedI18nStoreProvider,
  selectReadyCatalog,
  useI18nStore,
} from "@/i18n/i18n-store";
import { markBooted } from "@/lib/browser-support/boot-watchdog";
import { OpenWorkQuestionHost } from "@/routes/-open-work-question-host";
import { PreviousDocumentNotice } from "@/routes/-previous-document-notice";
import "@/fonts.css";
import { BootChainLinks } from "@/boot/chain-preloads.server";
import {
  applyDocumentLanguage,
  pageDocumentLanguage,
  resolveDocumentLanguage,
} from "@/i18n/page-language";
import { loadMcpHandoff, pendingHandoffPath } from "@/lib/account/mcp-handoff";
import { sweepStaleRedirectRequests } from "@/lib/account/mcp-oauth-redirect-storage";
import { claimPageForSession } from "@/lib/account/page-document-install";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import {
  getBrowserPresentationPrefs,
  PresentationPrefsProvider,
} from "@/lib/account/presentation-prefs/provider";
import { waitForAnswer } from "@/lib/account/step-wait";
import type { AnalyticsValue } from "@/lib/analytics/provider";
import type { RouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import { RouteErrorLifecycleProvider } from "@/lib/analytics/route-error-lifecycle-context";
import { detached } from "@/lib/detached";
import {
  isPublicKnowledgeCrawlAllowed,
  isPublicKnowledgeEnabled,
} from "@/lib/knowledge/public-knowledge-launch";
import { isPublicLawCrawlAllowed } from "@/lib/public-law-launch";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";
import { requireFreshDocument } from "@/lib/session-cache-guard";
import { documentResponsePolicyHeaders } from "@/route-response-policy";
import { AppFrameHost } from "@/routes/-app-frame-host";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import { requireProfessionalUseForSignedInRoute } from "@/routes/-auth-context";
import { HydrationMatchesProvider } from "@/routes/-hydration-matches";
import { RootErrorFloor, RootErrorFloorHost } from "@/routes/-root-error-floor";
import { createRootHead } from "@/routes/-root-head";
import { RootPendingComponent } from "@/routes/-root-pending";
import { runsSignedInGuard } from "@/routes/-signed-in-guard-routes";
import { StrayFileDropGuard } from "@/routes/-stray-file-drop-guard";
import {
  APP_ROOT_ID,
  TextSelectionDragGuard,
} from "@/routes/-text-selection-drag-guard";
import "@/styles/app.css";
import "@/styles/print.css";

const isDev = import.meta.env.DEV;
// The browser has no chunk table; it reads the links the server wrote.
// The client renders no links: the server's are hoisted into the head.
const documentBootChainLinks = createIsomorphicFn().server(
  (props: ComponentProps<typeof BootChainLinks>) => (
    <BootChainLinks {...props} />
  ),
);
const DevRoot = isDev
  ? lazy(async () => await import("@/components/dev-root"))
  : null;

export const Route = createRootRouteWithContext<{
  analyticsValue: AnalyticsValue;
  queryClient: QueryClient;
  presentationPrefs: PresentationPrefs;
  routeErrorLifecycle: RouteErrorLifecycleController;
}>()({
  staticData: { appFrame: APP_FRAME_SCOPE.none },
  ssr: ({ location: routeLocation }) => isPublicSsrPath(routeLocation.pathname),
  beforeLoad: async ({
    abortController,
    context,
    location,
    matches,
    preload,
  }) => {
    const handoffRedirect = await loadMcpHandoff();
    if (handoffRedirect) {
      redirect({ ...handoffRedirect.options, throw: true });
      panic("TanStack Router did not throw the handoff redirect.");
    }
    if (!preload) {
      await requireFreshDocument({
        queryClient: context.queryClient,
        location,
      });
    }
    // Public SSR has no browser session. Caching its anonymous response would
    // keep signed-in member actions hidden after hydration.
    if (import.meta.env.SSR) {
      return {
        presentationPrefs: await loadDocumentPresentation(context.queryClient),
      };
    }
    // Development fixtures supply their own auth providers without an API.
    // They render in the document's locale, which hydration restores with
    // every catalog domain; a client that has not loaded one yet loads it
    // here, and a failed load throws to the root error view instead of
    // leaving the fixtures on the shell.
    if (isDev && location.pathname === "/dev") {
      const presentationPrefs = getBrowserPresentationPrefs();
      if (selectReadyCatalog(useI18nStore.getState()) === null) {
        const { locale } = documentPresentationSnapshot(presentationPrefs);
        applyClientDocumentLocale({
          locale,
          messages: await loadLocaleMessages(locale),
          prefs: presentationPrefs,
        });
      }
      return { presentationPrefs };
    }
    claimPageForSession(context.queryClient);
    await waitForAnswer(
      async () =>
        await requireProfessionalUseForSignedInRoute({
          queryClient: context.queryClient,
          location,
          entersSignedInFrame: matches.some((match) =>
            runsSignedInGuard(match.routeId),
          ),
        }),
      preload ? undefined : abortController.signal,
    );
    return {
      presentationPrefs: await loadDocumentPresentation(context.queryClient),
    };
  },
  shellComponent: RootDocument,
  component: RootComponent,
  // Document head management via route `head` option.
  // https://tanstack.com/router/latest/docs/framework/react/guide/document-head-management
  head: () => createRootHead(isPublicKnowledgeEnabled()),
  headers: ({ matches }) =>
    documentResponsePolicyHeaders({
      match: matches.at(-1),
      crawl: {
        publicKnowledgeCrawlAllowed: isPublicKnowledgeCrawlAllowed(),
        publicLawCrawlAllowed: isPublicLawCrawlAllowed(),
      },
    }),
  pendingComponent: RootPendingComponent,
  errorComponent: RootErrorComponent,
  notFoundComponent: RootNotFoundComponent,
});

function RootNotFoundComponent() {
  const appContext = Route.useRouteContext({
    select: (context) => ({
      analyticsValue: context.analyticsValue,
      queryClient: context.queryClient,
    }),
  });

  return (
    <AppProviders
      analyticsValue={appContext.analyticsValue}
      queryClient={appContext.queryClient}
    >
      <DefaultNotFoundComponent />
    </AppProviders>
  );
}

function RootErrorComponent(props: ErrorComponentProps) {
  const appContext = Route.useRouteContext({
    select: (context) => ({
      analyticsValue: context.analyticsValue,
      queryClient: context.queryClient,
    }),
  });

  return (
    <RootErrorFloor error={props.error}>
      <AppProviders
        analyticsValue={appContext.analyticsValue}
        queryClient={appContext.queryClient}
      >
        <DefaultErrorComponent className="h-dvh" {...props} />
      </AppProviders>
    </RootErrorFloor>
  );
}

function RootComponent() {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const navigate = useNavigate();
  const router = useRouter();
  // Public documents reuse server route context during hydration. Re-enter
  // the browser guard after mounting so redirects stay in the router boundary.
  useMountEffect(() => {
    sweepStaleRedirectRequests();
    const href = pendingHandoffPath();
    if (href) {
      detached(
        navigate({
          href,
          replace: true,
        }),
        "mcp-handoff.route-entry",
      );
      return;
    }
    if (isPublicSsrPath(router.state.location.pathname)) {
      detached(
        navigate({
          href: router.state.location.publicHref,
          replace: true,
          resetScroll: false,
        }),
        "professional-use.route-entry",
      );
    }
  });
  const { analyticsValue, queryClient } = Route.useRouteContext({
    select: (context) => ({
      analyticsValue: context.analyticsValue,
      queryClient: context.queryClient,
    }),
  });

  return (
    <AppProviders analyticsValue={analyticsValue} queryClient={queryClient}>
      {!(isDev && pathname === "/dev") && (
        <ClientDocumentPresentationBoot queryClient={queryClient} />
      )}
      <RootApp />
    </AppProviders>
  );
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  const nonce = useRouter().options.ssr?.nonce;
  const routeErrorLifecycle = Route.useRouteContext({
    select: (context) => context.routeErrorLifecycle,
  });
  const prefs = Route.useRouteContext({
    select: (context) => context.presentationPrefs,
  });
  const readyCatalog = useI18nStore(selectReadyCatalog);
  // A member page's root does not load on the server, so no locale is
  // rendered there; its document takes the presentation's locale, the one
  // the browser restores before it hydrates.
  const interfaceLocale =
    readyCatalog === null
      ? documentPresentationSnapshot(prefs).locale
      : readyCatalog.lang;
  const documentLanguage = useRouterState({
    select: (state) => pageDocumentLanguage(state.matches),
  });
  const { lang, source: langSource } = resolveDocumentLanguage({
    documentLanguage,
    interfaceLocale,
  });
  const dir = getLangDir(interfaceLocale);
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const bootSessionScript = import.meta.env.SSR
    ? documentBootSessionScript({
        pathname,
        acceptLanguage: interfaceLocale,
      })
    : documentBootSessionPlaceholder({
        pathname,
        acceptLanguage: interfaceLocale,
      });
  // Hydrated: the boot gate's watchdog stands down. Errors from here on are
  // the route error boundary's. Replay a captured disclosure click if any.
  useMountEffect(() => {
    markBooted();
    replayEarlyClick();
  });

  // Synchronize later language changes and navigations with the document.
  const catalogReady = readyCatalog !== null;
  useExternalSyncEffect(() => {
    if (!catalogReady) {
      return;
    }
    applyDocumentLanguage({ dir, lang });
  }, [catalogReady, dir, lang]);

  // The system colour scheme alone depends on browser media queries.
  return (
    <RenderedI18nStoreProvider>
      <html
        className={cn(prefs.theme === "dark" && "dark")}
        data-theme={prefs.theme}
        lang={lang}
        dir={dir}
        data-lang-source={langSource}
        suppressHydrationWarning
      >
        <head>
          {/* Before any script, so the gate's text decodes as UTF-8. */}
          <meta charSet="utf-8" />
          {/* Next: in a browser too old for the app the gate stops the page
              and says what to do before anything else loads; it then watches
              the boot. Public pages keep their content and get a banner.
              Both are inline, so they cost the session read below no network
              time. Server only: the client bundle never carries their text,
              and hydration keeps the server's. */}
          <script
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{
              // safe-html: generated at build time from source constants.
              __html: import.meta.env.SSR ? BROWSER_SYNTAX_PROBE_SCRIPT : "",
            }}
          />
          <script
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{
              // safe-html: generated from source constants and escaped catalogs.
              __html: import.meta.env.SSR
                ? browserGateScript(
                    interfaceLocale,
                    isPublicSsrPath(pathname) ? "banner" : "page",
                  )
                : "",
            }}
          />
          {/* Before the blocking scripts, so the read leaves at once. */}
          {bootSessionScript === undefined ? null : (
            <script
              nonce={nonce}
              suppressHydrationWarning
              {...bootSessionScript}
            />
          )}
          {isPublicSsrPath(pathname) ? (
            <script
              nonce={nonce}
              suppressHydrationWarning
              dangerouslySetInnerHTML={{
                // safe-html: a source file's own bytes, imported raw at build time.
                __html: import.meta.env.SSR ? EARLY_CLICK_SCRIPT : "",
              }}
            />
          ) : null}
          <HeadContent />
          {documentBootChainLinks({ nonce, locale: interfaceLocale }) ?? null}

          <script nonce={nonce} src="/handoff-init.js" />
          <script nonce={nonce} src="/prepaint-init.js" />
        </head>
        <body>
          <RootErrorFloorHost>
            <RouteErrorLifecycleProvider controller={routeErrorLifecycle}>
              <RouteProviderScopeBoundary>
                <PresentationPrefsProvider initialPrefs={prefs}>
                  <HydrationMatchesProvider>
                    {children}
                  </HydrationMatchesProvider>
                </PresentationPrefsProvider>
              </RouteProviderScopeBoundary>
            </RouteErrorLifecycleProvider>
          </RootErrorFloorHost>
          <Scripts />
        </body>
      </html>
    </RenderedI18nStoreProvider>
  );
}

function RootApp() {
  return (
    <div className="flex h-dvh w-full flex-col" id={APP_ROOT_ID}>
      <ApiVersionMismatchProvider>
        <AppFrameHost>
          <Outlet />
        </AppFrameHost>
        <OpenWorkQuestionHost />
        <PreviousDocumentNotice />
        <StrayFileDropGuard />
        <TextSelectionDragGuard />
        {DevRoot ? (
          <ClientOnly>
            <Suspense fallback={null}>
              <DevRoot />
            </Suspense>
          </ClientOnly>
        ) : null}
      </ApiVersionMismatchProvider>
    </div>
  );
}
