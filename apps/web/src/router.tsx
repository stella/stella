import { createRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";

import { installDocxDocumentCacheInvalidation } from "@/components/docx/docx-document-cache";
import { followOpenedDocument } from "@/components/inspector/opened-document";
import { resolvedRouteIdsStore } from "@/components/inspector/resolved-route-ids";
import {
  DefaultErrorComponent,
  DefaultNotFoundComponent,
  DefaultPendingComponent,
} from "@/components/route-components";
import { askBeforeLosingWaitingChange } from "@/hooks/asked-on-close";
import { installOpenWorkFlag } from "@/hooks/open-work-flag";
import { isTypedTextHeld } from "@/hooks/typed-text";
import {
  documentPresentationSnapshot,
  restoreHydratedDocumentPresentation,
} from "@/i18n/document-presentation";
import {
  openDocument,
  reloadDocument,
  startDocument,
} from "@/lib/account/document-load";
import { installUserScopedStorage } from "@/lib/account/install-user-scoped-storage";
import {
  endPageHoldOnNavigation,
  installPageDocument,
} from "@/lib/account/page-document-install";
import { isPageStoring } from "@/lib/account/page-work";
import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { readRequestPresentationPrefs } from "@/lib/account/presentation-prefs/server";
import { installSessionChangeListener } from "@/lib/account/session-change-listener";
import {
  endSessionPage,
  listenForSessionDocumentRestore,
} from "@/lib/account/session-document";
import { listenForSessionChange } from "@/lib/account/session-signal";
import { createAnalyticsValue } from "@/lib/analytics/provider";
import {
  createRouteCatchHandler,
  createRouteErrorLifecycleController,
  resolveCaughtRouteTemplate,
} from "@/lib/analytics/route-error-lifecycle";
import { createRouteNavigationTiming } from "@/lib/analytics/route-navigation-timing";
import { getWebHangDetector } from "@/lib/analytics/web-hang/web-hang-detector";
import { detached } from "@/lib/detached";
import { installPageHeldNotice } from "@/lib/errors/page-held-install";
import { installSessionExpiredNotice } from "@/lib/errors/session-expired-install";
import { setUserErrorRouteTemplate } from "@/lib/errors/user-toast";
import {
  holdReloadWhileSaving,
  resumeHeldUpdateOnNavigation,
} from "@/lib/preload-error-recovery";
import { createAppQueryClient } from "@/lib/react-query";
import { isAuthFlowPathname } from "@/lib/redirect";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import { installTableStoreReconcile } from "@/lib/workspaces/table-store";
import { parseRouteSearch, stringifyRouteSearch } from "@/route-search-params";
import { WEB_ROUTE_TEMPLATES } from "@/route-templates.gen";
import { loadHydratingFrame } from "@/routes/-knowledge-public-frame.lazy";
import { routeTree } from "@/routeTree.gen";
import { getRequestSsrOptions } from "@/security/ssr-options";
import { requestDehydrationPredicate } from "@/ssr-dehydration";

// The one owner of the generated route tree; tests read it through here.
export { routeTree };

export function getRouter() {
  const analyticsValue = createAnalyticsValue(WEB_ROUTE_TEMPLATES);
  const routeErrorLifecycle = createRouteErrorLifecycleController(
    analyticsValue.analytics,
  );
  const queryClient = createAppQueryClient();
  installDocxDocumentCacheInvalidation(queryClient);
  installTableStoreReconcile(queryClient);
  const isAuthFlowPage = () => isAuthFlowPathname(window.location.pathname);
  installSessionCacheGuard(queryClient, {
    isAuthFlowPage,
    reloadDocument,
    reloadDocumentAt: startDocument,
  });
  if (typeof window !== "undefined") {
    holdReloadWhileSaving(
      () => queryClient.isMutating() > 0 || isPageStoring(),
    );
    installOpenWorkFlag(queryClient);
    askBeforeLosingWaitingChange(queryClient);
    installSessionExpiredNotice(queryClient);
    installPageDocument(queryClient, {
      authFlowStep: () => (isAuthFlowPage() ? window.location.pathname : null),
      isTypedTextHeld,
      openDocument,
    });
    installPageHeldNotice(queryClient);
    installUserScopedStorage(queryClient);
    installSessionChangeListener(queryClient, {
      listen: listenForSessionChange,
      onRestore: listenForSessionDocumentRestore,
      isHidden: () => document.visibilityState === "hidden",
      onVisible: (listener) => {
        const onChange = () => {
          if (document.visibilityState === "visible") {
            listener();
          }
        };
        document.addEventListener("visibilitychange", onChange);
        return () => {
          document.removeEventListener("visibilitychange", onChange);
        };
      },
      endPage: endSessionPage,
      reloadDocument,
    });
  }
  let readCaughtRouteTemplate = () => "unknown";

  const router = createRouter({
    routeTree,
    dehydrate: () =>
      documentPresentationSnapshot(readRequestPresentationPrefs()),
    hydrate: async (snapshot) => {
      await restoreHydratedDocumentPresentation(snapshot);
      // A member page's root does not load on the server, so its document is
      // painted from the router's context; the hydrating matches take the
      // same snapshot, before any match is built.
      router.options.context.presentationPrefs = snapshot.prefs;
      const [hydratingRoutes] = router.getMatchedRoutes(
        router.latestLocation.pathname,
      );
      await loadHydratingFrame(hydratingRoutes);
    },
    defaultPreload: "intent",
    // A scalar param reaches its schema as the URL's text, never as a number
    // or a boolean the default guessed from it.
    parseSearch: parseRouteSearch,
    stringifySearch: stringifyRouteSearch,
    context: {
      analyticsValue,
      queryClient,
      routeErrorLifecycle,
      // The request's presentation on the server: a page whose root does not
      // load there (every member page) still paints the member's theme,
      // direction and frame. The browser takes the dehydrated snapshot of the
      // same cookie in `hydrate`.
      presentationPrefs: import.meta.env.SSR
        ? readRequestPresentationPrefs()
        : defaultPresentationPrefs,
    },
    defaultOnCatch: createRouteCatchHandler(routeErrorLifecycle, () =>
      readCaughtRouteTemplate(),
    ),
    // Keep browser scroll restoration after hydration, but avoid rendering
    // TanStack's restoration sibling during server streaming for client-only
    // top-level routes.
    scrollRestoration: !import.meta.env.SSR,
    defaultNotFoundComponent: DefaultNotFoundComponent,
    defaultErrorComponent: DefaultErrorComponent,
    defaultPendingComponent: DefaultPendingComponent,
    // Don't flash the pending spinner on fast navigations. Routes
    // that resolve in under 500ms never show a loading state; when
    // the spinner does appear, keep it visible for at least 300ms
    // to avoid flicker when the loader completes just after the
    // threshold.
    defaultPendingMs: 500,
    defaultPendingMinMs: 300,
    ssr: getRequestSsrOptions(),
  });
  if (typeof window !== "undefined") {
    const keepPage = async () => {
      const check = await import("@/lib/account/page-leave-check");
      check.keepPageOnceSignedOut(router.history, queryClient);
      check.askAgainAfterWait(router, queryClient);
    };
    detached(keepPage(), "router.keep-page");
    endPageHoldOnNavigation(router);
  }
  const routeTemplates = new Set<string>(WEB_ROUTE_TEMPLATES);
  const routeNavigationTiming = import.meta.env.SSR
    ? undefined
    : createRouteNavigationTiming({
        analytics: analyticsValue.analytics,
        routeTemplates,
      });
  getWebHangDetector()?.attach({
    analytics: analyticsValue.analytics,
    routeTemplates,
  });
  readCaughtRouteTemplate = () => {
    routeNavigationTiming?.cancel();
    return resolveCaughtRouteTemplate(router.state.matches);
  };

  if (typeof window !== "undefined") {
    followOpenedDocument(router);
    resumeHeldUpdateOnNavigation(router);
  }

  let hasResolvedInitialRoute = false;
  if (routeNavigationTiming !== undefined) {
    router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
      if (hasResolvedInitialRoute && pathChanged) {
        routeNavigationTiming.start();
      }
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          routeNavigationTiming.cancel();
        }
      });
    }
  }

  router.subscribe("onResolved", () => {
    resolvedRouteIdsStore.setState({
      routeIds: new Set(router.state.matches.map(({ routeId }) => routeId)),
    });
    // Report the matched route template (e.g. `/workspaces/$workspaceId`),
    // not the resolved pathname. Templates aggregate into a small, stable
    // set of routes; resolved paths embed per-resource ids that fragment
    // every navigation into a unique path and defeat page-view grouping.
    const path = router.state.matches.at(-1)?.fullPath;
    if (path === undefined) {
      return;
    }
    getWebHangDetector()?.routeReady(path);
    routeErrorLifecycle.routeResolved(path);
    setUserErrorRouteTemplate(path);
    analyticsValue.analytics.capturePageViewed({ path });
    if (hasResolvedInitialRoute) {
      routeNavigationTiming?.resolved(path);
    } else {
      hasResolvedInitialRoute = true;
    }
  });

  setupRouterSsrQueryIntegration({
    router,
    queryClient,
    wrapQueryClient: false,
    ...(import.meta.env.SSR
      ? {
          // Per request: an anonymous render ships a bounded amount of state.
          dehydrateOptions: {
            shouldDehydrateQuery: requestDehydrationPredicate(),
          },
        }
      : {}),
  });

  return router;
}

declare module "@tanstack/react-router" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- module augmentation requires interface for declaration merging
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
