import { randomUUID } from "node:crypto";

import type { TestWorkspace } from "./workspace";

const NONEXISTENT_VERIFICATION_CODE = "abcdmnp239";

export type RouteExpectation =
  | { kind: "rendersInPlace" }
  | { kind: "redirectsTo"; to: string }
  | { kind: "settles" };

// Runtime fixtures every dynamic route path is resolved against. Populated once
// in beforeAll and shared across the per-route test cases.
export type SmokeWorld = {
  workspace: TestWorkspace;
  contactId: string;
  documentRoute: { entityId: string; path: string };
  correspondenceId: string;
};

// A route case declared at collection time. `path` is a function so dynamic
// routes (workspace/contact/document ids) resolve against the beforeAll world
// when the case actually runs, while templates stay static so the per-route
// `test()` cases and the coverage assertion can be built before setup runs.
export type SmokeRouteDef = {
  template: string;
  path: (world: SmokeWorld) => string;
  settleMs?: number;
  expectation?: RouteExpectation;
};

const staticRoute = (
  template: string,
  extra: Omit<SmokeRouteDef, "template" | "path"> = {},
): SmokeRouteDef => ({ template, path: () => template, ...extra });

// Every authenticated route smoked, one case each. Order is the walk order; the
// heavy document route stays last. Kept as declarations (not live SmokeRoutes)
// so each route is its own `test()` with its own timeout instead of one 300s
// mega-test whose budget any single slow or dev-server-stalled route can blow.
export const SMOKE_ROUTE_DEFS: readonly SmokeRouteDef[] = [
  staticRoute("/chat"),
  {
    template: "/chat/$threadId",
    path: () => `/chat/${randomUUID()}`,
  },
  staticRoute("/chat/new", { expectation: { kind: "settles" } }),
  staticRoute("/chat/history"),
  staticRoute("/contacts"),
  staticRoute("/knowledge"),
  staticRoute("/knowledge/clauses"),
  // Reachable in dev/staging (playbooks preview gate is open there); redirects
  // to /knowledge only in production where the flag is off.
  staticRoute("/knowledge/playbooks"),
  staticRoute("/knowledge/styles"),
  staticRoute("/knowledge/templates"),
  staticRoute("/knowledge/tools"),
  // The page names its chat in the address once it has opened it.
  staticRoute("/knowledge/tools/skills/new", {
    expectation: { kind: "settles" },
  }),
  staticRoute("/settings", {
    expectation: { kind: "redirectsTo", to: "/settings/account/profile" },
  }),
  staticRoute("/settings/account/activity", {
    expectation: { kind: "redirectsTo", to: "/settings/account/profile" },
  }),
  staticRoute("/settings/account/beta", {
    expectation: { kind: "redirectsTo", to: "/settings/account/profile" },
  }),
  staticRoute("/settings/account/connections"),
  staticRoute("/settings/account/desktop", {
    expectation: { kind: "redirectsTo", to: "/settings/account/connections" },
  }),
  staticRoute("/settings/account/memory", {
    expectation: { kind: "redirectsTo", to: "/settings/account/profile" },
  }),
  staticRoute("/settings/account/notifications"),
  staticRoute("/settings/account/profile"),
  staticRoute("/settings/organization", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/general",
    },
  }),
  staticRoute("/settings/organization/activity", {
    expectation: { kind: "redirectsTo", to: "/settings/account/profile" },
  }),
  staticRoute("/settings/organization/general"),
  staticRoute("/settings/organization/ai"),
  staticRoute("/settings/organization/matters"),
  staticRoute("/settings/organization/security"),
  staticRoute("/settings/organization/tools"),
  staticRoute("/settings/organization/connections", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/sharepoint",
    },
  }),
  staticRoute("/settings/organization/sharepoint"),
  staticRoute("/settings/organization/models"),
  staticRoute("/settings/organization/anonymization"),
  staticRoute("/settings/organization/audit-logs"),
  staticRoute("/settings/organization/catalogue", {
    expectation: { kind: "redirectsTo", to: "/knowledge/tools" },
  }),
  staticRoute("/settings/organization/document-types"),
  staticRoute("/settings/organization/matter-numbering"),
  staticRoute("/settings/organization/billing", {
    expectation: { kind: "settles" },
  }),
  staticRoute("/settings/organization/members"),
  staticRoute("/settings/organization/sso"),
  staticRoute("/settings/organization/two-factor"),
  // The seeded deployment sells no plans.
  staticRoute("/settings/organization/usage", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/general",
    },
  }),
  staticRoute("/admin", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/general",
    },
  }),
  staticRoute("/admin/general", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/general",
    },
  }),
  staticRoute("/admin/tools", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/tools",
    },
  }),
  staticRoute("/admin/connections", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/sharepoint",
    },
  }),
  staticRoute("/admin/sso", {
    expectation: { kind: "redirectsTo", to: "/settings/organization/sso" },
  }),
  staticRoute("/admin/two-factor", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/two-factor",
    },
  }),
  staticRoute("/admin/ai", {
    expectation: { kind: "redirectsTo", to: "/settings/organization/models" },
  }),
  staticRoute("/admin/anonymization", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/anonymization",
    },
  }),
  staticRoute("/admin/audit-logs", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/audit-logs",
    },
  }),
  staticRoute("/admin/catalogue", {
    expectation: { kind: "redirectsTo", to: "/knowledge/tools" },
  }),
  staticRoute("/admin/document-types", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/document-types",
    },
  }),
  staticRoute("/admin/matter-numbering", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/matter-numbering",
    },
  }),
  staticRoute("/admin/billing", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/billing",
    },
  }),
  staticRoute("/admin/members", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/members",
    },
  }),
  staticRoute("/admin/usage", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/general",
    },
  }),
  staticRoute("/inbox"),
  staticRoute("/workspaces"),
  {
    template: "/chat/workspaces/$workspaceId/$threadId",
    path: (world) => `/chat/workspaces/${world.workspace.id}/${randomUUID()}`,
  },
  {
    template: "/chat/workspaces/$workspaceId/new",
    path: (world) => `/chat/workspaces/${world.workspace.id}/new`,
    expectation: { kind: "settles" },
  },
  {
    template: "/workspaces/$workspaceId",
    path: (world) => `/workspaces/${world.workspace.id}`,
    expectation: { kind: "redirectsTo", to: "" },
  },
  {
    template: "/workspaces/$workspaceId/expenses",
    path: (world) => `/workspaces/${world.workspace.id}/expenses`,
  },
  {
    template: "/workspaces/$workspaceId/invoices",
    path: (world) => `/workspaces/${world.workspace.id}/invoices`,
  },
  {
    // The baseline caller has no list grant, so the route answers the shared
    // not-found page in place, the same as an unknown link. Granted rendering is
    // covered by the route gate tests.
    template: "/workspaces/$workspaceId/lists",
    path: (world) => `/workspaces/${world.workspace.id}/lists`,
    expectation: { kind: "rendersInPlace" },
  },
  {
    template: "/workspaces/$workspaceId/timesheets",
    path: (world) => `/workspaces/${world.workspace.id}/timesheets`,
  },
  {
    template: "/workspaces/$workspaceId/$viewId",
    path: (world) =>
      `/workspaces/${world.workspace.id}/${world.workspace.viewId}`,
  },
  {
    template: "/contacts/$contactId",
    path: (world) => `/contacts/${world.contactId}`,
  },
  {
    template: "/workspaces/$workspaceId/$viewId/document",
    path: (world) => world.documentRoute.path,
    settleMs: 2000,
  },
  // Routes are partitioned round-robin into serial groups whose shared state
  // (threads, contacts created by earlier routes) shapes the recorded network
  // baseline. Append new routes here so existing routes keep their group.
  staticRoute("/contacts/import"),
  {
    template: "/verify/$code",
    path: () => `/verify/${NONEXISTENT_VERIFICATION_CODE}`,
  },
  {
    template: "/workspaces/$workspaceId/correspondence/$correspondenceId",
    path: (world) =>
      `/workspaces/${world.workspace.id}/correspondence/${world.correspondenceId}`,
  },
  staticRoute("/time"),
  staticRoute("/settings/organization/number-series", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/billing",
    },
  }),
  staticRoute("/admin/number-series", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/billing",
    },
  }),
  {
    template: "/workspaces/$workspaceId/invoices/new",
    path: (world) => `/workspaces/${world.workspace.id}/invoices/new`,
  },
  staticRoute("/time/approvals"),
  staticRoute("/time/report"),
  staticRoute("/settings/account/security"),
  staticRoute("/settings/organization/dictation"),
  staticRoute("/admin/dictation", {
    expectation: {
      kind: "redirectsTo",
      to: "/settings/organization/dictation",
    },
  }),
  staticRoute("/knowledge/library"),
  {
    template: "/workspaces/$workspaceId/saved-drafts",
    path: (world) => `/workspaces/${world.workspace.id}/saved-drafts`,
  },
];

// The routes the phone layout walk visits. Redirect aliases are skipped: each
// target is its own entry in the table.
export const PHONE_ROUTE_DEFS: readonly SmokeRouteDef[] =
  SMOKE_ROUTE_DEFS.filter((def) => def.expectation?.kind !== "redirectsTo");

/** The validated scale fixture grants lists to both measured organizations. */
// These routes need richer domain setup than cheap route smoke should own.
// Keeping them explicit means a newly added authenticated route fails the
// coverage assertion until it is either smoked or deliberately placed here.
export const INTENTIONALLY_NOT_SMOKED = new Set([
  // Requires a connected desktop registry account and a real company record.
  "/knowledge/company-formats/$registry/$companyId",
  // Requires an ingested library work and processed edition.
  "/knowledge/library/$workId/$editionId",
  // A file download handler, not a page.
  "/knowledge/tools/$entry/download",
  // Opens one of the organization's skills; agent-skills.spec.ts creates one
  // and drives its editor there.
  "/knowledge/tools/skills/$skillId",
  // Needs a published skill with a draft; agent-skills.spec.ts makes one.
  "/knowledge/tools/skills/$skillId/changes",
  // Requires a served regulator guidance document; the smoke world has none.
  "/guidance/$guidanceId",
  "/workspaces/$workspaceId/invoices/$invoiceId",
  "/workspaces/$workspaceId/reports/$exportId",
]);
