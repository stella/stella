import type {
  APIRequestContext,
  Browser,
  BrowserContext,
  Page,
  Request,
} from "@playwright/test";
import { expect, request as apiRequestFactory } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import {
  INSPECTOR_STORAGE,
  inspectorStorageBaseKey,
  ownerStorageKey,
} from "@stll/api-contract/browser-storage";
import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@stll/api-contract/organization-create";
import { Temporal } from "@stll/time";

import { partitionRoundRobin } from "../execution-profile";
import { apiDelete, apiGet, apiPut, E2E_API_ORIGIN } from "../helpers/api";
import { LOADED_MAIN, ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import { findChromeDividerProblems } from "../helpers/chrome-divider";
import { installContentSecurityPolicyCollector } from "../helpers/content-security-policy";
import { findControlsOverText } from "../helpers/control-over-text";
import {
  CORRESPONDENCE_SMOKE_SUBJECT,
  createTestCorrespondence,
} from "../helpers/correspondence";
import {
  E2E_CLEANUP_TARGET_TYPE,
  registerDeferredE2eCleanup,
} from "../helpers/deferred-cleanup";
import { createUploadedDocumentRoute } from "../helpers/document";
import { findEscapedText } from "../helpers/escaped-text";
import {
  assertRouteLayoutShift,
  observeLayoutShift,
} from "../helpers/layout-shift";
import {
  assertNetworkBaseline,
  assertNetworkBaselineCoverage,
  createNetworkCollector,
  mergeNetworkBaseline,
  type RouteNetworkMetrics,
  summarizeCapture,
} from "../helpers/network";
import { criticalDepthChainOf } from "../helpers/network-rounds";
import { deleteTestOrganization } from "../helpers/organization";
import { declarePublicKnowledgeSmoke } from "../helpers/public-knowledge-smoke";
import { measurePublicLawGeometry } from "../helpers/public-law-loading-geometry";
import {
  createRenderRecorder,
  readRenderCensus,
  type RouteRenderMetrics,
} from "../helpers/render-census";
import {
  installRenderCommitHook,
  RENDER_CENSUS_GLOBAL,
} from "../helpers/render-census-hook";
import {
  measureSmokeWorlds,
  routeScaleCensus,
  type RouteScaleMeasurement,
} from "../helpers/route-scale";
import { resolveRouteSmokeGroupCount } from "../helpers/route-smoke-groups";
import { signInWithEmailOtp } from "../helpers/sign-in";
import {
  assertSmokeRouteCoverage,
  networkBaselineKey,
} from "../helpers/smoke-route-coverage";
import {
  type RouteExpectation,
  SMOKE_ROUTE_DEFS,
  type SmokeRouteDef,
  type SmokeWorld,
} from "../helpers/smoke-route-defs";
import { getSmokeWorlds } from "../helpers/smoke-world";
import { newWatchedContext, test } from "../helpers/storm-watch-fixture";
import { createBrowserErrorCollector } from "../helpers/test";
import { listTimeBillingRoutes } from "../helpers/time-billing-routes";
import { measureLoadingGeometry } from "../helpers/time-loading-geometry";
import { declareVisualSandboxSmoke } from "../helpers/visual-sandbox-smoke";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

// Every route retains the former one-second observation floor so delayed
// warmups remain visible. After that floor, tracked API activity may finish
// the longer document-route windows early once it stays quiet.
const NETWORK_QUIET_MS = 500;
const DEFAULT_SETTLE_MS = 1000;
// The small/large matter comparison walks every route three times, so it runs
// in the nightly route-scale workflow; pull requests walk the baseline only.
const ROUTE_SCALE = process.env["E2E_ROUTE_SCALE"] === "1";

// Repo-root .playwright/storage-state.json — mirrors apps/web/e2e/playwright.config.ts
// (seed-test-user.ts writes it there). The route walk owns its API request
// context (created in beforeAll) and opens a fresh browser context for every
// page it loads, so setup/teardown are no longer hostage to a per-test fixture
// lifecycle; both need the authenticated storage state wired in explicitly.
const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

const STORAGE_STATE = path.resolve(REPO_ROOT, ".playwright/storage-state.json");

const ROUTE_TREE_PATH = path.resolve(
  import.meta.dirname,
  "../../src/routeTree.gen.ts",
);

// The concrete route smoked by a single test case: template (stable key),
// resolved path, optional settle window, and where it is expected to land.
type SmokeRoute = {
  template: string;
  path: string;
  storageState?: Awaited<ReturnType<APIRequestContext["storageState"]>>;
  /** When the page is opened, by its own clock. Now unless given. */
  openedAt?: Temporal.Instant;
  settleMs?: number;
  // Where the route settles. Defaults to rendering in place (the pathname stays
  // put). `redirectsTo` pins a deterministic beforeLoad/Navigate target and
  // waits for that target before asserting the destination shell, so cold
  // redirect aliases do not sit on the root loader until the <main> timeout.
  // `settles` covers routes whose destination depends on env or runtime data
  // (freshly minted ids, dev-only gates), where only "left /auth and rendered"
  // is assertable.
  expectation?: RouteExpectation;
};

// Redirect targets for workspace-scoped aliases depend on the runtime view id,
// so their `expectation.to` is resolved here rather than in the static table.
const resolveExpectation = (
  def: SmokeRouteDef,
  world: SmokeWorld,
): RouteExpectation | undefined => {
  if (def.expectation?.kind !== "redirectsTo") {
    return def.expectation;
  }
  if (def.expectation.to !== "") {
    return def.expectation;
  }
  return {
    kind: "redirectsTo",
    to: `/workspaces/${world.workspace.id}/${world.workspace.viewId}`,
  };
};

const resolveRoute = (
  def: SmokeRouteDef,
  world: SmokeWorld & {
    storageState?: Awaited<ReturnType<APIRequestContext["storageState"]>>;
  },
): SmokeRoute => {
  const expectation = resolveExpectation(def, world);
  return {
    template: def.template,
    path: def.path(world),
    ...(world.storageState === undefined
      ? {}
      : { storageState: world.storageState }),
    ...(def.settleMs === undefined ? {} : { settleMs: def.settleMs }),
    ...(expectation === undefined ? {} : { expectation }),
  };
};

type TimeBillingRedirectDestinationOptions = {
  template: string;
  workspace: TestWorkspace;
};

const timeBillingRedirectDestination = ({
  template,
  workspace,
}: TimeBillingRedirectDestinationOptions): string => {
  // The workspace index forwards to the workspace's default view.
  if (template.startsWith("/workspaces/")) {
    return `/workspaces/${workspace.id}/${workspace.viewId}`;
  }
  if (template.startsWith("/settings/organization/")) {
    return "/settings/organization/members";
  }
  if (template.startsWith("/admin/")) {
    return "/admin/members";
  }
  // My week, its approval queue and the team report leave for the matters list.
  if (
    template === "/time" ||
    template === "/time_/approvals" ||
    template === "/time_/report"
  ) {
    return "/workspaces";
  }
  throw new Error(`No unenrolled redirect expectation for ${template}`);
};

const declareRouteSmokeGroup = ({
  defs,
  name,
  requireAllRoutes,
  checkUnenrolledRoutes,
}: {
  defs: readonly SmokeRouteDef[];
  name: string;
  requireAllRoutes: boolean;
  checkUnenrolledRoutes: boolean;
}) => {
  // Keep the existing scheduling groups; the single route-smoke worker shares
  // one pair of worlds across them.
  test.describe.serial(name, () => {
    let apiRequest: APIRequestContext;
    let browserForPages: Browser;
    let world: SmokeWorld | null = null;
    let worlds: Awaited<ReturnType<typeof getSmokeWorlds>> | null = null;
    // Recorded the moment each fixture is created (not only after the whole
    // setup succeeds), so a registry failure still tears down what exists.
    let createdWorkspace: SmokeWorld["workspace"] | null = null;
    let createdContactId: string | null = null;
    let workspaceCleanupRegistered = false;
    let contactCleanupRegistered = false;
    const networkResults = new Map<string, RouteNetworkMetrics>();
    const smallScaleResults = new Map<string, RouteNetworkMetrics>();
    const scaleResults = new Map<string, RouteNetworkMetrics>();
    const smallRenderResults = new Map<string, RouteRenderMetrics>();
    const largeRenderResults = new Map<string, RouteRenderMetrics>();

    test.beforeAll(async ({ browser }, testInfo) => {
      // timeout: build the baseline world, plus two isolated 100/1000-row matters in scale runs, before measuring routes.
      test.setTimeout(ROUTE_SCALE ? 180_000 : 60_000);
      apiRequest = await apiRequestFactory.newContext({
        storageState: STORAGE_STATE,
      });
      browserForPages = browser;
      const navigation = await apiGet<{ features: { timeBilling: boolean } }>(
        apiRequest,
        "/workspaces/navigation",
      );
      expect(
        navigation.features.timeBilling,
        "the persisted smoke principal is enrolled and verified",
      ).toBe(true);

      const workspace = await createTestWorkspace(apiRequest, "route-smoke");
      createdWorkspace = workspace;
      await registerDeferredE2eCleanup(testInfo.project.outputDir, {
        type: E2E_CLEANUP_TARGET_TYPE.WORKSPACE,
        id: workspace.id,
      });
      workspaceCleanupRegistered = true;
      const contactId = await createContact(apiRequest);
      createdContactId = contactId;
      await registerDeferredE2eCleanup(testInfo.project.outputDir, {
        type: E2E_CLEANUP_TARGET_TYPE.CONTACT,
        id: contactId,
      });
      contactCleanupRegistered = true;
      const documentRoute = await createUploadedDocumentRoute({
        fileName: "route-smoke.docx",
        request: apiRequest,
        workspace,
      });
      const sessionResponse = await apiRequest.get(
        `${E2E_API_ORIGIN}/api/auth/get-session`,
      );
      expect(sessionResponse.ok()).toBe(true);
      const {
        session: { activeOrganizationId },
        user: { email },
      } = v.parse(
        v.object({
          session: v.object({ activeOrganizationId: v.string() }),
          user: v.object({ email: v.string() }),
        }),
        await sessionResponse.json(),
      );
      const correspondenceId = await createTestCorrespondence(workspace.id, {
        organizationId: activeOrganizationId,
        email,
      });
      world = { workspace, contactId, documentRoute, correspondenceId };
      const { currentVersionCreatedAt } = v.parse(
        v.object({ currentVersionCreatedAt: v.string() }),
        await apiGet(
          apiRequest,
          `/entities/${workspace.id}/entity/${documentRoute.entityId}`,
        ),
      );
      fixtureDayEnd = await endOfPageDay(browser, currentVersionCreatedAt);
      if (ROUTE_SCALE) {
        worlds = await getSmokeWorlds(testInfo.project.outputDir);
      }
    });

    test.afterAll(async () => {
      // Registered API fixtures are deleted by global teardown after every
      // measured page is closed. Only registry failures fall back to immediate
      // cleanup here; the run is already failing in that case.
      const failures: unknown[] = [];
      if (createdContactId !== null && !contactCleanupRegistered) {
        try {
          await apiDelete(apiRequest, `/contacts/${createdContactId}`);
        } catch (error) {
          failures.push(error);
        }
      }
      if (createdWorkspace !== null && !workspaceCleanupRegistered) {
        try {
          await deleteTestWorkspace(apiRequest, createdWorkspace.id);
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await apiRequest.dispose();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "route-smoke teardown failed to release one or more fixtures",
        );
      }
    });

    // Declared via a helper (not a closure literal inside the loop) so each
    // parametrized `test()` is a plain call in the loop body. The shared
    // browser/world/results it closes over are group-scoped and assigned once in
    // beforeAll.
    const declareRouteTest = (def: SmokeRouteDef) => {
      test(def.template, async () => {
        // timeout: each measured world retains the former 60s navigation allowance.
        test.setTimeout(ROUTE_SCALE ? 180_000 : 60_000);
        if (world === null) {
          throw new Error("route-smoke baseline world was not initialized");
        }
        const baselineWorld = world;
        const measureBaseline = async () =>
          await smokeRoute({
            browser: browserForPages,
            results: networkResults,
            route: resolveRoute(def, baselineWorld),
          });
        if (worlds === null) {
          await measureBaseline();
          return;
        }
        const scaleWorlds = worlds;
        const measured = await measureSmokeWorlds({
          baseline: measureBaseline,
          small: async () =>
            await smokeRoute({
              browser: browserForPages,
              results: smallScaleResults,
              renderResults: smallRenderResults,
              route: resolveRoute(def, scaleWorlds.small),
            }),
          large: async () =>
            await smokeRoute({
              browser: browserForPages,
              results: scaleResults,
              renderResults: largeRenderResults,
              route: resolveRoute(def, scaleWorlds.large),
            }),
        });
        if (measured.isErr()) {
          throw measured.error;
        }
        const key = networkBaselineKey(def);
        const small = smallScaleResults.get(key);
        const large = scaleResults.get(key);
        const smallRenders = smallRenderResults.get(key);
        const largeRenders = largeRenderResults.get(key);
        if (
          small === undefined ||
          large === undefined ||
          smallRenders === undefined ||
          largeRenders === undefined
        ) {
          throw new Error(`Missing paired route measurement: ${key}`);
        }
        await test.info().attach("matter-scale", {
          body: JSON.stringify(
            {
              route: key,
              cardinalities: {
                small: scaleWorlds.small.cardinalities,
                large: scaleWorlds.large.cardinalities,
              },
              small,
              large,
              renders: { small: smallRenders, large: largeRenders },
            },
            null,
            2,
          ),
          contentType: "application/json",
        });
      });
    };
    for (const def of defs) {
      declareRouteTest(def);
    }

    const timesheets = defs.find(
      (def) => def.template === "/workspaces/$workspaceId/timesheets",
    );
    if (timesheets !== undefined) {
      test("a page opened after midnight asks for what it asked before", async () => {
        const opened = async (minutes: number) => {
          const { network } = await measureRouteTarget({
            browser: browserForPages,
            route: {
              ...resolveRoute(
                timesheets,
                world ?? panic("The smoke matter was not made"),
              ),
              openedAt: dayEnd().add({ minutes }),
            },
            countRenders: false,
          });
          return network.requestCounts;
        };
        const before = await opened(-30);
        // Only a day without the fixtures' activity asks for the week before.
        expect(before["GET /v1/time-entries/me/suggestions"]).toBeUndefined();
        expect(await opened(30)).toEqual(before);
      });
    }

    if (defs.some((def) => def.template === "/knowledge")) {
      test("/knowledge with a restored inspector", async () => {
        const response = await apiRequest.get(
          `${E2E_API_ORIGIN}/api/auth/get-session`,
        );
        expect(response.ok()).toBe(true);
        const session = v.parse(
          v.object({
            user: v.object({ id: v.string() }),
            session: v.object({ activeOrganizationId: v.string() }),
          }),
          await response.json(),
        );
        await measureRouteTarget({
          browser: browserForPages,
          route: {
            template: "/knowledge (restored inspector)",
            path: "/knowledge",
          },
          countRenders: false,
          restoredInspector: {
            userId: session.user.id,
            organizationId: session.session.activeOrganizationId,
          },
        });
      });
      test("/knowledge/tools/catalogue layout", async () => {
        const response = await apiRequest.get(
          `${process.env["E2E_WEB_URL"] ?? "http://localhost:3000"}/knowledge/tools/catalogue`,
        );
        expect(response.ok()).toBe(true);
        await measureRouteTarget({
          browser: browserForPages,
          route: {
            template: "/knowledge/tools/catalogue",
            path: "/knowledge/tools/catalogue",
          },
          countRenders: false,
        });
      });
    }

    if (checkUnenrolledRoutes) {
      test("unenrolled callers leave every time-billing route before its loader", async () => {
        test.setTimeout(180_000);
        const negativeRequest = await apiRequestFactory.newContext({
          extraHTTPHeaders: {
            origin: new URL(
              process.env["E2E_WEB_URL"] ?? "http://localhost:3000",
            ).origin,
          },
        });
        let negativeWorkspace: TestWorkspace | null = null;
        let negativeOrganizationId: string | null = null;
        const gatedRoutes = listTimeBillingRoutes();
        expect(gatedRoutes.length).toBeGreaterThan(0);
        try {
          const token = randomUUID();
          await signInWithEmailOtp(
            negativeRequest,
            `unenrolled-route-smoke-${token}@stella.dev`,
          );
          const organizationResponse = await negativeRequest.post(
            `${E2E_API_ORIGIN}/v1/organizations`,
            {
              data: {
                name: `Unenrolled route smoke ${token}`.slice(
                  0,
                  ORGANIZATION_NAME_MAX_LENGTH,
                ),
                slug: `unenrolled-smoke-${token}`,
              },
              headers: {
                "Idempotency-Key": `unenrolled-smoke-${token}`,
                [CAPABILITY_REQUEST_HEADER]: "organizations.create",
              },
            },
          );
          expect(
            organizationResponse.ok(),
            await organizationResponse.text(),
          ).toBe(true);
          const organization: unknown = await organizationResponse.json();
          if (
            typeof organization !== "object" ||
            organization === null ||
            !("organizationId" in organization) ||
            typeof organization.organizationId !== "string"
          ) {
            throw new Error("Organization creation returned no id");
          }
          negativeOrganizationId = organization.organizationId;
          const activation = await negativeRequest.post(
            `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
            { data: { organizationId: negativeOrganizationId } },
          );
          expect(activation.ok(), await activation.text()).toBe(true);
          const sessionResponse = await negativeRequest.get(
            `${E2E_API_ORIGIN}/api/auth/get-session`,
            { params: { disableCookieCache: "true" } },
          );
          expect(sessionResponse.ok()).toBe(true);
          expect(await sessionResponse.json()).toMatchObject({
            user: { emailVerified: true },
            session: { activeOrganizationId: negativeOrganizationId },
          });
          negativeWorkspace = await createTestWorkspace(
            negativeRequest,
            "unenrolled-route-smoke",
          );
          const workspace = negativeWorkspace;
          const workspaceId = workspace.id;
          const storageState = await negativeRequest.storageState();
          const navigation = await apiGet<{
            features: { timeBilling: boolean };
          }>(negativeRequest, "/workspaces/navigation");
          expect(
            navigation.features.timeBilling,
            "the isolated verified principal is not enrolled",
          ).toBe(false);
          const isolatedBrowser = browserForPages;
          for (const gatedRoute of gatedRoutes) {
            const template = gatedRoute.routePath.replace("/_protected", "");
            // A trailing underscore un-nests a route file (`time_`); the URL
            // segment has none.
            const routePath = template
              .replaceAll(/_(?=\/|$)/gu, "")
              .replace("$workspaceId", () => workspaceId)
              .replace("$invoiceId", () => randomUUID());
            const destination = timeBillingRedirectDestination({
              template,
              workspace,
            });
            await test.step(template, async () => {
              const { context, page } = await openCleanPage(isolatedBrowser, {
                storageState,
              });
              const csp = await installContentSecurityPolicyCollector(page);
              const browserErrors = createBrowserErrorCollector({
                tolerateColdMountWarning: true,
              });
              const detachPage = browserErrors.trackPage(page);
              try {
                const route = {
                  template,
                  path: routePath,
                  expectation: { kind: "redirectsTo", to: destination },
                } as const satisfies SmokeRoute;
                await renderSmokeRoute({ page, route });
                await csp.assertClean();
                assertFinalDestination(page, route);
                await assertNoRouteBoundary(page, template);
                browserErrors.assertEmpty(
                  `unexpected browser errors on ${template}`,
                );
              } finally {
                detachPage();
                await context.close();
              }
            });
          }
        } finally {
          try {
            if (negativeWorkspace !== null) {
              await deleteTestWorkspace(negativeRequest, negativeWorkspace.id);
            }
          } finally {
            try {
              if (negativeOrganizationId !== null) {
                await deleteTestOrganization(
                  negativeRequest,
                  negativeOrganizationId,
                );
              }
            } finally {
              await negativeRequest.dispose();
            }
          }
        }
      });
    }

    if (ROUTE_SCALE) {
      test("route cost stays bounded as the matter grows tenfold", () => {
        // A route missing either measurement stays absent and fails the census.
        const measurements = (
          network: ReadonlyMap<string, RouteNetworkMetrics>,
          renders: ReadonlyMap<string, RouteRenderMetrics>,
        ) => {
          const joined = new Map<string, RouteScaleMeasurement>();
          for (const [route, metrics] of network) {
            const routeRenders = renders.get(route);
            if (routeRenders !== undefined) {
              joined.set(route, { network: metrics, renders: routeRenders });
            }
          }
          return joined;
        };
        const problems = routeScaleCensus({
          routes: defs.map(networkBaselineKey),
          small: measurements(smallScaleResults, smallRenderResults),
          large: measurements(scaleResults, largeRenderResults),
          ledger: [],
        });
        expect(problems).toEqual([]);
      });
    }

    test("network manifest matches the committed baseline", async () => {
      await test.info().attach("observed-network-baseline", {
        body: JSON.stringify(
          mergeNetworkBaseline(null, networkResults),
          null,
          2,
        ),
        contentType: "application/json",
      });
      const depthChains = Object.fromEntries(
        [...networkResults.entries()]
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([route, metrics]) => {
            const criticalDepthChain = criticalDepthChainOf(metrics.depthChain);
            return [
              route,
              {
                depth: metrics.depth,
                depthChain: metrics.depthChain,
                criticalDepth: criticalDepthChain.length,
                criticalDepthChain,
                backgroundOnlyRounds: metrics.depth - criticalDepthChain.length,
                requestCount: metrics.requests.length,
              },
            ];
          }),
      );
      await test.info().attach("observed-network-depth-chains", {
        body: JSON.stringify(depthChains, null, 2),
        contentType: "application/json",
      });
      assertNetworkBaseline(networkResults, { requireAllRoutes });
    });
  });
};

const baselineMode = process.env["E2E_NETWORK_BASELINE"];

test("records loading landmarks in English and Czech", async ({
  baseURL,
  browser,
}, testInfo) => {
  // timeout: Each locale needs a cold and hydrated document for four routes and held updates on three.
  testInfo.setTimeout(PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS);
  const measurement = await measureLoadingGeometry({
    browser,
    baseURL: baseURL ?? "http://localhost:3000",
    storageState: STORAGE_STATE,
  });
  const admin = measurement.evidence.filter(({ route }) =>
    route.startsWith("/settings/organization/"),
  );
  const time = measurement.evidence.filter(({ route }) =>
    route.startsWith("/time"),
  );
  for (const [file, evidence] of [
    ["time-loading-geometry.json", time],
    ["admin-loading-geometry.json", admin],
  ] as const) {
    await testInfo.attach(file, {
      body: JSON.stringify(
        { viewport: measurement.viewport, evidence },
        null,
        2,
      ),
      contentType: "application/json",
    });
  }
  for (const sample of admin) {
    for (const [landmark, loaded] of Object.entries(sample.loaded)) {
      expect(
        loaded,
        `${sample.locale} ${sample.route} ${landmark}`,
      ).not.toBeNull();
      const origin = { top: loaded?.top, left: loaded?.left };
      expect
        .soft(
          sample.server[landmark],
          `${sample.locale} ${sample.route} cold ${landmark}`,
        )
        .toMatchObject(origin);
      if ("pending" in sample) {
        const ready = sample.ready?.[landmark];
        expect(
          ready,
          `${sample.locale} ${sample.route} ready ${landmark}`,
        ).toBeTruthy();
        const standing = { top: ready?.top, left: ready?.left };
        expect
          .soft(
            sample.pending[landmark],
            `${sample.locale} ${sample.route} pending ${landmark}`,
          )
          .toMatchObject(standing);
        expect
          .soft(
            sample.stepped?.[landmark],
            `${sample.locale} ${sample.route} settled ${landmark}`,
          )
          .toMatchObject(standing);
      }
    }
  }
});

for (const locale of ["en", "cs"] as const) {
  test(`public law loading landmarks hold in ${locale}`, async ({
    baseURL,
    browser,
  }, testInfo) => {
    // timeout: Three no-JavaScript documents, browser entries, and held navigations.
    testInfo.setTimeout(PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS);
    await measurePublicLawGeometry({
      baseURL: baseURL ?? "http://localhost:3000",
      browser,
      locale,
      testInfo,
    });
  });
}

const declareRemainingStandaloneTests = () => {
  declareVisualSandboxSmoke();
  declarePublicKnowledgeSmoke({ mode: "disabled" });

  test("records inbox and contact loading landmarks in English and Czech", async ({
    baseURL,
    browser,
  }, testInfo) => {
    // timeout: Each locale needs a cold and hydrated document for three routes.
    testInfo.setTimeout(PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS);
    const measurement = await measureLoadingGeometry({
      browser,
      baseURL: baseURL ?? "http://localhost:3000",
      storageState: STORAGE_STATE,
      set: "contacts",
    });
    await testInfo.attach("contacts-loading-geometry.json", {
      body: JSON.stringify(measurement, null, 2),
      contentType: "application/json",
    });
    for (const sample of measurement.evidence) {
      for (const [landmark, loaded] of Object.entries(sample.loaded)) {
        expect(
          loaded,
          `${sample.locale} ${sample.route} ${landmark}`,
        ).not.toBeNull();
        expect
          .soft(
            sample.server[landmark],
            `${sample.locale} ${sample.route} cold ${landmark}`,
          )
          .toMatchObject({ top: loaded?.top, left: loaded?.left });
      }
    }
  });

  test("records Knowledge skill loading landmarks in English and Czech", async ({
    baseURL,
    browser,
  }, testInfo) => {
    // timeout: Each locale needs a cold and hydrated document.
    testInfo.setTimeout(PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS);
    const measurement = await measureLoadingGeometry({
      browser,
      baseURL: baseURL ?? "http://localhost:3000",
      storageState: STORAGE_STATE,
      set: "knowledge-skill",
    });
    await testInfo.attach("knowledge-skill-loading-geometry.json", {
      body: JSON.stringify(measurement, null, 2),
      contentType: "application/json",
    });
    for (const sample of measurement.evidence) {
      for (const [landmark, loaded] of Object.entries(sample.loaded)) {
        expect(
          loaded,
          `${sample.locale} ${sample.route} ${landmark}`,
        ).not.toBeNull();
        expect
          .soft(
            sample.server[landmark],
            `${sample.locale} ${sample.route} cold ${landmark}`,
          )
          .toMatchObject({ top: loaded?.top, left: loaded?.left });
      }
    }
  });

  test("records Knowledge loading landmarks in English and Czech", async ({
    baseURL,
    browser,
  }, testInfo) => {
    // timeout: Each locale needs a cold and hydrated document for three routes.
    testInfo.setTimeout(PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS);
    const measurement = await measureLoadingGeometry({
      browser,
      baseURL: baseURL ?? "http://localhost:3000",
      storageState: STORAGE_STATE,
      set: "knowledge",
    });
    await testInfo.attach("knowledge-loading-geometry.json", {
      body: JSON.stringify(measurement, null, 2),
      contentType: "application/json",
    });
  });

  test("route coverage matches the authenticated route tree", async () => {
    await expectAuthenticatedRouteCoverage(SMOKE_ROUTE_DEFS);
    // A write run may be adding the missing route entry; check the committed
    // baseline only in comparison mode.
    if (baselineMode !== "write" && baselineMode !== "rewrite") {
      assertNetworkBaselineCoverage(SMOKE_ROUTE_DEFS.map(networkBaselineKey));
    }
  });
};

if (baselineMode === "write" || baselineMode === "rewrite") {
  declareRemainingStandaloneTests();
  // Baseline writes need one complete result set and one writer. Normal checks
  // use isolated groups because each independently compares its observed routes
  // against the same committed per-route budgets.
  declareRouteSmokeGroup({
    defs: SMOKE_ROUTE_DEFS,
    name: "authenticated routes render without browser errors",
    requireAllRoutes: true,
    checkUnenrolledRoutes: true,
  });
} else {
  const routeSmokeGroupCount = resolveRouteSmokeGroupCount(
    process.env["E2E_EXECUTION_PROFILE"],
    process.env["E2E_ROUTE_SMOKE_GROUPS"],
  );
  const groups = partitionRoundRobin(SMOKE_ROUTE_DEFS, routeSmokeGroupCount);
  const [firstGroup, ...remainingGroups] = groups;
  if (firstGroup !== undefined) {
    declareRouteSmokeGroup({
      defs: firstGroup,
      name: `authenticated routes render without browser errors 1/${groups.length}`,
      requireAllRoutes: false,
      checkUnenrolledRoutes: groups.length === 1,
    });
  }
  declareRemainingStandaloneTests();
  for (const [offset, defs] of remainingGroups.entries()) {
    const groupIndex = offset + 1;
    declareRouteSmokeGroup({
      defs,
      name: `authenticated routes render without browser errors ${groupIndex + 1}/${groups.length}`,
      requireAllRoutes: false,
      checkUnenrolledRoutes: groupIndex === groups.length - 1,
    });
  }
}

const createContact = async (request: APIRequestContext): Promise<string> => {
  const contact = v.parse(
    v.object({ id: v.string() }),
    await apiPut(request, "/contacts", {
      type: "person",
      displayName: `Route Smoke ${randomUUID().slice(0, 8)}`,
      firstName: "Route",
      lastName: "Smoke",
    }),
  );

  return contact.id;
};

const smokeRoute = async ({
  browser,
  results,
  renderResults,
  route,
}: {
  browser: Browser;
  results: Map<string, RouteNetworkMetrics>;
  // Present on the scale walk: also count React commits per navigation.
  renderResults?: Map<string, RouteRenderMetrics>;
  route: SmokeRoute;
}) => {
  const expectation = route.expectation;

  if (expectation?.kind === "redirectsTo") {
    // Redirect aliases do not own UI. Assert the alias lands correctly, then
    // smoke the declared target directly so browser-error and network
    // collection belong to the page that actually renders. The alias page
    // itself is not recorded.
    await assertRedirectRoute({ browser, route, expectation });
    await smokeRouteTarget({
      browser,
      results,
      ...(renderResults === undefined ? {} : { renderResults }),
      route: {
        template: networkBaselineKey(route),
        ...(route.storageState === undefined
          ? {}
          : { storageState: route.storageState }),
        path: expectation.to,
        ...(route.settleMs === undefined ? {} : { settleMs: route.settleMs }),
        expectation: { kind: "redirectsTo", to: expectation.to },
      },
    });
    return;
  }

  await smokeRouteTarget({
    browser,
    results,
    ...(renderResults === undefined ? {} : { renderResults }),
    route,
  });
};

const smokeRouteTarget = async ({
  browser,
  results,
  renderResults,
  route,
}: {
  browser: Browser;
  results: Map<string, RouteNetworkMetrics>;
  renderResults?: Map<string, RouteRenderMetrics>;
  route: SmokeRoute;
}) => {
  const { network, renders } = await measureRouteTarget({
    browser,
    route,
    countRenders: renderResults !== undefined,
  });
  // Stored under the template it received; redirect targets arrive as
  // "<template> target".
  results.set(route.template, network);
  if (renders !== null) {
    renderResults?.set(route.template, renders);
  }
};

const measureRouteTarget = async ({
  browser,
  route,
  countRenders,
  restoredInspector,
}: {
  browser: Browser;
  route: SmokeRoute;
  countRenders: boolean;
  restoredInspector?: { userId: string; organizationId: string };
}): Promise<{
  network: RouteNetworkMetrics;
  renders: RouteRenderMetrics | null;
}> => {
  const { context, page } = await openCleanPage(browser, route);
  const csp = await installContentSecurityPolicyCollector(page);
  const browserErrors = createBrowserErrorCollector({
    tolerateColdMountWarning: true,
  });
  const detachPage = browserErrors.trackPage(page);
  const network = createNetworkCollector();
  let detachNetwork: (() => Promise<void>) | undefined;

  const renders = countRenders
    ? createRenderRecorder(async () => await readRenderCensus(page))
    : null;

  try {
    await observeLayoutShift(page);
    if (restoredInspector !== undefined) {
      const { userId, organizationId } = restoredInspector;
      await page.addInitScript(
        ({
          stateKey,
          minimizedKey,
          stateVersion,
          minimizedVersion,
          restoredTab,
        }) => {
          localStorage.setItem(
            stateKey,
            JSON.stringify({
              version: stateVersion,
              value: {
                tabs: [restoredTab],
                groups: [],
                groupAssignments: {},
                activeId: restoredTab.id,
                collapsedGroupIds: [],
              },
            }),
          );
          localStorage.setItem(
            minimizedKey,
            JSON.stringify({ version: minimizedVersion, value: false }),
          );
        },
        {
          stateKey: ownerStorageKey(
            inspectorStorageBaseKey(INSPECTOR_STORAGE.state, organizationId),
            { kind: "user", userId },
          ),
          minimizedKey: ownerStorageKey(
            inspectorStorageBaseKey(
              INSPECTOR_STORAGE.minimized,
              organizationId,
            ),
            { kind: "user", userId },
          ),
          stateVersion: INSPECTOR_STORAGE.state.version,
          minimizedVersion: INSPECTOR_STORAGE.minimized.version,
          restoredTab: {
            type: "chat",
            id: randomUUID(),
            label: "Route smoke",
            contextMatterIds: [],
          },
        },
      );
    }
    detachNetwork = await network.trackPage(page);
    if (renders !== null) {
      // Installed before the first document script so React registers with it.
      await page.addInitScript(installRenderCommitHook, RENDER_CENSUS_GLOBAL);
    }
    await network.measureRounds(
      page,
      renders === null ? {} : { beforeRelease: renders.beforeRelease },
    );
    await renderSmokeRoute({ page, route });
    await network.waitForQuiet({
      idleMs: NETWORK_QUIET_MS,
      minimumObservationMs: DEFAULT_SETTLE_MS,
      // Allow injected request waves to finish; quiet activity still exits early.
      timeoutMs: Math.max(route.settleMs ?? DEFAULT_SETTLE_MS, 10_000),
    });
    network.finishRounds();
    // Commits until the network went quiet; checks below do not render.
    const renderMetrics = renders === null ? null : await renders.finish();
    if (restoredInspector !== undefined) {
      await expect(
        page.locator('[data-slot="inspector-dock"][data-state="expanded"]'),
      ).toBeVisible();
    }
    await assertRouteLayoutShift(page, route.template);
    await assertNoRouteBoundary(page, route.template);
    assertFinalDestination(page, route);
    await assertRouteContentVisible(page, route.template);
    // The chrome draws the one divider under the breadcrumb bar; a page row
    // with its own top border on that line doubles it into a 2px rule.
    expect(
      await findChromeDividerProblems(page),
      `${route.template} must show exactly one divider under the app chrome: the chrome owns it, so a page root or a nested layout's first pane draws no top border (border-t, border-y, border) on that line`,
    ).toEqual([]);
    expect(
      await findEscapedText(page),
      `${route.template} must keep every text inside its box`,
    ).toEqual([]);
    expect(
      await findControlsOverText(page),
      `${route.template} must keep every control off a textbox's text: a composer renders through ComposerFrame, its controls in a row below the text`,
    ).toEqual([]);
    browserErrors.assertEmpty(`unexpected browser errors on ${route.template}`);
    // Capture at the settled route boundary; awaiting the document's CSP
    // check must not extend the network measurement into background work.
    const capture = await network.capture();
    await csp.assertClean();
    return {
      network: summarizeCapture(capture),
      renders: renderMetrics,
    };
  } finally {
    try {
      await detachNetwork?.();
    } finally {
      detachPage();
      await context.close();
    }
  }
};

const assertRedirectRoute = async ({
  browser,
  route,
  expectation,
}: {
  browser: Browser;
  route: SmokeRoute;
  expectation: { kind: "redirectsTo"; to: string };
}) => {
  const { context, page } = await openCleanPage(browser, route);
  const redirectRoute = { ...route, expectation };
  const csp = await installContentSecurityPolicyCollector(page);

  try {
    await gotoSmokeRoute(page, redirectRoute);
    await expect(page, redirectRoute.template).not.toHaveURL(/\/auth(?:\/|$)/u);
    await waitForRedirectDestination(page, redirectRoute);
    assertFinalDestination(page, redirectRoute);
    await csp.assertClean();
  } finally {
    await context.close();
  }
};

let fixtureDayEnd: Temporal.Instant | null = null;
const dayEnd = () => fixtureDayEnd ?? panic("The fixtures' day is not known");

/** The midnight after `madeAt`, in the time zone the pages count in. */
const endOfPageDay = async (
  browser: Browser,
  madeAt: string,
): Promise<Temporal.Instant> => {
  const context = await newWatchedContext(browser);
  try {
    const page = await context.newPage();
    const zone = await page.evaluate(
      () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    return Temporal.Instant.from(madeAt)
      .toZonedDateTimeISO(zone)
      .toPlainDate()
      .add({ days: 1 })
      .toZonedDateTime(zone)
      .toInstant();
  } finally {
    await context.close();
  }
};

// Browser storage the app writes on one route (for example the inspector tabs
// it restores from localStorage) would otherwise replay on the next route and
// fire the earlier route's requests inside this route's capture, at whatever
// point the restore lands. Every page therefore gets its own context seeded only with the
// authenticated storage state; server-side fixtures stay shared.
const openCleanPage = async (
  browser: Browser,
  {
    storageState = STORAGE_STATE,
    openedAt = Temporal.Now.instant(),
  }: Pick<SmokeRoute, "openedAt"> & {
    storageState?: string | SmokeRoute["storageState"];
  },
): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await newWatchedContext(browser, { storageState });
  try {
    // A page reads its fixtures by its own today: past midnight they would be
    // yesterday's, and it would ask for more. Its time runs on from here.
    const latest = dayEnd().subtract({ minutes: 10 });
    await context.clock.setSystemTime(
      Math.min(openedAt.epochMilliseconds, latest.epochMilliseconds),
    );
    // Guards the clean start: the page must not inherit browser storage that
    // an earlier route wrote into a shared context.
    expect(
      storedKeys(await context.storageState()),
      "route-smoke pages must start from the seeded storage state only",
    ).toEqual(
      typeof storageState === "string"
        ? await seededStorageKeys(browser)
        : storedKeys(storageState),
    );
    return { context, page: await context.newPage() };
  } catch (error) {
    await context.close();
    throw error;
  }
};

const storedKeys = ({
  origins,
}: Awaited<ReturnType<BrowserContext["storageState"]>>): string[] =>
  origins
    .flatMap(({ origin, localStorage }) =>
      localStorage.map(({ name }) => `${origin} ${name}`),
    )
    .toSorted();

let seededStorageKeysPromise: Promise<string[]> | null = null;

// Read once from a context no page has ever used.
const seededStorageKeys = async (browser: Browser): Promise<string[]> => {
  seededStorageKeysPromise ??= (async () => {
    const pristine = await newWatchedContext(browser, {
      storageState: STORAGE_STATE,
    });
    try {
      return storedKeys(await pristine.storageState());
    } finally {
      await pristine.close();
    }
  })();
  return await seededStorageKeysPromise;
};

const renderSmokeRoute = async ({
  page,
  route,
}: {
  page: Page;
  route: SmokeRoute;
}) => {
  await gotoSmokeRoute(page, route);
  await expect(page, route.template).not.toHaveURL(/\/auth(?:\/|$)/u);
  await waitForRedirectDestination(page, route);
  await assertNoRouteBoundary(page, route.template);
  // Cold-compiled route chunks can take longer than the default 10s expect
  // timeout to paint <main> on a fresh CI runner.
  await expect(page.locator(LOADED_MAIN).first(), route.template).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
};

// `goto` waits for DOMContentLoaded, which a render-blocking `<head>`
// sub-resource (e.g. the dev-only /@tanstack-start/styles.css aggregation, or a
// module the dev server stalls on) gates: if the server never answers that one
// request, the document is parsed but DCL never fires and `goto` hits the
// navigation timeout with an opaque "Timeout exceeded". Naming the still-pending
// request(s) turns that into a diagnosable "the dev server stalled on X" so the
// culprit sub-resource is visible in the failure instead of the trace only.
const gotoSmokeRoute = async (page: Page, route: SmokeRoute) => {
  const inflight = new Set<string>();
  const onRequest = (request_: Request) => inflight.add(request_.url());
  const onSettled = (request_: Request) => inflight.delete(request_.url());
  page.on("request", onRequest);
  page.on("requestfinished", onSettled);
  page.on("requestfailed", onSettled);

  try {
    await page.goto(route.path, { waitUntil: "domcontentloaded" });
  } catch (error) {
    if (error instanceof Error && /Timeout.*exceeded/u.test(error.message)) {
      const pending = [...inflight];
      if (pending.length > 0) {
        const pendingList = pending.map((url) => `  ${url}`).join("\n");
        error.message += `\n\nDOMContentLoaded never fired on ${route.template} (${route.path}); the dev server left ${pending.length} request(s) unanswered. A render-blocking sub-resource that never responds blocks DCL and stalls navigation:\n${pendingList}`;
      }
    }
    throw error;
  } finally {
    page.off("request", onRequest);
    page.off("requestfinished", onSettled);
    page.off("requestfailed", onSettled);
  }
};

// A route counts as smoked only if it settled on its own component or its
// declared redirect target; bouncing to an unrelated route means the component
// under test never rendered. `settles` routes opt out because their final URL
// depends on env or runtime data.
const assertFinalDestination = (page: Page, route: SmokeRoute) => {
  const expectation = route.expectation ?? { kind: "rendersInPlace" };
  if (expectation.kind === "settles") {
    return;
  }

  const expected = expectedDestination(route, page.url());
  const actual = new URL(page.url());

  expect(
    comparableHref(actual, expected.assertSearch),
    `${route.template} settled on an unexpected route`,
  ).toBe(expected.href);
};

const waitForRedirectDestination = async (page: Page, route: SmokeRoute) => {
  if (route.expectation?.kind !== "redirectsTo") {
    return;
  }

  const expected = expectedDestination(route, page.url());

  await expect(page, `${route.template} reached redirect target`).toHaveURL(
    (actual) => comparableHref(actual, expected.assertSearch) === expected.href,
    { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
  );
};

type ExpectedDestination = {
  href: string;
  assertSearch: boolean;
};

const expectedDestination = (
  route: SmokeRoute,
  baseUrl: string,
): ExpectedDestination => {
  const expectation = route.expectation ?? { kind: "rendersInPlace" };
  const target =
    expectation.kind === "redirectsTo" ? expectation.to : route.path;
  const expected = new URL(target, baseUrl);

  // A redirectsTo target opts into search assertion by spelling out a query
  // string (e.g. the legacy knowledge redirects must preserve ?kind=...).
  // Otherwise compare pathname only: render-in-place routes may inject default
  // search params, and a route that drops a required param (e.g. the document
  // route) bounces to a different pathname, which this assertion already catches.
  const assertSearch =
    expectation.kind === "redirectsTo" && expected.search !== "";

  return {
    assertSearch,
    href: comparableHref(expected, assertSearch),
  };
};

const comparableHref = (url: URL, assertSearch: boolean) =>
  assertSearch ? url.pathname + url.search : url.pathname;

const assertNoRouteBoundary = async (page: Page, routeTemplate: string) => {
  await expect(
    page.getByRole("heading", { name: ROUTE_ERROR_HEADING }),
    `route error boundary rendered on ${routeTemplate}`,
  ).toHaveCount(0);
};

const assertRouteContentVisible = async (page: Page, routeTemplate: string) => {
  if (
    routeTemplate ===
    "/workspaces/$workspaceId/correspondence/$correspondenceId"
  ) {
    await expect(
      page.getByRole("heading", {
        name: CORRESPONDENCE_SMOKE_SUBJECT,
        exact: true,
      }),
      "the correspondence detail renders the persisted message",
    ).toBeVisible();
    return;
  }
  if (routeTemplate !== "/workspaces") {
    return;
  }

  await expect(
    // Both the table and cards link the name to the matter.
    page.locator('main :is(tbody, h2) a[href^="/workspaces/"]').first(),
    "the matters route paints its first matter inside the viewport",
  ).toBeInViewport();
};

const expectAuthenticatedRouteCoverage = async (
  routeDefs: readonly SmokeRouteDef[],
) => {
  assertSmokeRouteCoverage(await readFile(ROUTE_TREE_PATH, "utf-8"), routeDefs);
};
