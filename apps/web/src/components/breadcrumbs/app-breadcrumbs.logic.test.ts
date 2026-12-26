import { expect, test } from "bun:test";

import {
  routePresentation,
  routePresentationWithSearchOrigin,
  routePresentationWithSearchView,
} from "@/routes/-route-presentation";

import {
  declaredBreadcrumbs,
  trailEndsAtMatter,
} from "./app-breadcrumbs.logic";

test("breadcrumbs follow route metadata, including the beta settings page", () => {
  const breadcrumbs = declaredBreadcrumbs([
    {
      routeId: "/settings",
      staticData: {
        presentation: routePresentation({
          type: "label",
          labelKey: "common.settings",
          to: "/settings",
        }),
      },
    },
    {
      routeId: "/settings/account/beta",
      staticData: {
        presentation: routePresentation({
          type: "label",
          labelKey: "settings.account.beta",
          to: "/settings/account/beta",
        }),
      },
    },
  ]);

  expect(breadcrumbs.map(({ decision }) => decision)).toEqual([
    { type: "label", labelKey: "common.settings", to: "/settings" },
    {
      type: "label",
      labelKey: "settings.account.beta",
      to: "/settings/account/beta",
    },
  ]);
});

test("explicit inherit and none decisions add no crumb", () => {
  expect(
    declaredBreadcrumbs([
      {
        routeId: "/inherited",
        staticData: { presentation: routePresentation({ type: "inherit" }) },
      },
      {
        routeId: "/none",
        staticData: { presentation: routePresentation({ type: "none" }) },
      },
    ]),
  ).toEqual([]);
});

test("detail routes can restore the crumb for an escaped layout", () => {
  const breadcrumbs = declaredBreadcrumbs([
    {
      routeId: "/knowledge",
      staticData: {
        presentation: routePresentation({
          type: "label",
          labelKey: "navigation.knowledge",
          to: "/knowledge",
        }),
      },
    },
    {
      routeId: "/knowledge/tools_/$entry",
      staticData: {
        presentation: routePresentation(
          { type: "knowledge-detail", detail: "skill" },
          {
            type: "label",
            labelKey: "knowledge.sections.tools.title",
            to: "/knowledge/tools",
          },
        ),
      },
    },
  ]);

  expect(breadcrumbs.map(({ decision }) => decision)).toEqual([
    {
      type: "label",
      labelKey: "navigation.knowledge",
      to: "/knowledge",
    },
    {
      type: "label",
      labelKey: "knowledge.sections.tools.title",
      to: "/knowledge/tools",
    },
    { type: "knowledge-detail", detail: "skill" },
  ]);
});

test("a page opened from a record elsewhere stands under that record", () => {
  const trail = (search: unknown) =>
    declaredBreadcrumbs([
      {
        routeId: "/knowledge",
        staticData: {
          presentation: routePresentation({
            type: "label",
            labelKey: "navigation.knowledge",
            to: "/knowledge",
          }),
        },
      },
      {
        routeId: "/knowledge/company-formats/$registry/$companyId",
        search,
        staticData: {
          presentation: routePresentationWithSearchOrigin(
            { type: "knowledge-detail", detail: "company" },
            { origin: "contact", param: "contact" },
          ),
        },
      },
    ]).map(({ decision }) => decision);

  expect(trail({})).toEqual([
    { type: "label", labelKey: "navigation.knowledge", to: "/knowledge" },
    { type: "knowledge-detail", detail: "company" },
  ]);
  expect(trail({ contact: "11111111-1111-4111-8111-111111111111" })).toEqual([
    { type: "label", labelKey: "navigation.contacts", to: "/contacts" },
    { type: "search-origin", origin: "contact" },
    { type: "knowledge-detail", detail: "company" },
  ]);
});

const matterMatch = {
  routeId: "/_protected/workspaces/$workspaceId",
  staticData: {
    presentation: routePresentation({ type: "entity", entity: "matter" }),
  },
};

test("the header stands for the matter on its own pages, not under a document", () => {
  const matterIndex = {
    routeId: "/_protected/workspaces/$workspaceId/",
    staticData: { presentation: routePresentation({ type: "inherit" }) },
  };
  const document = {
    routeId: "/_protected/workspaces/$workspaceId/$viewId/document",
    staticData: {
      presentation: routePresentation({ type: "entity", entity: "pdf" }),
    },
  };

  const timesheets = {
    routeId: "/_protected/workspaces/$workspaceId/timesheets",
    staticData: {
      presentation: routePresentation({
        type: "label",
        labelKey: "billing.timeAndExpenses",
        to: "/workspaces/$workspaceId/timesheets",
      }),
    },
  };

  expect(trailEndsAtMatter([matterMatch, matterIndex])).toBe(true);
  expect(trailEndsAtMatter([matterMatch, timesheets])).toBe(true);
  expect(trailEndsAtMatter([timesheets])).toBe(false);
  expect(trailEndsAtMatter([matterMatch, document])).toBe(false);
  expect(trailEndsAtMatter([])).toBe(false);
});

test("a view the route's search opens is the last crumb only while it is open", () => {
  const ssoMatch = (search: unknown) => ({
    routeId: "/settings/organization/sso",
    search,
    staticData: {
      presentation: routePresentationWithSearchView(
        {
          type: "label",
          labelKey: "settings.organization.sso.title",
          to: "/settings/organization/sso",
        },
        { view: "sso-setup", param: "setup" },
      ),
    },
  });

  expect(
    declaredBreadcrumbs([ssoMatch({ setup: "entra" })]).map(
      ({ decision }) => decision.type,
    ),
  ).toEqual(["label", "search-view"]);
  expect(
    declaredBreadcrumbs([ssoMatch({ setup: undefined })]).map(
      ({ decision }) => decision.type,
    ),
  ).toEqual(["label"]);
  expect(
    declaredBreadcrumbs([ssoMatch({})]).map(({ decision }) => decision.type),
  ).toEqual(["label"]);
});
