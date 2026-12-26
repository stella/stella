import { createRoot } from "react-dom/client";

import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { IntlProvider } from "use-intl";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";

import { FormattingProvider } from "@/i18n/formatting-context";
import ar from "@/i18n/langs/ar.json" with { type: "json" };
import cs from "@/i18n/langs/cs.json" with { type: "json" };
import en from "@/i18n/langs/en.json" with { type: "json" };

import { CaseLawCoveragePage } from "@/routes/law/-law-coverage/coverage.page";
import {
  COVERAGE,
  CZECHIA,
  IN_PREPARATION,
  NEVER_MEASURED,
} from "@/routes/law/-law-coverage/coverage-page.fixture";

const params = new URL(location.href).searchParams;
const localeParam = params.get("locale");
const locale = localeParam === "ar" || localeParam === "cs" ? localeParam : "en";
const messages = { ar, cs, en };
const withDatedStatus = {
  ...CZECHIA,
  sources: CZECHIA.sources.map((source) =>
    source.adapterKey === NEVER_MEASURED.adapterKey
      ? {
          ...source,
          health: {
            state: "failing" as const,
            since: COVERAGE.generatedAt,
            failedAttempts: 3,
            lastSyncAt: source.lastSyncAt,
          },
        }
      : source,
  ),
};
const czechia = params.has("dated-status") ? withDatedStatus : CZECHIA;
const countryPlaceholder = {
  ...IN_PREPARATION,
  completeness: { ...IN_PREPARATION.completeness, notMeasuredSources: 0 },
  sources: [],
};
document.documentElement.lang = locale;
document.documentElement.dir = locale === "ar" ? "rtl" : "ltr";
const rootRoute = createRootRoute();
const router = createRouter({
  history: createBrowserHistory(),
  routeTree: rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/law/cases" }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/law/coverage",
      component: () => (
        <CaseLawCoveragePage
          coverage={{
            ...COVERAGE,
            countries: CASE_LAW_JURISDICTIONS.map((country) =>
              country === "CZE" ? czechia : { ...countryPlaceholder, country },
            ),
          }}
        />
      ),
    }),
  ]),
});

createRoot(document.body).render(
  // The workspace shell draws the main landmark around the page.
  <main style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
    <IntlProvider
      locale={locale}
      messages={messages[locale]}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="UTC">
        <RouterProvider router={router} />
      </FormattingProvider>
    </IntlProvider>
  </main>,
);
