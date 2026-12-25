import { expect } from "@playwright/test";
import type { Browser } from "@playwright/test";
import * as v from "valibot";

import cs from "../../src/i18n/langs/cs.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDelete, apiPost, apiPut, E2E_API_ORIGIN } from "./api";
import { setPresentationPrefs } from "./presentation-prefs";
import { captureLandmarks, waitForStableGeometry } from "./stable-geometry";
import { createBrowserErrorCollector } from "./test";

const VIEWPORT = { width: 1440, height: 900 };
const LANGUAGES = [
  { locale: "en", browserLocale: "en-US", messages: en },
  { locale: "cs", browserLocale: "cs-CZ", messages: cs },
] as const;
type CommonSurface = {
  path: string;
  busy: string;
  landmarks: Readonly<Record<string, string>>;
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
    landmarks: {
      heading: "thead",
      table: "table",
      firstRow: "tbody tr",
    },
  },
  {
    type: "steady",
    path: `/contacts/${contactId}`,
    busy: "h1 [data-slot=face-label-skeleton]",
    landmarks: {
      heading: "h1",
      firstSection: "section",
      secondSection: "section ~ section",
    },
  },
  {
    type: "steady",
    path: "/inbox",
    busy: "[data-slot=entity-view-kanban-pending], [data-slot=entity-view-table-pending]",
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
    landmarks: {
      instructions: "[data-slot=skill-editor-instructions]",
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
    landmarks: {
      heading: "[data-slot=intelligence-library-toolbar]",
      firstGroup: "[data-slot=intelligence-library] > *",
    },
  },
  {
    type: "steady",
    path: "/knowledge/clauses",
    busy: "[data-slot=knowledge-rows-pending]",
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
    landmarks: {
      heading: "h1",
      header: "div:has(> div > h1)",
      firstRow: "[data-slot=style-set-list] > li",
    },
  },
] as const satisfies readonly LoadingSurface[];

/** The fixed surfaces a set measures (the contacts set builds its own). */
const surfaceSet = (set: "time-admin" | "knowledge") =>
  set === "knowledge" ? KNOWLEDGE_SURFACES : SURFACES;

type MeasureLoadingGeometryOptions = {
  browser: Browser;
  baseURL: string;
  storageState: string;
  /** Which surfaces to measure: time and admin, inbox and contacts, the
   *  Knowledge sections, or a Knowledge skill's page. */
  set?: "time-admin" | "contacts" | "knowledge" | "knowledge-skill" | undefined;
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

    const contact =
      set === "contacts"
        ? v.parse(
            v.object({ id: v.string() }),
            await apiPut(account.request, "/contacts", {
              type: "organization",
              displayName: "Geometry fixture s.r.o.",
              organizationName: "Geometry fixture s.r.o.",
            }),
          )
        : null;
    const skill =
      set === "knowledge-skill"
        ? v.parse(
            v.object({ id: v.string() }),
            await apiPost(account.request, "/skills", {
              scope: "private",
              name: "Geometry fixture skill",
              description: "Geometry fixture",
              body: "Fixture instructions.",
            }),
          )
        : null;
    // The clause library shows its toolbar and categories once it holds one.
    const clause =
      set === "knowledge"
        ? v.parse(
            v.object({ id: v.string() }),
            await apiPut(account.request, "/clauses", {
              title: "Geometry fixture clause",
              body: [{ text: "Fixture clause text." }],
            }),
          )
        : null;
    // The fixture's own surfaces, where the set made one.
    const fixtureSurfaces = (): readonly LoadingSurface[] | null => {
      if (contact !== null) {
        return contactSurfaces(contact.id);
      }
      if (skill !== null) {
        return skillSurfaces(skill.id);
      }
      return null;
    };
    const surfaces =
      fixtureSurfaces() ??
      surfaceSet(set === "knowledge" ? "knowledge" : "time-admin");
    const evidence = [];
    try {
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
              await expect(busy).toHaveCount(0);
              // No busy marker also holds before a surface starts to load, so
              // every landmark the capture reads once is awaited first.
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
      try {
        await setLocale(original.user.locale);
      } finally {
        if (contact !== null) {
          await apiDelete(account.request, `/contacts/${contact.id}`);
        }
        if (skill !== null) {
          await apiDelete(account.request, `/skills/${skill.id}`);
        }
        if (clause !== null) {
          await apiDelete(account.request, `/clauses/${clause.id}`);
        }
      }
    }
  } finally {
    await account.close();
  }
};
