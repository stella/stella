import { isNotFound } from "@tanstack/react-router";
import { Result } from "better-result";
import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import nodePath from "node:path";

import { APIError } from "@/lib/errors/api";
import {
  preloadRouteResource,
  routeResourceResult,
} from "@/lib/errors/route-resource";
import {
  assertRouteNotFoundCensus,
  filesRenderingShell,
  type LayoutNotFoundExemption,
  type RouteNotFoundCensusEntry,
  type RouteParamExemption,
} from "@/lib/errors/route-resource-census";

const ID = "0194d94a-1122-7000-8000-123456789abc";

test("malformed route ids become not found without loading", async () => {
  let loaded = false;
  const result = routeResourceResult({
    ids: ["not-an-id"],
    load: async () => {
      loaded = true;
      return {};
    },
  });

  expect(loaded).toBe(false);
  const outcome = await result;
  expect(Result.isError(outcome)).toBe(true);
  if (Result.isError(outcome)) {
    expect(isNotFound(outcome.error)).toBe(true);
  }
});

for (const status of [403, 404]) {
  test(`HTTP ${status} route resources become not found`, async () => {
    const result = routeResourceResult({
      ids: [ID],
      load: async () => {
        throw new APIError({ status, message: "missing" });
      },
    });

    const outcome = await result;
    expect(Result.isError(outcome)).toBe(true);
    if (Result.isError(outcome)) {
      expect(isNotFound(outcome.error)).toBe(true);
    }
  });
}

test("a preload stops only for a missing resource, and leaves another failure to the page", async () => {
  const preload = async (status: number) =>
    await Result.tryPromise({
      try: async () =>
        await preloadRouteResource({
          fingerprintKey: "test.loader:failure",
          ids: [ID],
          load: async () => {
            throw new APIError({ status, message: "refused" });
          },
          routeTemplate: "/test",
        }),
      catch: (error: unknown) => error,
    });
  const missing = await preload(404);
  expect(Result.isError(missing) && isNotFound(missing.error)).toBe(true);
  expect(Result.isOk(await preload(503))).toBe(true);
});

test("a successful response that names no resource becomes not found", async () => {
  const result = routeResourceResult({
    ids: [ID],
    load: async () => ({ exists: false }),
    exists: ({ exists }) => exists,
  });

  const outcome = await result;
  expect(Result.isError(outcome)).toBe(true);
  if (Result.isError(outcome)) {
    expect(isNotFound(outcome.error)).toBe(true);
  }
});

test("other loader failures are preserved", async () => {
  const failure = new APIError({ status: 500, message: "failed" });
  const result = routeResourceResult({
    ids: [ID],
    load: async () => {
      throw failure;
    },
  });

  const outcome = await result;
  expect(Result.isError(outcome)).toBe(true);
  if (Result.isError(outcome)) {
    expect(outcome.error).toBe(failure);
  }
});

const RESOURCE_PATHS: ReadonlySet<string> = new Set([
  "/_protected/chat/$threadId",
  "/_protected/chat/workspaces/$workspaceId/$threadId",
  "/_protected/contacts/$contactId",
  "/_protected/guidance/$guidanceId",
  "/_protected/workspaces/$workspaceId",
  "/_protected/workspaces/$workspaceId/$viewId",
  "/_protected/workspaces/$workspaceId/correspondence/$correspondenceId",
  "/_protected/workspaces/$workspaceId/invoices/$invoiceId",
  "/_protected/workspaces/$workspaceId/reports/$exportId",
]);

const PARAM_EXEMPTIONS = [
  {
    path: "/_protected/verify/$code",
    reason:
      "The one-time code is not a resource id and has route-specific expiry handling.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/$viewId/",
    reason: "The sibling $viewId layout owns and validates both resource ids.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/$viewId/document",
    reason:
      "The parent workspace and view loaders validate the path resources; entity is a search parameter.",
  },
  {
    path: "/_protected/chat/workspaces/$workspaceId/new",
    reason:
      "The parent workspace loader validates the inherited resource id before this creation leaf runs.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/lists",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/timesheets",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/workflows",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/expenses",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/invoices",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/_protected/workspaces/$workspaceId/invoices/new",
    reason:
      "The parent workspace layout owns and validates the inherited resource id.",
  },
  {
    path: "/auth/accept-invitation/$invitationId",
    reason:
      "Better Auth invitation tokens are opaque, and the page says itself when one is no longer open.",
  },
  {
    path: "/knowledge/company-formats/$registry/$companyId",
    reason:
      "Registry and company identifiers are external catalogue keys rather than application resource ids.",
  },
  {
    path: "/knowledge/templates_/catalogue/$packId/$templateId",
    reason:
      "Catalogue pack and template identifiers are static slugs resolved by the catalogue loader.",
  },
  {
    path: "/knowledge/tools_/$entry",
    reason:
      "Tool entries are static slugs with a dedicated not-found presentation on this leaf route.",
  },
  {
    path: "/knowledge/tools_/skills/$skillId",
    reason:
      "The route refuses anything but a UUID; the skill editor owns the state of a skill the organization does not have.",
  },
  {
    path: "/knowledge/tools_/skills/$skillId_/changes",
    reason:
      "The route refuses anything but a UUID; the review page owns the state of a skill the organization does not have.",
  },
  {
    path: "/law/$country/cases/$court/$language/$slug",
    reason:
      "Public-law parameters are canonical external slugs handled by the public decision loader.",
  },
  {
    path: "/law/$country/cases/$court/$slug",
    reason:
      "Public-law parameters are canonical external slugs handled by the public decision loader.",
  },
  {
    path: "/law/$country/statutes/$slug/v/$version",
    reason:
      "Public statute slugs and versions are canonical external identifiers.",
  },
  {
    path: "/law/$country/",
    reason:
      "The country code is a public-law namespace rather than a resource id.",
  },
  {
    path: "/law/$country/courts/$",
    reason:
      "Court, period and page segments are canonical public-law paths; the hub loader answers notFound for anything else.",
  },
  {
    path: "/law/$country/statutes/",
    reason:
      "The country code is a public-law namespace rather than a resource id.",
  },
  {
    path: "/law/$country/statutes/$slug/",
    reason:
      "The statute slug is a canonical external identifier resolved by the public-law loader.",
  },
  {
    path: "/law/cases/research/$tableId",
    reason:
      "This retired opaque table URL is a redirect-only compatibility leaf.",
  },
  {
    path: "/tools/$slug",
    reason:
      "Public tool slugs resolve from a static registry and have a dedicated leaf not-found component.",
  },
  {
    path: "/knowledge/library_/$workId/$editionId",
    reason:
      "Internal library reader resolves work and edition inside its member-only query and renders not-found feedback inline.",
  },
] as const satisfies readonly RouteParamExemption[];

const LAYOUT_NOT_FOUND_EXEMPTIONS = [
  {
    path: "/_protected/settings",
    reason:
      "A stale settings link lands on the profile page and stays in settings.",
  },
] as const satisfies readonly LayoutNotFoundExemption[];

test("every parameterized route and child-bearing layout has a not-found policy", async () => {
  const routesDirectory = nodePath.join(import.meta.dir, "../../routes");
  const files = await collectRouteFiles(routesDirectory);
  const routeSources = await Promise.all(
    files.map(async (file) => ({
      file,
      source: await readFile(file, "utf-8"),
    })),
  );
  const routes = routeSources.flatMap(({ file, source }) => {
    const path = /createFileRoute\(\s*["']([^"']+)["']/u.exec(source)?.at(1);
    if (path === undefined) {
      return [];
    }
    return [{ file: file.slice(routesDirectory.length + 1), path, source }];
  });
  const shellFiles = filesRenderingShell(await componentSources());
  const entries = routes.map((route) => ({
    ...route,
    rendersShell: shellFiles.has(`routes/${route.file}`),
    hasChildren: routes.some(
      ({ path }) => path !== route.path && path.startsWith(`${route.path}/`),
    ),
  })) satisfies RouteNotFoundCensusEntry[];
  expect(
    entries.flatMap(({ path, rendersShell }) => (rendersShell ? [path] : [])),
  ).toEqual(expect.arrayContaining(["/law", "/tools"]));
  const routerSource = await readFile(
    nodePath.join(import.meta.dir, "../../router.tsx"),
    "utf-8",
  );

  expect(() =>
    assertRouteNotFoundCensus({
      routes: entries,
      resourcePaths: RESOURCE_PATHS,
      exemptions: PARAM_EXEMPTIONS,
      layoutExemptions: LAYOUT_NOT_FOUND_EXEMPTIONS,
      routerSource,
    }),
  ).not.toThrow();
});

test("a file draws the shell itself or through a component that does", () => {
  const files = filesRenderingShell(
    new Map([
      ["law.tsx", "component: () => <LawShell />"],
      ["law-shell.tsx", "export const LawShell = () => <PublicShell />;"],
      [
        "public-shell.tsx",
        "export function PublicShell() { return <WorkspaceShell /> }",
      ],
      ["plain.tsx", "export const Plain = () => <LawShellBar />;"],
    ]),
  );
  expect([...files].toSorted()).toEqual([
    "law-shell.tsx",
    "law.tsx",
    "public-shell.tsx",
  ]);
});

test.each([
  ["the frame itself", "", "component: () => <WorkspaceFrame topBar={bar} />"],
  [
    "a default export",
    "export default function LawShell() { return <WorkspaceShell /> }",
    'import Law from "@/law/shell";\ncomponent: () => <Law />',
  ],
  [
    "a default export by name",
    "const LawShell = () => <WorkspaceShell />;\nexport default LawShell;",
    'import Law from "./law/shell";\ncomponent: () => <Law />',
  ],
  [
    "an export list",
    "const LawShell = () => <WorkspaceShell />;\nexport { LawShell };",
    "component: () => <LawShell />",
  ],
  [
    "a renamed export",
    "const Shell = () => <WorkspaceShell />;\nexport { Shell as LawShell };",
    "component: () => <LawShell />",
  ],
  [
    "a renamed import",
    "export const LawShell = () => <WorkspaceShell />;",
    'import { LawShell as Law } from "@/law/shell";\ncomponent: () => <Law />',
  ],
])(
  "a layout that opens the shell through %s is found",
  (_way, shell, layout) => {
    expect(
      filesRenderingShell(
        new Map([
          ["law.tsx", layout],
          ["law/shell.tsx", shell],
        ]),
      ).has("law.tsx"),
    ).toBe(true);
  },
);

test("the census holds a framed layout to the not-found page without a landmark", () => {
  const census =
    (scope: string, notFound = "", rendersShell = false) =>
    () =>
      assertRouteNotFoundCensus({
        routes: [
          {
            file: "matters.tsx",
            path: "/matters",
            source: `staticData: { appFrame: APP_FRAME_SCOPE.${scope} },${notFound}`,
            hasChildren: true,
            rendersShell,
          },
        ],
        resourcePaths: new Set(),
        exemptions: [],
        layoutExemptions: [],
        routerSource: "defaultNotFoundComponent: DefaultNotFoundComponent",
      });
  for (const scope of ["auth", "member", "knowledge"]) {
    expect(census(scope)).toThrow(/must declare PageNotFound/u);
    expect(
      census(scope, "notFoundComponent: DefaultNotFoundComponent,"),
    ).toThrow(/must declare PageNotFound/u);
    expect(census(scope, "notFoundComponent: PageNotFound,")).not.toThrow();
    expect(census(scope, "notFoundComponent: PageNotFound }")).not.toThrow();
    expect(census(scope, "notFoundComponent: PageNotFoundOld,")).toThrow(
      /must declare PageNotFound/u,
    );
  }
  expect(census("shell", "", true)).toThrow(/must declare PageNotFound/u);
  expect(
    census("shell", "notFoundComponent: PageNotFound,", true),
  ).not.toThrow();
  expect(census("none", "notFoundComponent: PageNotFound,", true)).toThrow(
    /must name the frame scope/u,
  );
  expect(census("shell")).toThrow(/must name the frame scope/u);
  for (const refusal of [
    "throw notFound();",
    "notFound({ throw: true });",
    'notFound({ throw: true, routeId: "/law" });',
    "notFound({\n  data: { reason },\n  throw: true,\n});",
  ]) {
    expect(
      census("shell", `notFoundComponent: PageNotFound, ${refusal}`, true),
    ).toThrow(/must name the root/u);
  }
  for (const refusal of [
    "throw notFound({ routeId: rootRouteId });",
    "notFound({ throw: true, routeId: rootRouteId });",
  ]) {
    expect(
      census("shell", `notFoundComponent: PageNotFound, ${refusal}`, true),
    ).not.toThrow();
  }
  expect(census("none")).not.toThrow();
  expect(census("none", "notFoundComponent: PageNotFound,")).toThrow(
    /must inherit/u,
  );
});

test("the census rejects an unguarded resource route and a layout override", () => {
  const unguardedResource = [
    {
      file: "$matterId.tsx",
      path: "/matters/$matterId",
      source: "loader: async () => ({})",
      hasChildren: false,
      rendersShell: false,
    },
  ] satisfies RouteNotFoundCensusEntry[];
  const redirectingLayout = [
    {
      file: "matters.tsx",
      path: "/matters",
      source: "notFoundComponent: () => redirect({ to: '/' })",
      hasChildren: true,
      rendersShell: false,
    },
  ] satisfies RouteNotFoundCensusEntry[];

  expect(() =>
    assertRouteNotFoundCensus({
      routes: unguardedResource,
      resourcePaths: new Set(["/matters/$matterId"]),
      exemptions: [],
      layoutExemptions: [],
      routerSource: "defaultNotFoundComponent: DefaultNotFoundComponent",
    }),
  ).toThrow(/load resources through/u);
  expect(() =>
    assertRouteNotFoundCensus({
      routes: redirectingLayout,
      resourcePaths: new Set(),
      exemptions: [],
      layoutExemptions: [],
      routerSource: "defaultNotFoundComponent: DefaultNotFoundComponent",
    }),
  ).toThrow(/must inherit/u);
  expect(() =>
    assertRouteNotFoundCensus({
      routes: [],
      resourcePaths: new Set(),
      exemptions: [],
      layoutExemptions: [{ path: "/matters", reason: "gone" }],
      routerSource: "defaultNotFoundComponent: DefaultNotFoundComponent",
    }),
  ).toThrow(/no longer names a layout/u);
});

/** Every component file of the app, by its path below `src`. */
async function componentSources(): Promise<Map<string, string>> {
  const root = nodePath.join(import.meta.dir, "../..");
  const files = [...new Bun.Glob("**/*.tsx").scanSync(root)].filter(
    (file) => !file.endsWith(".test.tsx"),
  );
  return new Map(
    await Promise.all(
      files.map(
        async (file) =>
          [file, await readFile(nodePath.join(root, file), "utf-8")] as const,
      ),
    ),
  );
}

async function collectRouteFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = nodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectRouteFiles(entryPath)));
    } else if (entry.name.endsWith(".tsx") && !entry.name.includes(".test.")) {
      files.push(entryPath);
    }
  }
  return files;
}
