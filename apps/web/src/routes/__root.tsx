import { lazy, Suspense } from "react";
import type { ReactNode } from "react";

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
import { documentBootSessionScript } from "@/boot-prefetch";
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
import "@/fonts.css";
import { preloadBootChain } from "@/boot/chain-preloads.server";
import {
  applyDocumentLanguage,
  pageDocumentLanguage,
  resolveDocumentLanguage,
} from "@/i18n/page-language";
import { loadMcpHandoff, pendingHandoffPath } from "@/lib/account/mcp-handoff";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import {
  getBrowserPresentationPrefs,
  PresentationPrefsProvider,
} from "@/lib/account/presentation-prefs/provider";
import type { AnalyticsValue } from "@/lib/analytics/provider";
import type { RouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import { RouteErrorLifecycleProvider } from "@/lib/analytics/route-error-lifecycle-context";
import { detached } from "@/lib/detached";
import {
  isPublicKnowledgeCrawlAllowed,
  isPublicKnowledgeEnabled,
} from "@/lib/knowledge/public-knowledge-launch";
import { publicToolsBasePath } from "@/lib/knowledge/public-tools-path";
import { sweepStaleRedirectRequests } from "@/lib/mcp-oauth-channel";
import { isPublicLawCrawlAllowed } from "@/lib/public-law-launch";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";
import { isPublicToolsCrawlAllowed } from "@/lib/public-tools-launch";
import { requireFreshDocument } from "@/lib/session-cache-guard";
import { documentResponsePolicyHeaders } from "@/route-response-policy";
import { AppFrameHost } from "@/routes/-app-frame-host";
import {
  APP_FRAME_SCOPE,
  matchedAppFrameScope,
} from "@/routes/-app-frame-scope";
import { requireProfessionalUseForSignedInRoute } from "@/routes/-auth-context";
import { createRootHead } from "@/routes/-root-head";
import { RootPendingComponent } from "@/routes/-root-pending";
import { StrayFileDropGuard } from "@/routes/-stray-file-drop-guard";
import {
  APP_ROOT_ID,
  TextSelectionDragGuard,
} from "@/routes/-text-selection-drag-guard";
import "@/styles/app.css";
import "@/styles/print.css";

const isDev = import.meta.env.DEV;
// The browser has no chunk table; it reads the links the server wrote.
const preloadDocumentBootChain = createIsomorphicFn().server(preloadBootChain);
const ROUTE_ID_SEPARATOR = "\n";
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
  beforeLoad: async ({ context, location }) => {
    const handoffRedirect = await loadMcpHandoff();
    if (handoffRedirect) {
      redirect({ ...handoffRedirect.options, throw: true });
      panic("TanStack Router did not throw the handoff redirect.");
    }
    await requireFreshDocument({ queryClient: context.queryClient, location });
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
    await requireProfessionalUseForSignedInRoute({
      queryClient: context.queryClient,
      location,
    });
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
        publicToolsCrawlAllowed: isPublicToolsCrawlAllowed(),
        toolsBasePath: publicToolsBasePath(),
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
    <AppProviders
      analyticsValue={appContext.analyticsValue}
      queryClient={appContext.queryClient}
    >
      <DefaultErrorComponent className="h-dvh" {...props} />
    </AppProviders>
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
  const router = useRouter();
  const nonce = router.options.ssr?.nonce;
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
  // A string, so the selection compares by value on every router update.
  const routeIdKey = useRouterState({
    select: (state) =>
      state.matches.map((match) => match.routeId).join(ROUTE_ID_SEPARATOR),
  });
  const frame = useRouterState({
    select: (state) => matchedAppFrameScope(state.matches),
  });
  preloadDocumentBootChain({
    pathname,
    nonce,
    locale: interfaceLocale,
    frame,
    routeIds: routeIdKey.split(ROUTE_ID_SEPARATOR),
    manifestRoutes: router.ssr?.manifest?.routes,
  });
  const bootSessionScript = documentBootSessionScript({
    pathname,
    acceptLanguage: interfaceLocale,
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
        className={cn(
          prefs.theme === "dark" && "dark",
          prefs.palette !== "neutral" && `palette-${prefs.palette}`,
        )}
        data-theme={prefs.theme}
        lang={lang}
        dir={dir}
        data-lang-source={langSource}
        suppressHydrationWarning
      >
        <head>
          {/* Before the blocking scripts, so the read leaves at once. */}
          {bootSessionScript === undefined ? null : (
            <script nonce={nonce} {...bootSessionScript} />
          )}
          <HeadContent />

          <script nonce={nonce} src="/handoff-init.js" />
          <script nonce={nonce} src="/prepaint-init.js" />
        </head>
        <body>
          <RouteErrorLifecycleProvider controller={routeErrorLifecycle}>
            <RouteProviderScopeBoundary>
              <PresentationPrefsProvider initialPrefs={prefs}>
                {children}
              </PresentationPrefsProvider>
            </RouteProviderScopeBoundary>
          </RouteErrorLifecycleProvider>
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
