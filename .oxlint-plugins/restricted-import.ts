// One table and one detector for "this import belongs to one owner module".
//
// Each row names the module(s), the exports it restricts (or the whole
// module), the owner files where the import is allowed, and the message
// pointing at the owner. The plugin files named after each rule
// (`no-nanoid.ts`, `no-raw-use-effect.ts`, ...) are thin entry points that
// keep the rule ids stable; the policy lives here.
//
// A restricted export is recognised however it is reached: a named import
// (aliased or not), a namespace or default import read as `ns.X`, `ns["X"]`
// or `<ns.X />`, `const { X } = ns`, `require("m").X`, `(await import("m")).X`,
// `const { X } = await import("m")`, and re-exports (`export { X } from "m"`,
// `export * from "m"`).

import type {
  Context,
  ESTree,
  Ranged,
  Scope,
  Variable,
  VisitorWithHooks,
} from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { type IconEntry, readIconEntries } from "./icon-ownership.ts";
import {
  type AstNode,
  canonicalModuleId,
  dynamicModuleSourceForEnforcement,
  filenameForContext,
  getImportedName,
  getPropertyName,
  invokedCallee,
  isAstNode,
  isFileIn,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  isStringLiteral,
  isTestModuleId,
  memberPropertyName,
  type ModuleMatcher,
  moduleMatches,
  NAMESPACE_IMPORT,
  patternKeyFor,
  repoRelativeFilename,
  type ResolvedImport,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

// --- Table ------------------------------------------------------------------

// Whether an `import type` / `export type` of the module still counts.
const TYPE_ONLY_IMPORTS = {
  allowed: "allowed",
  restricted: "restricted",
} as const;
type TypeOnlyImports =
  (typeof TYPE_ONLY_IMPORTS)[keyof typeof TYPE_ONLY_IMPORTS];

// Whether `import("m")` counts: a lazy boundary is the sanctioned shape for
// some modules, so only their static imports are restricted. `readableOnly`
// restricts dynamic imports too and also reports one whose specifier the
// rule cannot read (a parameter, a call result, a computed string): where a
// scope must be provably free of a module, an unreadable load cannot be
// admitted on trust.
const DYNAMIC_IMPORTS = {
  allowed: "allowed",
  restricted: "restricted",
  readableOnly: "readable-only",
} as const;
type DynamicImports = (typeof DYNAMIC_IMPORTS)[keyof typeof DYNAMIC_IMPORTS];

// Where a restricted export is reported: at the binding that brings it into
// scope, or at each call of it (so a suppression names one call site).
const EXPORT_HIT = { binding: "binding", call: "call" } as const;
type ExportHit = (typeof EXPORT_HIT)[keyof typeof EXPORT_HIT];

type Restriction =
  | {
      type: "module";
      typeOnlyImports: TypeOnlyImports;
      dynamicImports: DynamicImports;
    }
  | { type: "exports"; names: ReadonlySet<string>; hit: ExportHit };

type RestrictedImportEntry = {
  messageId: string;
  message: string;
  modules: readonly ModuleMatcher[];
  restriction: Restriction;
  // Repository paths (or path suffixes) where the import is allowed.
  owners: readonly string[];
};

const BARE_PACKAGE_NEEDLES = new WeakMap<
  Exclude<ModuleMatcher, string>,
  string
>();

// A bare package and every subpath of it (`nanoid`, `nanoid/non-secure`).
const packageWithSubpaths = (name: string) => {
  const matcher = (moduleId: string): boolean =>
    moduleId === name || moduleId.startsWith(`${name}/`);
  BARE_PACKAGE_NEEDLES.set(matcher, name);
  return matcher;
};

const REPO_PATH_PREFIX = /^(?:apps|packages|scripts|\.)\//u;

const barePackageNeedleFor = (matcher: ModuleMatcher): string | null => {
  if (typeof matcher === "string") {
    return REPO_PATH_PREFIX.test(matcher) ? null : matcher;
  }
  return BARE_PACKAGE_NEEDLES.get(matcher) ?? null;
};

const entryCanMatchSource = (
  entry: RestrictedImportEntry,
  text: string,
): boolean => {
  if (text.includes("\\")) {
    return true;
  }
  if (
    entry.restriction.type === "module" &&
    entry.restriction.dynamicImports === DYNAMIC_IMPORTS.readableOnly &&
    text.includes("import")
  ) {
    return true;
  }
  const needles: string[] = [];
  for (const matcher of entry.modules) {
    const needle = barePackageNeedleFor(matcher);
    if (needle === null) {
      return true;
    }
    needles.push(needle);
  }
  return needles.some((needle) => text.includes(needle));
};

// lucide exports every glyph as `X`, `XIcon` and `LucideX`.
const lucideGlyphNames = (glyphs: readonly string[]): ReadonlySet<string> =>
  new Set(glyphs.flatMap((glyph) => [glyph, `${glyph}Icon`, `Lucide${glyph}`]));

// Test support (`asTestRaw` and the other unchecked casts) must not be
// reachable from production modules.
// Parser code and the AST it builds, which a retention projection must not
// reach: the parser directories, the adapters that call them, and the
// legal-ast package.
const PARSER_OR_AST_ROOTS = [
  "apps/api/src/handlers/case-law/ingestion/parsers/",
  "apps/api/src/handlers/case-law/ingestion/adapters/",
  "packages/case-law-adapters/src/",
  "apps/api/src/lib/legal-search/parsers/",
  "packages/case-law-parsers/",
  "packages/legal-ast/",
] as const;
const LEGAL_AST = packageWithSubpaths("@stll/legal-ast");
const CASE_LAW_PARSERS = packageWithSubpaths("@stll/case-law-parsers");
const isParserOrAstModule = (moduleId: string): boolean =>
  LEGAL_AST(moduleId) ||
  CASE_LAW_PARSERS(moduleId) ||
  PARSER_OR_AST_ROOTS.some((root) => moduleId.startsWith(root));

const RETENTION_ORACLE_MODULES = [
  "@stll/case-law-parsers/validate-ast",
  "packages/case-law-parsers/src/validate-ast",
] as const;
const RETENTION_ORACLE_MODULE_FILE =
  "packages/case-law-parsers/src/validate-ast.ts";
const RETENTION_CHECK_MODULE_FILE =
  "apps/api/src/handlers/case-law/ingestion/retention/retention-check.ts";

const SETTINGS_ROUTES = "apps/web/src/routes/_protected.settings";

// The web app's merged catalogs (`langs/<locale>.json`) and its domain
// catalogs (`namespaces/<locale>/<domain>.json`), except the English shell.
const WEB_SHELL_CATALOG = "apps/web/src/i18n/namespaces/en/core.json";
const WEB_MESSAGE_CATALOG =
  /^apps\/web\/src\/i18n\/(?:langs\/[^/]+|namespaces\/[^/]+\/[^/]+)\.json$/u;
const isLazyWebMessageCatalog = (moduleId: string): boolean =>
  WEB_MESSAGE_CATALOG.test(moduleId) && moduleId !== WEB_SHELL_CATALOG;

const LUCIDE = packageWithSubpaths("lucide-react");
// Every icon reaches the app through one module, so a glyph restricted to an
// owner component is restricted there too.
const ICON_MODULE = "packages/ui/src/icons.ts";
const ICON_SOURCES = [
  LUCIDE,
  "@stll/ui/icons",
  ICON_MODULE.replace(/\.ts$/u, ""),
] as const;
const TANSTACK_START_SERVER = "@tanstack/react-start/server";

// One row per icon-module entry that declares `ownedBy:`: the entry is
// importable only in its owner component (and the icon module). The message
// names the component, and the other entries drawing the same glyph for
// call sites that mean something else.
const ownedIconRestrictions = (
  entries: readonly IconEntry[],
): RestrictedImportEntry[] =>
  entries.flatMap((entry) => {
    if (entry.owner === null) {
      return [];
    }
    const alternatives = entries
      .filter((other) => other.owner === null && other.glyph === entry.glyph)
      .map((other) => other.name);
    const { component, path } = entry.owner;
    const otherMeaning =
      alternatives.length > 0
        ? `import ${alternatives.join(" or ")}, or add`
        : "add";
    return [
      {
        messageId: `unownedIcon${entry.name}`,
        message: [
          `Do not import '{{name}}' here: only <${component}> (${path})`,
          "draws it, because the component carries its behaviour.",
          `Render <${component}> instead. For another meaning ${otherMeaning}`,
          `a semantic entry in ${ICON_MODULE}.`,
        ].join(" "),
        modules: ICON_SOURCES,
        restriction: {
          type: "exports",
          names: new Set([entry.name]),
          hit: EXPORT_HIT.binding,
        },
        // The owner, the module that declares the entry, and its test.
        owners: [path, ICON_MODULE, "packages/ui/src/icons.test.ts"],
      },
    ];
  });

const RESTRICTED_IMPORT_RULES = {
  "require-oauth-grant-admission": [
    {
      messageId: "requireOwner",
      message:
        "Raw OAuth resource verifiers belong to lib/auth/oauth-token-verification.ts; use its verifyOAuthToken for admitted token results.",
      modules: ["@better-auth/oauth-provider/resource-client"],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.restricted,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: ["apps/api/src/lib/auth/oauth-token-verification.ts"],
    },
    {
      messageId: "requireAdmittedVerifier",
      message:
        "The raw OAuth provider verifier is private to lib/auth/oauth-token-verification.ts; import verifyOAuthToken, which couples verification with grant admission.",
      modules: ["apps/api/src/lib/auth/oauth-token-verification"],
      restriction: {
        type: "exports",
        names: new Set(["getVerifyBearerToken"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [],
    },
    {
      messageId: "requireJwtOwner",
      message:
        "OAuth access tokens must use the admitted verifier. Raw JWT verification is confined to the existing identity-assertion owners.",
      modules: ["jose"],
      restriction: {
        type: "exports",
        names: new Set(["jwtVerify"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "apps/api/src/agent-auth/id-jag.ts",
        "apps/api/src/lib/agent-auth-idjag.ts",
        "apps/api/src/lib/business-registries/desktop/proof.ts",
        "apps/api/src/scripts/better-auth-microsoft-identity-map.logic.ts",
        // Tests verify the in-process server's tokens against its own keys.
        "apps/api/src/tests/helpers/local-jwks.ts",
      ],
    },
  ],
  "no-raw-property-assert": [
    {
      messageId: "rawPropertyAssert",
      message:
        "Use assertProperty with a stable test-title id from @stll/property-testing; " +
        "pass raw run parameters so the shared runner configures them once.",
      modules: ["fast-check"],
      restriction: {
        type: "exports",
        names: new Set(["assert"]),
        hit: EXPORT_HIT.binding,
      },
      owners: ["packages/property-testing/src/index.ts"],
    },
  ],
  // One icon module decides what each glyph means (a skill, an AI action),
  // so a call site cannot pick a lucide glyph that means something else
  // elsewhere. See packages/ui/src/icons.ts for how to add one.
  "no-direct-lucide-import": [
    {
      messageId: "directLucideImport",
      message:
        "Import icons from '@stll/ui/icons' (packages/ui/src/icons.ts); " +
        "add a new icon there with a one-line reason.",
      modules: [LUCIDE],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.restricted,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      // The module, and its drift test, which compares entries against lucide.
      owners: [ICON_MODULE, "packages/ui/src/icons.test.ts"],
    },
  ],
  // Production modules of the apps and the packages import no test source
  // (`isTestFile`: a test/, tests/ or __tests__/ directory, or a *.test.* or
  // *.spec.* file); the scope (production versus test files) is set by the
  // rule's override in oxlint.config.ts.
  "no-test-support-import": [
    {
      messageId: "noTestSupportImport",
      message:
        "Production modules must not import test sources (a test/, tests/ " +
        "or __tests__/ directory, or a *.test.* or *.spec.* file). Move the " +
        "code a product module needs out of the test tree.",
      modules: [isTestModuleId],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.restricted,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: [],
    },
  ],
  // Settings and admin pages are composed from one set of pieces (sections
  // of rows on one list surface) so they cannot drift back into ad-hoc cards
  // or inventory tables. The scope (the settings and admin route trees) is
  // set by the rule's override in oxlint.config.ts. `@stll/ui` also
  // publishes each component under `components/`.
  "settings-layout-primitives": [
    {
      messageId: "settingsLayoutCard",
      message:
        "Compose settings and admin pages from '@stll/ui/settings' " +
        "(SettingsSection, SettingsRow, SettingsPanel), not '{{name}}'.",
      modules: ["@stll/ui/frame", "@stll/ui/components/frame"],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.allowed,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: [],
    },
    {
      messageId: "settingsLayoutTable",
      message:
        "List named things on a settings or admin page as '@stll/ui/settings' " +
        "rows, not with '{{name}}'. A table stays only where people compare " +
        "values across columns; add its file to this row's owners with that " +
        "reason.",
      modules: [
        "@stll/ui/table",
        "@stll/ui/components/table",
        "@stll/ui/table-shell",
      ],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.allowed,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: [
        // The audit log: time, actor, action and target across columns.
        `${SETTINGS_ROUTES}/-organization.audit-logs.page.tsx`,
        `${SETTINGS_ROUTES}/-organization.audit-logs.pending.tsx`,
        // A change: each field's value before and after.
        `${SETTINGS_ROUTES}/organization/-components/audit-change-details.tsx`,
        // Members, sorted by name, role and joining date.
        `${SETTINGS_ROUTES}/-organization.members.page.tsx`,
        `${SETTINGS_ROUTES}/-organization.members.pending.tsx`,
        // Invitations: role, status, invited and expiry dates beside members.
        `${SETTINGS_ROUTES}/organization/-components/members-invitations.tsx`,
        `${SETTINGS_ROUTES}/organization/-components/members-invitations.pending.tsx`,
        // VAT rates, number series and seller profiles: rates, validity
        // dates and number patterns across columns.
        `${SETTINGS_ROUTES}/organization/-components/organization/billing-settings-table.pending.tsx`,
      ],
    },
  ],
  // apps/web loads its message catalogs one domain at a time through the
  // generated loaders; only the English shell domain is bundled eagerly. The
  // scope (production modules) is set by the rule's override in
  // oxlint.config.ts, and the startup bundle gate checks the built result.
  "no-eager-message-catalog": [
    {
      messageId: "eagerMessageCatalog",
      message:
        "Do not import '{{name}}' here: message catalogs load by domain " +
        "through the generated loaders (src/i18n/langs/loaders.gen.ts); use " +
        "loadLocaleMessages from '@/i18n/i18n-store'. Only " +
        `${WEB_SHELL_CATALOG} is in the startup bundle.`,
      modules: [isLazyWebMessageCatalog],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.allowed,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: ["apps/web/src/i18n/langs/loaders.gen.ts"],
    },
  ],
  // nanoid is a removed dependency: IDs come from Bun.randomUUIDv7() and
  // custom alphabets from crypto.getRandomValues().
  "no-nanoid": [
    {
      messageId: "noNanoid",
      message:
        "Do not import nanoid. Use Bun.randomUUIDv7() for IDs or " +
        "crypto.getRandomValues() for custom alphabets.",
      modules: [packageWithSubpaths("nanoid")],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.restricted,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: [],
    },
  ],
  // Route code has one approved helper; other exports stay at the boundary.
  "confine-server-reads": [
    {
      messageId: "confineRequestScenarios",
      message:
        "Run server-request scenarios through @/testing/request-test so framework HTTP error handling cannot swallow failures.",
      modules: [TANSTACK_START_SERVER],
      restriction: {
        type: "exports",
        names: new Set(["requestHandler"]),
        hit: EXPORT_HIT.binding,
      },
      owners: ["apps/web/src/testing/request-test.ts"],
    },
    {
      messageId: "confineServerReads",
      message: "Use the approved server request helper for this access.",
      modules: [TANSTACK_START_SERVER],
      restriction: {
        type: "exports",
        names: new Set([
          "getCookie",
          "getCookies",
          "getRequest",
          "getRequestHeader",
          "getRequestHeaders",
        ]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "apps/web/src/lib/account/ssr-api-headers.ts",
        "apps/web/src/lib/account/presentation-prefs/server.ts",
      ],
    },
  ],
  // `<MatterIcon>` always resolves a matter colour (or paints the deliberate
  // neutral variant), so the raw layers glyph is drawn only there.
  "no-direct-matter-glyph": [
    {
      messageId: "directMatterGlyph",
      message:
        "Do not import '{{name}}' from 'lucide-react' here. Render " +
        "<MatterIcon> from '@stll/ui/matter-icon' instead so the " +
        "matter tile is always shown (matter={{ id, color, name }}, or " +
        'variant="none" / variant="all" for non-matter affordances). ' +
        "The raw glyph is only allowed in matter-icon.tsx.",
      modules: ICON_SOURCES,
      restriction: {
        type: "exports",
        names: lucideGlyphNames(["Layers", "Layers2"]),
        hit: EXPORT_HIT.binding,
      },
      owners: ["packages/ui/src/components/matter-icon.tsx", ICON_MODULE],
    },
  ],
  // `<EntityKindIcon>` switches exhaustively over the entity kind. Only the
  // folder and task glyphs are restricted: they name a kind wherever they
  // appear, while file/mail/link glyphs carry ordinary non-entity meanings.
  // The `entity-kind-glyph-adhoc` ratchet metric covers the rest.
  "no-direct-entity-glyph": [
    {
      messageId: "directEntityGlyph",
      message:
        "Do not import '{{name}}' from 'lucide-react' here. Render " +
        '<EntityKindIcon kind="folder" | "task"> from ' +
        "'@/components/workspaces/entity-kind-icon' instead (pass " +
        'folderState="expanded" for an open folder), so every entity ' +
        "glyph comes from one exhaustive kind mapping. Use <EntityIcon> " +
        "when the entity is still resolving.",
      modules: ICON_SOURCES,
      restriction: {
        type: "exports",
        names: lucideGlyphNames(["Folder", "FolderOpen", "ListTodo"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "apps/web/src/components/workspaces/entity-kind-icon.tsx",
        ICON_MODULE,
      ],
    },
  ],
  // A glyph whose semantic entry declares `ownedBy:` in the icon module is
  // drawn only by that component (CopyButton confirms a copy in place), so a
  // call site cannot draw it with different behaviour. Read from icons.ts.
  "no-unowned-icon": [
    ...ownedIconRestrictions(readIconEntries()),
    // The phone draws the same list through its own build of the glyphs and
    // turns them around by itself, so the arrow has its own mark there.
    {
      messageId: "unownedMobileLeavesAppIcon",
      message:
        "Render <LeavesAppMark> from '@/components/direction-icons' instead " +
        "of '{{name}}': the mark turns the arrow around under RTL.",
      modules: ["@/icons.gen", "apps/mobile/src/icons.gen"],
      restriction: {
        type: "exports",
        names: new Set(["LeavesAppIcon"]),
        hit: EXPORT_HIT.binding,
      },
      owners: ["apps/mobile/src/components/direction-icons.tsx"],
    },
  ],
  // Most effects are unnecessary; external-system sync goes through the
  // named wrappers so intent is explicit. See /conventions-use-effect.
  // On iOS the native stack's bars, modals and sheets are UIKit views no app
  // view rises above; one owner draws over every screen in the window layer
  // above them. The scope (apps/mobile/src) is set by the rule's override in
  // oxlint.config.ts.
  "mobile-window-overlay-owner": [
    {
      messageId: "requireWindowOverlay",
      message:
        "Draw over every screen through WindowOverlay from " +
        "'@/components/window-overlay', the one owner of the window layer " +
        "above the native stack.",
      modules: [packageWithSubpaths("react-native-screens")],
      restriction: {
        type: "exports",
        names: new Set(["FullWindowOverlay"]),
        hit: EXPORT_HIT.binding,
      },
      owners: ["apps/mobile/src/components/window-overlay.tsx"],
    },
  ],
  // An iPad's tab bar floats under the navigation bar, whose height leaves it
  // out: a page padded by that height alone starts underneath the tabs.
  "mobile-bar-insets-owner": [
    {
      messageId: "requireBarInsets",
      message:
        "Take the room the bars cover from useBarInsets in " +
        "'@/components/use-bar-insets'. The header's height alone leaves " +
        "out an iPad's tab bar, which floats below it.",
      modules: [packageWithSubpaths("expo-router")],
      restriction: {
        type: "exports",
        names: new Set(["useHeaderHeight"]),
        hit: EXPORT_HIT.binding,
      },
      owners: ["apps/mobile/src/components/use-bar-insets.ts"],
    },
  ],
  "no-raw-use-effect": [
    {
      messageId: "noRawUseEffect",
      message:
        "Direct useEffect is banned. Most effects are unnecessary: derive " +
        "state in render, do the work in the event handler, fetch with " +
        "TanStack Query, or reset with `key`. For genuine external-system " +
        "sync use useMountEffect or useExternalSyncEffect from " +
        "@stll/ui/effects. See the convention: /conventions-use-effect.",
      modules: [packageWithSubpaths("react")],
      restriction: {
        type: "exports",
        names: new Set(["useEffect"]),
        hit: EXPORT_HIT.call,
      },
      owners: ["packages/ui/src/effects/effects.ts"],
    },
  ],
  "no-strict-stored-ast": [
    {
      messageId: "strictStoredAst",
      message:
        "Use hasReadableAst for stored documents. {{name}} enforces parser output order.",
      modules: [
        "@stll/legal-ast",
        "@stll/legal-ast/document-ast",
        "packages/legal-ast/src/document-ast",
        "packages/legal-ast/src",
      ],
      restriction: {
        type: "exports",
        names: new Set(["hasUsableAst", "isDocumentAst", "documentAstSchema"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "packages/legal-ast/src/index.ts",
        "packages/case-law-ingestion-core/src/document-stage-observation.ts",
        "apps/api/scripts/seed-case-law-provisions.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/cz-nss.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/eu-ecj.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/sk-nss-index.ts",
        "apps/api/src/handlers/case-law/ingestion/retention/retention-check.ts",
        "apps/api/src/handlers/case-law/ingestion/supplement-composition.ts",
        "apps/api/src/handlers/case-law/ingestion/portal-document-check.ts",
        "apps/api/src/handlers/case-law/ingestion/replay.ts",
        "apps/api/src/handlers/case-law/decisions/transient-document.ts",
        "apps/api/src/lib/case-law/corpus-ast-census.ts",
        "apps/api/src/lib/legal-search/collection-document-part.ts",
        "apps/api/src/lib/legal-search/decision-body-state.ts",
        "scripts/parser-output-fixtures.ts",
      ],
    },
  ],
  // A layout effect blocks paint, and one that writes state renders twice
  // before the user sees anything. The few things that must happen before
  // paint go through named wrappers, so each is a greppable host write. Hit
  // at the binding: an alias chosen at runtime
  // (`cond ? useEffect : useLayoutEffect`) never calls the hook by name.
  "no-raw-use-layout-effect": [
    {
      messageId: "noRawUseLayoutEffect",
      message:
        "Direct useLayoutEffect and useInsertionEffect are banned. A host " +
        "write that must land before paint (scroll, zoom, a class, a " +
        "registration) uses useLayoutSyncEffect or useMountLayoutEffect, " +
        "never React state; a ref that follows a value uses useLatest (or " +
        "useIsMounted for a mounted flag), all from @stll/ui/effects; a " +
        "value measured from the DOM uses useLayoutMeasurement or " +
        "useObservedValue from @stll/ui/effects-dom. See the convention: " +
        "/conventions-use-effect.",
      modules: [packageWithSubpaths("react")],
      restriction: {
        type: "exports",
        names: new Set(["useLayoutEffect", "useInsertionEffect"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "packages/ui/src/effects/effects.ts",
        "packages/ui/src/effects/dom.ts",
      ],
    },
  ],
  // A retention projection reads the publisher's stored raw and nothing a
  // parser produced, so the oracle compares two independent readings. The
  // scope (the projection modules) is set by the rule's override in
  // oxlint.config.ts; types stay importable, since a stored envelope's shape
  // is shared data rather than parsing.
  "retention-source-independence": [
    {
      messageId: "retentionSourceIndependence",
      message:
        "A retention projection must not use parser code or AST builders: it " +
        "reads the stored sourceRaw on its own, so the retention check " +
        "compares against what the publisher served rather than against the " +
        "parser's own reading. Select the text from sourceRaw directly, and " +
        "load modules by a name the rule can read (a literal or a constant).",
      modules: [isParserOrAstModule],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.allowed,
        dynamicImports: DYNAMIC_IMPORTS.readableOnly,
      },
      owners: [],
    },
  ],
  // The pipeline checks every parsed decision against its source's retention
  // projection and is the only place that logs the retention signal: a parser
  // or adapter logging it would compare against its own intermediate text and
  // report the same decision twice. The pure measurement, `validateAst`, stays
  // importable everywhere, because parsers legitimately use its verdict to
  // choose between two parses.
  "retention-oracle-owner": [
    {
      messageId: "retentionOracleOwner",
      message:
        "Only the pipeline's retention check logs the text-retention signal. " +
        "Declare the source's projection in ingestion/retention/sources and " +
        "the pipeline checks every parsed decision against it; to choose " +
        "between parses, call validateAst and use its verdict without logging.",
      modules: [...RETENTION_ORACLE_MODULES],
      restriction: {
        type: "exports",
        names: new Set(["validateAndLog"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [RETENTION_ORACLE_MODULE_FILE, RETENTION_CHECK_MODULE_FILE],
    },
  ],
  "tooltip-provider-owner": [
    {
      messageId: "tooltipProviderOwner",
      message:
        "Do not mount a nested TooltipProvider. Use the provider owned by the app shell instead.",
      modules: ["@stll/ui/tooltip", "packages/ui/src/components/tooltip"],
      restriction: {
        type: "exports",
        names: new Set(["TooltipProvider"]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "apps/web/src/components/app-hotkeys-provider.tsx",
        "apps/desktop/src/mainview/main.tsx",
        "packages/mcp-apps/src/case-law-results/app.tsx",
        "packages/mcp-apps/src/decision-reader/app.tsx",
      ],
    },
  ],
  // Every Copy goes through one owner, which writes the clipboard, confirms
  // the Copy when the clipboard holds what it copies, and renders the Copy
  // and Copied swap. See ./copy-feedback-owner.ts.
  "copy-feedback-owner": [
    {
      messageId: "copyFeedbackOwner",
      message:
        "Render a Copy through @/components/copy-control, not with " +
        "`{{name}}`: CopyControl for a value, useCopyControl with " +
        "CopyControlButton or CopyControlFeedback for a custom trigger, " +
        "useSelectionCopyControl for a selection bar. The owner confirms " +
        "the press and the reader's own copy of the same text.",
      modules: [
        "@stll/ui/copy-button",
        "packages/ui/src/components/copy-button",
        "@stll/ui",
        "packages/ui/src/index",
      ],
      restriction: {
        type: "exports",
        names: new Set([
          "CopyButton",
          "CopyFeedback",
          "useCopiedFeedback",
          "useCopyConfirmation",
        ]),
        hit: EXPORT_HIT.binding,
      },
      owners: [
        "apps/web/src/components/copy-control.tsx",
        // The package's public barrel re-exports every component.
        "packages/ui/src/index.ts",
      ],
    },
    {
      messageId: "clipboardHelperOwner",
      message:
        "Write the clipboard through @/components/copy-control (CopyControl, " +
        "useCopyControl, useSelectionCopyControl), not @stll/clipboard: the " +
        "owner reports a failed copy and confirms the Copy in place.",
      modules: ["@stll/clipboard", "packages/clipboard/src/index"],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.allowed,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: ["apps/web/src/components/copy-control.tsx"],
    },
  ],
  // The routes each resource mutation writes are read by types, tests and
  // the mutation-query census, never at runtime; a runtime import would put
  // every contract's routes back in the startup bundle. The scope (production
  // web modules) is set by the rule's override in oxlint.config.ts.
  "mutation-writes-type-only": [
    {
      messageId: "mutationWritesTypeOnly",
      message:
        "Import '{{name}}' only as a type outside tests: the startup bundle " +
        "carries a resource mutation's resources, never the routes it " +
        "writes. Read what the mutation changes from " +
        "RESOURCE_MUTATION_CONTRACTS in @/lib/workspace-realtime.",
      modules: ["apps/web/src/lib/workspaces/realtime-mutation-writes"],
      restriction: {
        type: "module",
        typeOnlyImports: TYPE_ONLY_IMPORTS.allowed,
        dynamicImports: DYNAMIC_IMPORTS.restricted,
      },
      owners: [],
    },
  ],
} as const satisfies Record<string, readonly RestrictedImportEntry[]>;

export type RestrictedImportRuleName = keyof typeof RESTRICTED_IMPORT_RULES;

// --- Resolution -------------------------------------------------------------

// A default import is read as the namespace too: `import React from "react"`
// then `React.useEffect` reaches the same export as `import * as React`.
const isNamespaceLike = (binding: ResolvedImport): boolean =>
  binding.imported === NAMESPACE_IMPORT || binding.imported === "default";

const canonical = (context: Context, source: string): string =>
  canonicalModuleId(source, repoRelativeFilename(context));

// The variable `name` binds at `node`, walking the scope chain outwards.
// Takes a name rather than an identifier so JSX names resolve too.
const variableAt = (
  context: Context,
  node: ESTree.Node,
  name: string,
): Variable | null => {
  let scope: Scope | null = context.sourceCode.getScope(node);
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (variable !== undefined) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
};

// The text of a module specifier: a string literal, a template without
// expressions, or a binding assigned once from one of those, followed
// through aliases (`const PARSER = "m"; await import(PARSER)`). Null when
// the rule cannot read it.
const specifierText = (
  context: Context,
  node: unknown,
  seen = new Set<unknown>(),
): string | null => {
  const literal = staticStringValue(node);
  if (literal !== null) {
    return literal;
  }
  const expression = unwrapExpression(node);
  if (!isIdentifierReference(expression) || seen.has(expression)) {
    return null;
  }
  seen.add(expression);
  const variable = variableAt(context, expression, expression.name);
  const initializer = variable === null ? null : stableInitializer(variable);
  return initializer === null
    ? null
    : specifierText(context, initializer, seen);
};

// The module an expression loads: `import(specifier)` with a readable
// specifier, awaited or not, or a `require` the shared resolver recognizes.
const loadedModuleSource = (context: Context, node: unknown): string | null => {
  const expression = unwrapExpression(node);
  if (!isAstNode(expression)) {
    return null;
  }
  if (expression.type === "AwaitExpression") {
    return loadedModuleSource(context, expression.argument);
  }
  if (expression.type === "ImportExpression") {
    return specifierText(context, expression.source);
  }
  return dynamicModuleSourceForEnforcement(expression, context);
};

const exportOfVariable = (
  context: Context,
  variable: Variable,
  seen: Set<unknown>,
): ResolvedImport | null => {
  const definition = variable.defs.at(0);
  if (variable.defs.length !== 1 || definition === undefined) {
    return null;
  }
  const node: unknown = definition.node;
  if (definition.type === "ImportBinding") {
    const declaration: unknown = definition.parent;
    if (
      !isAstNode(node) ||
      node.importKind === "type" ||
      !isAstNode(declaration) ||
      declaration.importKind === "type" ||
      !isStringLiteral(declaration.source)
    ) {
      return null;
    }
    const moduleId = canonical(context, declaration.source.value);
    if (node.type === "ImportNamespaceSpecifier") {
      return { moduleId, imported: NAMESPACE_IMPORT };
    }
    if (node.type === "ImportDefaultSpecifier") {
      return { moduleId, imported: "default" };
    }
    const imported = getImportedName(node);
    return imported === null ? null : { moduleId, imported };
  }
  if (
    definition.type !== "Variable" ||
    !isAstNode(node) ||
    node.type !== "VariableDeclarator" ||
    !isSingleAssignment(variable)
  ) {
    return null;
  }
  const init = exportOfExpression(context, node.init, seen);
  if (init === null || isIdentifier(node.id)) {
    return init;
  }
  if (!isAstNode(node.id) || node.id.type !== "ObjectPattern") {
    return null;
  }
  const key = patternKeyFor(node.id, definition.name);
  return isNamespaceLike(init) && key !== null
    ? { moduleId: init.moduleId, imported: key }
    : null;
};

// The module export an expression evaluates to: an imported binding, a
// member of a namespace (static, dynamic or required), or an alias of
// either. Null for locals, parameters and call results.
const exportOfExpression = (
  context: Context,
  node: unknown,
  seen = new Set<unknown>(),
): ResolvedImport | null => {
  const expression = unwrapExpression(node);
  if (!isAstNode(expression) || seen.has(expression)) {
    return null;
  }
  seen.add(expression);
  const loaded = loadedModuleSource(context, expression);
  if (loaded !== null) {
    return { moduleId: canonical(context, loaded), imported: NAMESPACE_IMPORT };
  }
  if (isIdentifierReference(expression)) {
    const variable = variableAt(context, expression, expression.name);
    return variable === null ? null : exportOfVariable(context, variable, seen);
  }
  if (expression.type !== "MemberExpression") {
    return null;
  }
  const base = exportOfExpression(context, expression.object, seen);
  const property = memberPropertyName(expression);
  return base !== null && property !== null && isNamespaceLike(base)
    ? { moduleId: base.moduleId, imported: property }
    : null;
};

// `<ns.X />`: the JSX object is a JSXIdentifier, which scope lookup takes by
// name.
const exportOfJsxMember = (
  context: Context,
  node: ESTree.JSXMemberExpression,
): ResolvedImport | null => {
  const { object, property } = node;
  if (object.type !== "JSXIdentifier") {
    return null;
  }
  const variable = variableAt(context, node, object.name);
  const base =
    variable === null ? null : exportOfVariable(context, variable, new Set());
  return base !== null && isNamespaceLike(base)
    ? { moduleId: base.moduleId, imported: property.name }
    : null;
};

// --- Detection --------------------------------------------------------------

// `require("m")` loads eagerly like a static import; `import("m")` is the
// lazy boundary some rows allow.
const MODULE_LOADING = { static: "static", dynamic: "dynamic" } as const;
type ModuleLoading = (typeof MODULE_LOADING)[keyof typeof MODULE_LOADING];

const moduleIn = (
  entry: RestrictedImportEntry,
  moduleId: string,
  source: string | null,
): boolean =>
  entry.modules.some((matcher) => moduleMatches(matcher, moduleId, source));

const isTypeOnlyDeclaration = (node: AstNode): boolean => {
  const kind = node.importKind ?? node.exportKind;
  if (kind === "type") {
    return true;
  }
  if (!Array.isArray(node.specifiers) || node.specifiers.length === 0) {
    return false;
  }
  return node.specifiers.every(
    (specifier: unknown) =>
      isAstNode(specifier) &&
      (specifier.importKind === "type" || specifier.exportKind === "type"),
  );
};

const isTypeOnlySpecifier = (specifier: AstNode): boolean =>
  specifier.importKind === "type" || specifier.exportKind === "type";

// The export a specifier of `export { X as Y } from "m"` reads.
const reexportedName = (specifier: AstNode): string | null =>
  getPropertyName(specifier.local);

export const restrictedImportMeta = (ruleName: RestrictedImportRuleName) => ({
  type: "problem" as const,
  messages: Object.fromEntries(
    RESTRICTED_IMPORT_RULES[ruleName].map((entry) => [
      entry.messageId,
      entry.message,
    ]),
  ),
});

type RestrictedImportOptions = {
  /** A rule in its first-week rollout reports only the lines a change
   *  touched; names its file in scripts/guard-rollouts/. */
  rollout?: string | undefined;
};

const attachExportVisitors = (
  visitors: VisitorWithHooks,
  context: Context,
  reportExport: (
    node: Ranged,
    resolved: ResolvedImport | null,
    hit: ExportHit,
  ) => void,
): void => {
  // `ns.X`, `ns["X"]`, `require("m").X`, `(await import("m")).X`.
  visitors.MemberExpression = (node) => {
    reportExport(node, exportOfExpression(context, node), EXPORT_HIT.binding);
  };
  visitors.JSXMemberExpression = (node) => {
    reportExport(node, exportOfJsxMember(context, node), EXPORT_HIT.binding);
  };
  // `const { X } = ns`, `const { X } = await import("m")`.
  visitors.VariableDeclarator = (node) => {
    if (!isAstNode(node.id) || node.id.type !== "ObjectPattern") {
      return;
    }
    const base = exportOfExpression(context, node.init);
    if (base === null || !isNamespaceLike(base)) {
      return;
    }
    for (const property of node.id.properties) {
      if (!isAstNode(property) || property.type !== "Property") {
        continue;
      }
      const key =
        property.computed && !isStringLiteral(property.key)
          ? null
          : getPropertyName(property.key);
      if (key !== null) {
        reportExport(
          property,
          { moduleId: base.moduleId, imported: key },
          EXPORT_HIT.binding,
        );
      }
    }
  };
};

export const restrictedImportVisitors = (
  context: Context,
  ruleName: RestrictedImportRuleName,
  { rollout }: RestrictedImportOptions = {},
): VisitorWithHooks => {
  const entries: readonly RestrictedImportEntry[] =
    RESTRICTED_IMPORT_RULES[ruleName];
  let active: RestrictedImportEntry[] = [];

  const report = (
    node: Ranged,
    entry: RestrictedImportEntry,
    name: string,
  ): void => {
    if (
      rollout !== undefined &&
      !guardEnforcesLine({
        guard: rollout,
        file: filenameForContext(context),
        line: context.sourceCode.getLocFromIndex(node.range[0]).line,
      })
    ) {
      return;
    }
    context.report({ node, messageId: entry.messageId, data: { name } });
  };

  // Every entry the resolved export falls under, for the given hit site.
  const reportExport = (
    node: Ranged,
    resolved: ResolvedImport | null,
    hit: ExportHit,
  ): void => {
    if (resolved === null) {
      return;
    }
    for (const entry of active) {
      const { restriction } = entry;
      if (
        restriction.type === "exports" &&
        restriction.hit === hit &&
        restriction.names.has(resolved.imported) &&
        moduleIn(entry, resolved.moduleId, null)
      ) {
        report(node, entry, resolved.imported);
      }
    }
  };

  // Static import, re-export, `require`, or `import()` of a module entry.
  const reportModuleLoad = (
    node: Ranged,
    source: string,
    loading: ModuleLoading,
  ): void => {
    const moduleId = canonical(context, source);
    for (const entry of active) {
      const { restriction } = entry;
      if (
        restriction.type === "module" &&
        moduleIn(entry, moduleId, source) &&
        (loading === MODULE_LOADING.static ||
          restriction.dynamicImports !== DYNAMIC_IMPORTS.allowed)
      ) {
        report(node, entry, moduleId);
      }
    }
  };

  const exportEntriesFor = (source: string): RestrictedImportEntry[] => {
    const moduleId = canonical(context, source);
    return active.filter(
      (entry) =>
        entry.restriction.type === "exports" &&
        moduleIn(entry, moduleId, source),
    );
  };

  const moduleLoadAllowsTypes = (source: string): boolean => {
    const moduleId = canonical(context, source);
    return active.every(
      (entry) =>
        entry.restriction.type !== "module" ||
        !moduleIn(entry, moduleId, source) ||
        entry.restriction.typeOnlyImports === TYPE_ONLY_IMPORTS.allowed,
    );
  };

  // `import`/`export ... from "m"`: the module entries, then the named
  // exports bound or re-exported by name.
  const checkDeclaration = (
    node: unknown,
    specifierName: (specifier: AstNode) => string | null,
  ): void => {
    if (!isAstNode(node) || !isStringLiteral(node.source)) {
      return;
    }
    const source = node.source.value;
    const typeOnly = isTypeOnlyDeclaration(node);
    if (!typeOnly || !moduleLoadAllowsTypes(source)) {
      reportModuleLoad(node, source, MODULE_LOADING.static);
    }
    if (typeOnly || !Array.isArray(node.specifiers)) {
      return;
    }
    const exportEntries = exportEntriesFor(source);
    for (const specifier of node.specifiers) {
      if (!isAstNode(specifier) || isTypeOnlySpecifier(specifier)) {
        continue;
      }
      const name = specifierName(specifier);
      for (const entry of exportEntries) {
        const { restriction } = entry;
        const bindsHere =
          restriction.type === "exports" &&
          (restriction.hit === EXPORT_HIT.binding ||
            node.type === "ExportNamedDeclaration");
        if (bindsHere && name !== null && restriction.names.has(name)) {
          report(specifier, entry, name);
        }
      }
    }
  };

  const hasExports = entries.some(
    (entry) => entry.restriction.type === "exports",
  );
  const hasModule = entries.some(
    (entry) => entry.restriction.type === "module",
  );
  const hasCallHit = entries.some(
    (entry) =>
      entry.restriction.type === "exports" &&
      entry.restriction.hit === EXPORT_HIT.call,
  );

  const visitors: VisitorWithHooks = {
    before() {
      const text = context.sourceCode.text;
      active = entries.filter(
        (entry) =>
          !isFileIn(context, entry.owners) && entryCanMatchSource(entry, text),
      );
      return active.length > 0;
    },
    ImportDeclaration(node) {
      checkDeclaration(node, getImportedName);
    },
    ExportNamedDeclaration(node) {
      checkDeclaration(node, reexportedName);
    },
    // `export * from "m"` re-exports every restricted name at once.
    ExportAllDeclaration(node) {
      if (!isStringLiteral(node.source) || node.exportKind === "type") {
        return;
      }
      const source = node.source.value;
      reportModuleLoad(node, source, MODULE_LOADING.static);
      for (const entry of exportEntriesFor(source)) {
        report(node, entry, "*");
      }
    },
    ImportExpression(node) {
      const source = specifierText(context, node.source);
      if (source !== null) {
        reportModuleLoad(node, source, MODULE_LOADING.dynamic);
        return;
      }
      for (const entry of active) {
        if (
          entry.restriction.type === "module" &&
          entry.restriction.dynamicImports === DYNAMIC_IMPORTS.readableOnly
        ) {
          report(node, entry, "an unreadable dynamic import");
        }
      }
    },
  };

  if (hasModule || hasCallHit) {
    visitors.CallExpression = (node) => {
      if (hasModule) {
        const required = dynamicModuleSourceForEnforcement(node, context);
        if (required !== null) {
          reportModuleLoad(node, required, MODULE_LOADING.static);
          return;
        }
      }
      if (hasCallHit) {
        reportExport(
          node,
          isAstNode(node)
            ? exportOfExpression(context, invokedCallee(node))
            : null,
          EXPORT_HIT.call,
        );
      }
    };
  }

  if (hasExports) {
    attachExportVisitors(visitors, context, reportExport);
  }

  return visitors;
};
