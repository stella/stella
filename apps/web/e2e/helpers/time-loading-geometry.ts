import { expect } from "@playwright/test";
import type { APIRequestContext, Browser } from "@playwright/test";
import { panic, Result } from "better-result";
import * as v from "valibot";

import cs from "../../src/i18n/langs/cs.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDelete, apiPost, apiPut, E2E_API_ORIGIN } from "./api";
import { BILLING_TIME_ZONE } from "./billing";
import { setPresentationPrefs } from "./presentation-prefs";
import { captureLandmarks, waitForStableGeometry } from "./stable-geometry";
import { createBrowserErrorCollector } from "./test";
import { createTestWorkspace, deleteTestWorkspace } from "./workspace";

const VIEWPORT = { width: 1440, height: 900 };
const LANGUAGES = [
  { locale: "en", browserLocale: "en-US", messages: en },
  { locale: "cs", browserLocale: "cs-CZ", messages: cs },
] as const;
type CommonSurface = {
  path: string;
  busy: string;
  /** What only the loaded surface has: no busy mark also holds before a
   *  surface starts to load, and a loading view draws the landmarks too. */
  loaded: string;
  /** The heading also stands in the server's document, which it is awaited by. */
  landmarks: Readonly<Record<string, string>> & { readonly heading: string };
};

type LoadingSurface = CommonSurface &
  (
    | { type: "steady" }
    | {
        type: "date";
        apiPath: string;
        nextLabel: (messages: typeof en | typeof cs) => string;
      }
    | {
        type: "filter";
        apiPath: string;
        /** The closed fold the filter waits in. */
        fold: (messages: typeof en | typeof cs) => string;
        filter: (messages: typeof en | typeof cs) => string;
      }
  );

const SURFACES = [
  {
    type: "date",
    path: "/time?date=2026-11-04",
    apiPath: "/v1/time-entries/me",
    busy: "main section:has(#my-week-day-title) ul[aria-busy=true]",
    loaded:
      "main section:has(#my-week-day-title) ul:not([aria-busy=true]) > li",
    nextLabel: (messages: typeof en | typeof cs) =>
      messages.timesheets.week.nextWeek,
    landmarks: {
      heading: "h1",
      header: "header:has(h1)",
      week: "nav:has(ol.grid-cols-7)",
      day: "#my-week-day-title",
    },
  },
  {
    type: "date",
    path: "/time/report?period=week&from=2026-11-02&to=2026-11-08",
    apiPath: "/v1/time-entries/report",
    busy: "main section[aria-busy=true]:has(table)",
    loaded:
      "main section:not([aria-busy=true]) tbody tr:not([aria-hidden=true])",
    nextLabel: (messages: typeof en | typeof cs) => messages.common.next,
    landmarks: {
      heading: "h1",
      controls: "h1 + div",
      summary: "h1 + div + div",
      table: "table",
      firstRow: "tbody tr",
    },
  },
  {
    type: "steady",
    path: "/settings/organization/members",
    busy: "table:first-of-type tbody[aria-busy=true]",
    loaded:
      "table:first-of-type tbody:not([aria-busy=true]) tr [data-slot=avatar]",
    landmarks: {
      heading: "h1",
      section: "h2",
      table: "table",
      firstRow: "tbody tr",
    },
  },
  {
    type: "filter",
    path: "/settings/organization/audit-logs",
    apiPath: "/v1/audit-logs",
    busy: "[data-slot=audit-log-entries][aria-busy=true]",
    // An entry, which opens; the row for no entries does not.
    loaded:
      "[data-slot=audit-log-entries]:not([aria-busy=true]) button[aria-expanded]",
    fold: (messages) => messages.settings.organization.auditLogsMoreFilters,
    filter: (messages) =>
      messages.settings.organization.auditLogsResourceTypePlaceholder,
    landmarks: {
      heading: "h1",
      filters: "[data-slot=audit-log-filters]",
      entries: "[data-slot=audit-log-entries]",
      firstRow: "[data-slot=audit-log-entries] ul > li",
    },
  },
] as const satisfies readonly LoadingSurface[];

const CONTACT_NAME = "Geometry fixture s.r.o.";

/**
 * The inbox and contact surfaces, recorded as evidence beside the others: the
 * contacts list, one contact (a fixture the measurement creates) and the
 * inbox, whose body the cold paint leaves to the layout this browser keeps.
 */
const contactSurfaces = (contactId: string): readonly LoadingSurface[] => [
  {
    type: "steady",
    path: "/contacts",
    busy: "tbody tr[aria-hidden=true]",
    loaded: "tbody tr[tabindex='0']",
    landmarks: {
      heading: "thead",
      table: "table",
      firstRow: "tbody tr",
    },
  },
  {
    type: "steady",
    path: `/contacts/${contactId}`,
    busy: ":is(h1, section) [data-slot=face-label-skeleton]",
    // A field to edit: the loading view may know the name, never a field.
    loaded: `main:has(h1:has-text("${CONTACT_NAME}")) section button`,
    landmarks: {
      heading: "h1",
      firstSection: "section",
      // The record beside the work: how many matters stand above the notes
      // only the read says, so the section under them has no fixed place.
      secondSection: "div:has(> section) + div > section",
    },
  },
  {
    type: "steady",
    path: "/inbox",
    // A table keeps its header over the rows it loads; a board does not.
    busy: "[data-slot=entity-view-kanban-pending], [data-slot=entity-view-table-pending], [role=grid][aria-busy=true]",
    loaded:
      ":is([data-kanban-column-header], [data-slot=workspace-grid-head]):not([data-slot=entity-view-kanban-pending] *, [data-slot=entity-view-table-pending] *, [aria-busy=true] *)",
    landmarks: {
      heading: "fieldset",
      body: "[data-kanban-column-header], [data-slot=workspace-grid-head]",
    },
  },
];

/**
 * An organization skill's page, recorded as evidence beside the others: the
 * editor's instructions and its files, on a skill the measurement creates.
 */
const skillSurfaces = (skillId: string): readonly LoadingSurface[] => [
  {
    type: "steady",
    path: `/knowledge/tools/skills/${skillId}`,
    busy: "[data-slot=file-tree-row-pending]",
    loaded:
      "[data-slot=skill-editor-instructions]:not(:has([data-slot=skill-body-pending])) > div",
    landmarks: {
      heading: "[data-slot=skill-editor-instructions]",
    },
  },
];

/**
 * The Knowledge sections, recorded as evidence beside the others: the
 * library, whose toolbar row and groups the loading view draws in place (its
 * cold paint leaves the groups to the kinds this browser last saw), the
 * clause library and the house styles.
 */
const KNOWLEDGE_SURFACES = [
  {
    type: "steady",
    path: "/knowledge",
    busy: "[data-slot=intelligence-library][aria-busy=true]",
    loaded:
      "[data-slot=intelligence-library]:not([aria-busy=true]) > [data-kind]",
    landmarks: {
      heading: "[data-slot=intelligence-library-toolbar]",
      firstGroup: "[data-slot=intelligence-library] > *",
    },
  },
  {
    type: "steady",
    path: "/knowledge/clauses",
    busy: "[data-slot=knowledge-rows-pending]",
    loaded:
      "[data-slot=clause-list-body] > ul:not([data-slot=knowledge-rows-pending]) > li",
    landmarks: {
      heading: "[data-slot=clause-list-toolbar]",
      sidebar: "[data-slot=category-sidebar]",
      body: "[data-slot=clause-list-body]",
    },
  },
  {
    type: "steady",
    path: "/knowledge/styles",
    busy: "[data-slot=style-set-list] > li[aria-hidden=true]",
    // The saved designs have a list of their own once they are read.
    loaded:
      "section:has([data-slot=style-set-list]) ~ section [data-slot=style-set-list] > li",
    landmarks: {
      heading: "h1",
      header: "div:has(> div > h1)",
      firstRow: "[data-slot=style-set-list] > li",
    },
  },
] as const satisfies readonly LoadingSurface[];

/** The days the time surfaces open on, and a week on, where a step leads. */
const TIME_FIXTURE_DAYS = ["2026-11-04", "2026-11-11"] as const;

/** Undoes one fixture. */
type CleanUp = () => Promise<void>;

type PrepareSurfacesOptions = {
  request: APIRequestContext;
  set: "time-admin" | "contacts" | "knowledge" | "knowledge-skill";
  /** Takes each fixture's removal as soon as the fixture stands. */
  cleanUps: CleanUp[];
};

const createdSchema = v.object({ id: v.string() });

/** Creates the records a set's surfaces need to show content when loaded. */
const prepareSurfaces = async ({
  request,
  set,
  cleanUps,
}: PrepareSurfacesOptions): Promise<readonly LoadingSurface[]> => {
  switch (set) {
    case "time-admin": {
      const matter = await createTestWorkspace(request, "geometry");
      cleanUps.push(async () => await deleteTestWorkspace(request, matter.id));
      const path = `/time-entries/${matter.id}`;
      for (const dateWorked of TIME_FIXTURE_DAYS) {
        const { id } = v.parse(
          createdSchema,
          await apiPut(request, path, {
            dateWorked,
            timezoneId: BILLING_TIME_ZONE,
            durationMinutes: 30,
            narrative: "Geometry fixture",
            billable: false,
          }),
        );
        cleanUps.push(async () => await apiDelete(request, path, { id }));
      }
      return SURFACES;
    }
    case "contacts": {
      const { id } = v.parse(
        createdSchema,
        await apiPut(request, "/contacts", {
          type: "organization",
          displayName: CONTACT_NAME,
          organizationName: CONTACT_NAME,
        }),
      );
      cleanUps.push(async () => await apiDelete(request, `/contacts/${id}`));
      return contactSurfaces(id);
    }
    case "knowledge-skill": {
      const { id } = v.parse(
        createdSchema,
        await apiPost(request, "/skills", {
          scope: "private",
          name: "Geometry fixture skill",
          description: "Geometry fixture",
          body: "Fixture instructions.",
        }),
      );
      cleanUps.push(async () => await apiDelete(request, `/skills/${id}`));
      return skillSurfaces(id);
    }
    case "knowledge": {
      // The clause library shows its toolbar and categories once it holds one.
      const { id } = v.parse(
        createdSchema,
        await apiPut(request, "/clauses", {
          title: "Geometry fixture clause",
          body: [{ text: "Fixture clause text." }],
        }),
      );
      cleanUps.push(async () => await apiDelete(request, `/clauses/${id}`));
      return KNOWLEDGE_SURFACES;
    }
    default:
      set satisfies never;
      return panic("Unknown set of loading surfaces");
  }
};

/** Runs every clean-up, the last fixture's first; one failure stops none. */
const runCleanUps = async (cleanUps: readonly CleanUp[]) => {
  const failures: unknown[] = [];
  for (const cleanUp of cleanUps.toReversed()) {
    const outcome = await Result.tryPromise(cleanUp);
    if (Result.isError(outcome)) {
      failures.push(outcome.error.cause);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "loading fixtures were not removed");
  }
};

type MeasureLoadingGeometryOptions = {
  browser: Browser;
  baseURL: string;
  storageState: string;
  /** Which surfaces to measure: time and admin, inbox and contacts, the
   *  Knowledge sections, or a Knowledge skill's page. */
  set?: PrepareSurfacesOptions["set"] | undefined;
};

export const measureLoadingGeometry = async ({
  browser,
  baseURL,
  storageState,
  set = "time-admin",
}: MeasureLoadingGeometryOptions) => {
  const account = await browser.newContext({ baseURL, storageState });
  try {
    const session = await account.request.get(
      `${E2E_API_ORIGIN}/api/auth/get-session`,
    );
    await expect(session).toBeOK();
    const original = v.parse(
      v.object({ user: v.object({ locale: v.nullish(v.string(), null) }) }),
      await session.json(),
    );
    const setLocale = async (locale: string | null) => {
      const response = await account.request.post(
        `${E2E_API_ORIGIN}/api/auth/update-user`,
        {
          data: { locale },
          headers: { Origin: baseURL },
        },
      );
      await expect(response).toBeOK();
    };

    const cleanUps: CleanUp[] = [
      async () => await setLocale(original.user.locale),
    ];
    try {
      const surfaces = await prepareSurfaces({
        request: account.request,
        set,
        cleanUps,
      });
      const evidence = [];
      for (const { locale, browserLocale, messages } of LANGUAGES) {
        await setLocale(locale);
        const options = {
          baseURL,
          storageState: await account.storageState(),
          locale: browserLocale,
          viewport: VIEWPORT,
        };
        const cold = await browser.newContext({
          ...options,
          javaScriptEnabled: false,
        });
        const live = await browser.newContext(options);
        try {
          await Promise.all(
            [cold, live].map(
              async (context) =>
                await setPresentationPrefs({
                  context,
                  url: baseURL,
                  patch: { sidebarOpen: true, visitorLocale: locale },
                }),
            ),
          );
          const serverPage = await cold.newPage();
          const page = await live.newPage();
          const errors = createBrowserErrorCollector();
          const detach = errors.trackPage(page);
          try {
            for (const surface of surfaces) {
              await serverPage.goto(surface.path);
              // The server paints every page in the presentation the cookie
              // names, a member page's cold shell (whose root does not load
              // there) included, so hydration never flips its language.
              const serverDocumentLanguage = await serverPage
                .locator("html")
                .getAttribute("lang");
              expect(serverDocumentLanguage).toBe(locale);
              await expect(
                serverPage.locator(surface.landmarks.heading),
              ).toBeVisible();
              const server = await captureLandmarks(
                serverPage,
                surface.landmarks,
              );
              await page.goto(surface.path);
              await expect(page.locator("html")).toHaveAttribute(
                "lang",
                locale,
              );
              const busy = page.locator(surface.busy);
              const content = page.locator(surface.loaded).first();
              await expect(content).toBeVisible();
              // The capture reads every landmark once, so each is awaited.
              for (const landmark of Object.values(surface.landmarks)) {
                await expect(page.locator(landmark).first()).toBeVisible();
              }
              await expect(busy).toHaveCount(0);
              const loaded = await captureLandmarks(page, surface.landmarks);

              if (surface.type === "steady") {
                evidence.push({
                  locale,
                  route: surface.path,
                  serverDocumentLanguage,
                  server,
                  loaded,
                });
                continue;
              }
              const next =
                surface.type === "date"
                  ? page.getByRole("button", {
                      name: surface.nextLabel(messages),
                      exact: true,
                    })
                  : page.getByPlaceholder(surface.filter(messages));
              if (surface.type === "filter") {
                await page
                  .getByRole("button", {
                    name: surface.fold(messages),
                    exact: true,
                  })
                  .click();
              }
              await expect(next).toBeEnabled();
              if (surface.type === "filter") {
                await waitForStableGeometry(
                  page,
                  page.locator(Object.values(surface.landmarks).join(", ")),
                );
              }
              // The open fold stands over the entries, so the page that
              // reloads is measured against itself as it stands now.
              const ready = await captureLandmarks(page, surface.landmarks);
              const isDataRequest = (url: URL) =>
                url.pathname === surface.apiPath;
              const gate = Promise.withResolvers<undefined>();
              await page.route(isDataRequest, async (route) => {
                await gate.promise;
                await route.continue();
              });
              try {
                if (surface.type === "date") {
                  await next.click();
                } else {
                  await next.fill("workspace");
                }
                await expect(busy).toBeVisible();
                await expect(next).toBeEnabled();
                const pending = await captureLandmarks(page, surface.landmarks);
                gate.resolve(undefined);
                await expect(content).toBeVisible();
                await expect(busy).toHaveCount(0);
                const stepped = await captureLandmarks(page, surface.landmarks);
                evidence.push({
                  locale,
                  route: surface.path,
                  serverDocumentLanguage,
                  server,
                  loaded,
                  ready,
                  pending,
                  stepped,
                });
              } finally {
                gate.resolve(undefined);
                await page.unroute(isDataRequest);
              }
            }
            errors.assertEmpty(
              `unexpected browser errors with ${locale} loading views`,
            );
          } finally {
            detach();
          }
        } finally {
          await Promise.all([cold.close(), live.close()]);
        }
      }
      return { viewport: VIEWPORT, evidence };
    } finally {
      await runCleanUps(cleanUps);
    }
  } finally {
    await account.close();
  }
};
