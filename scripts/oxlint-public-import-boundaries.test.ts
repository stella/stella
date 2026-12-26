import { panic } from "better-result";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import config from "../oxlint.config.ts";
import { readScopes, scopeMatches } from "./oxlint-config-scopes.ts";

// Which modules a page or route open to everyone may import. The probes live
// in a temporary tree laid out like the repository, linted with the real
// `no-restricted-imports` scopes and nothing else.

const repositoryRoot = path.resolve(import.meta.dir, "..");
const diagnosticReport = v.object({
  diagnostics: v.array(v.object({ code: v.string(), filename: v.string() })),
});

const importOf = (module: string, name = "value") =>
  `import { ${name} } from "${module}";\nexport { ${name} };\n`;
const PROTECTED = importOf("@/routes/_protected.workspaces/$workspaceId/view");
const FACTORIES = "@/api/lib/api-handlers";
const SEO_FILES = [
  "apps/web/src/routes/robots[.]txt.ts",
  "apps/web/src/routes/sitemap[.]xml.ts",
  "apps/web/src/routes/sitemaps/probe.ts",
  "apps/web/src/lib/public-law-sitemap.ts",
  "apps/web/src/features/statutes/statute-sitemap.ts",
];
const PUBLIC_ROUTES = "apps/api/src/handlers/probe/public-routes.ts";
const SIGNED_IN_ROUTES = "apps/api/src/handlers/probe/routes.ts";

type Probe = { file: string; source: string };
const probe = (file: string, source: string): Probe => ({ file, source });

const REFUSED: Record<string, Probe> = {
  ...Object.fromEntries(
    [
      "apps/web/src/routes/law/route.tsx",
      "apps/web/src/routes/law/-components/public-law-shell.tsx",
      "apps/web/src/features/case-law/components/case-viewer/decision-workspace.tsx",
    ].flatMap((file) =>
      ["@/lib/auth", "@/lib/auth-queries", "@/routes/-auth-context"].map(
        (source) => [`${file}, ${source}`, probe(file, importOf(source))],
      ),
    ),
  ),
  "a public law route, protected code": probe(
    "apps/web/src/routes/law/probe.tsx",
    PROTECTED,
  ),
  "a public law route, the API client": probe(
    "apps/web/src/routes/law/probe.tsx",
    importOf("@/lib/api", "api"),
  ),
  "the shared case-law feature, protected code": probe(
    "apps/web/src/features/case-law/probe.ts",
    PROTECTED,
  ),
  ...Object.fromEntries(
    SEO_FILES.flatMap((file) => [
      [`${file}, protected code`, probe(file, PROTECTED)],
      [
        `${file}, the session context`,
        probe(file, importOf("@/routes/-auth-context")),
      ],
      [
        `${file}, the auth client`,
        probe(file, importOf("@/lib/auth-client", "authClient")),
      ],
      [
        `${file}, signed-in queries`,
        probe(file, importOf("@/routes/-queries", "sessionOptions")),
      ],
      [`${file}, API internals`, probe(file, importOf("@/api/lib/limits"))],
    ]),
  ),
  "a public API route, a signed-in handler": probe(
    PUBLIC_ROUTES,
    importOf(FACTORIES, "createSafeHandler"),
  ),
  "a public API route, an account handler": probe(
    PUBLIC_ROUTES,
    importOf(FACTORIES, "createSafeSessionHandler"),
  ),
  "a public API route, the auth server": probe(
    PUBLIC_ROUTES,
    importOf("@/api/lib/auth", "getAuth"),
  ),
  "a public API route, the root database": probe(
    PUBLIC_ROUTES,
    importOf("@/api/db/root", "rootDb"),
  ),
};

// The same imports beside those files, so a refusal above is the boundary's.
const ACCEPTED: Record<string, Probe> = {
  "a signed-in page, protected code": probe(
    "apps/web/src/routes/_protected.probe.tsx",
    PROTECTED,
  ),
  "the shared case-law feature, the API client": probe(
    "apps/web/src/features/case-law/probe.ts",
    importOf("@/lib/api", "api"),
  ),
  "a signed-in API route, a signed-in handler": probe(
    SIGNED_IN_ROUTES,
    importOf(FACTORIES, "createSafeHandler"),
  ),
  "a public API route, an anonymous handler": probe(
    PUBLIC_ROUTES,
    importOf(FACTORIES, "createSafePublicHandler"),
  ),
};

/** What the last scope that names the rule sets for a file, as the linter reads it. */
const settingFor = (rule: string, file: string) =>
  readScopes(config).findLast(
    (scope) => rule in scope.rules && scopeMatches(scope, file),
  )?.rules[rule];

// Their own tests show what these rules refuse. The registry check is content
// with a rule that is on somewhere, so this holds where it must be on.
test.each([
  {
    rule: "public-case-law-db-boundary/public-case-law-db-boundary",
    file: "apps/api/src/handlers/case-law/decisions/new-read.ts",
    setting: "error",
  },
  {
    rule: "public-case-law-db-boundary/public-case-law-db-boundary",
    file: "apps/api/src/lib/new-module/new-read.ts",
    setting: "error",
  },
  {
    rule: "no-beforeload-redirect/no-beforeload-redirect",
    file: "apps/web/src/routes/_protected.new-page.tsx",
    setting: "error",
  },
  {
    rule: "no-beforeload-redirect/no-beforeload-redirect",
    file: "apps/web/src/routes/auth/new-page.tsx",
    setting: "error",
  },
  // Without `requireTranslationUsage`, so a file that translates nothing yet
  // is checked too.
  {
    rule: "no-untranslated-jsx-literal/no-untranslated-jsx-literal",
    file: "apps/web/src/components/new-panel.tsx",
    setting: ["error", { allowedText: ["Anthropic", "Google AI", "OpenAI"] }],
  },
  {
    rule: "no-untranslated-jsx-literal/no-untranslated-jsx-literal",
    file: "packages/mcp-apps/src/new-app/app.tsx",
    setting: ["error", { allowedText: ["stella"] }],
  },
  // Rendered on the server, so a redirect there answers the request.
  {
    rule: "no-beforeload-redirect/no-beforeload-redirect",
    file: "apps/web/src/routes/law/new-page.tsx",
    setting: "off",
  },
])("$rule is $setting for $file", ({ rule, file, setting }) => {
  expect(settingFor(rule, file)).toEqual(setting);
});

test("pages and routes open to everyone cannot import signed-in code", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stella-public-import-"));
  try {
    const scopes = readScopes(config)
      .filter(({ rules }) => "no-restricted-imports" in rules)
      .map(({ files, excludeFiles, rules }) => ({
        files,
        excludeFiles,
        rules: { "no-restricted-imports": rules["no-restricted-imports"] },
      }));
    const probes = Object.entries({ ...REFUSED, ...ACCEPTED });
    // Several probes share a path, so each gets a tree and a config of its own.
    const refusedOf = async ([name, { file, source }]: [string, Probe]) => {
      const tree = await mkdtemp(path.join(directory, "probe-"));
      const configFile = path.join(tree, "oxlint.config.ts");
      await Bun.write(path.join(tree, file), source);
      await Bun.write(
        configFile,
        `export default ${JSON.stringify({ categories: { correctness: "off" }, overrides: scopes })};`,
      );
      const lint = Bun.spawn(
        [
          "bun",
          "lint",
          "--no-script",
          "--flavor=oxlint",
          "-c",
          configFile,
          "--format",
          "json",
          path.join(tree, file),
        ],
        { cwd: repositoryRoot, stderr: "pipe", stdout: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(lint.stdout).text(),
        new Response(lint.stderr).text(),
        lint.exited,
      ]);
      if (![0, 1].includes(exitCode) || stderr.includes("Failed to load")) {
        panic(`${name}: the linter did not run: ${stderr}`);
      }
      const { diagnostics } = v.parse(diagnosticReport, JSON.parse(stdout));
      return diagnostics.some(
        ({ code }) => code === "eslint(no-restricted-imports)",
      )
        ? [name]
        : [];
    };
    const refused: string[] = [];
    for (const entry of probes) {
      refused.push(...(await refusedOf(entry)));
    }
    expect(refused.toSorted()).toEqual(Object.keys(REFUSED).toSorted());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
