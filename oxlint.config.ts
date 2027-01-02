import { libraryOverrides } from "@stll/oxlint-config";

import concurrencyExceptions from "./.oxlint-plugins/no-hand-rolled-concurrency-exceptions.json" with { type: "json" };
import {
  nativeEntries,
  nativeOwnerScopes,
  nativeRuleId,
  reactNativeRuleModules,
} from "./.oxlint-plugins/no-native-ui-registry.ts";
import { GLOBALLY_MOUNTED_UI } from "./.oxlint-plugins/no-route-context-in-panel-tabs.ts";
import { PUBLIC_LAW_MIXED_MODULES } from "./.oxlint-plugins/public-law-decision-surface-modules.ts";
import {
  RAW_HASH_ADAPTER_EXCLUDES,
  RAW_HASH_ADAPTER_FILES,
} from "./.oxlint-plugins/raw-hash-from-source-fingerprint-scope.ts";
import auditMutationLedger from "./.oxlint-plugins/require-audit-on-mutation-ledger.json" with { type: "json" };
import { factoriesWhere } from "./apps/api/src/lib/safe-handler-factories.ts";
import { SYSTEM_AUDIT_MODULES } from "./apps/api/src/lib/system-audit/modules.ts";
import {
  AUDIT_MUTATION_LEDGER_SCOPE,
  auditMutationBudgets,
} from "./scripts/audit-mutation-ledger-scope.ts";
import { CI_INSTALL_PREINSTALL_FILES } from "./scripts/ci-install-preinstall-files.ts";
import { DERIVED_ATTRIBUTES } from "./scripts/derived-attributes.ts";
import designLintBaseline from "./scripts/design-lint-baseline.json" with { type: "json" };
import {
  designLintBacklogOverrides,
  SHADCN_LINT_JS_PLUGINS,
  SHADCN_LINT_POLICY_OVERRIDES,
  SHADCN_LINT_RULES,
  SHADCN_LINT_SETTINGS,
  SIZE_LINT_POLICY_OVERRIDES,
  SIZE_LINT_RULES,
  THIRD_PARTY_ARTWORK_FILES,
  UI_STYLE_OWNERSHIP_JS_PLUGINS,
  UI_STYLE_OWNERSHIP_SCOPES,
} from "./scripts/design-lint-policy.ts";
import type { LintConfig, LintScope } from "./scripts/lint-config.ts";
import { OWNERSHIP, STATUS_TRANSITION_OWNERSHIP } from "./scripts/ownership.ts";
import activeOrganizationOwnership from "./scripts/ownership/active-organization.ts";
import gitObjectOwnership from "./scripts/ownership/git-objects.ts";
import gitPathOwnership from "./scripts/ownership/git-tracked-paths.ts";
import { withCanonicalDisableRuleIds } from "./scripts/oxlint-disable-rule-ids.ts";
import { OXLINT_IGNORE_PATTERNS } from "./scripts/oxlint-ignore-patterns.ts";
import { native } from "./scripts/oxlint-presets/bun-lint-decisions.ts";
import core from "./scripts/oxlint-presets/core.mjs";
import react from "./scripts/oxlint-presets/react.mjs";
import shadcn from "./scripts/oxlint-presets/shadcn.mjs";
import {
  DESIGN_SYSTEM_CONSUMER_FILES,
  PRODUCT_FRONTEND_FILES,
  REACT_NATIVE_CONSUMER_FILES,
  REACT_SURFACE_FILES_BEYOND_PRODUCT,
} from "./scripts/product-frontend-files.ts";
import { PROVIDER_CLIENT_MODULES } from "./scripts/provider-client-modules.ts";
import {
  PUBLIC_SITE_LINK_EXCLUDES,
  PUBLIC_SITE_LINK_FILES,
} from "./scripts/public-site-link-scope.ts";
import { PUBLISHED_PACKAGE_DIRS } from "./scripts/published-packages.ts";
import reactCompilerBailouts from "./scripts/react-compiler-bailouts.json" with { type: "json" };
import {
  DECLARATION_FILE_GLOB,
  RESULT_CONVENTION_ENABLED_GLOBS,
  RESULT_CONVENTION_EXCLUDE_GLOBS,
} from "./scripts/result-boundary-globs.ts";
import sourceFingerprintBaseline from "./scripts/source-fingerprint-baseline.json" with { type: "json" };
import {
  SQL_PERF_LINT_EXCLUDES,
  SQL_PERF_LINT_FILES,
} from "./scripts/sql-perf-scope.ts";
// Defaults every lint to the generated, read-only Tailwind cache.
import "./scripts/tailwind-lint-cache.ts";

// All workspaces run oxlint from the repo root via:
//   cd ../.. && oxlint -c oxlint.config.ts --type-aware <workspace-dir>
// Override paths are therefore relative to the repo root.

const MIME_TYPE_GUARD_FILES = [
  "apps/*/src/**/*.{ts,tsx}",
  "apps/*/scripts/**/*.{ts,tsx}",
  "apps/*/e2e/**/*.{ts,tsx}",
  "apps/*/evals/**/*.{ts,tsx}",
  "packages/*/src/**/*.{ts,tsx}",
];

const fixtureRuleOverride = (file: string, rules: readonly string[]) => ({
  files: [`.oxlint-plugins/__fixtures__/${file}`],
  rules: Object.fromEntries(rules.map((rule) => [rule, "error"] as const)),
});

export const NO_RENDER_PHASE_UPDATE_GOVERNED_PATHS = [
  "apps",
  "packages",
] as const;

// A colour is a theme token or a @stll/brand constant (DESIGN.md, Colour
// Discipline). These are the only files where the colour rules are off, each
// group with its reason: colour that is data rather than design, and the few
// surfaces no stylesheet reaches, which name their palette once. Interface
// chrome is never listed here.
const COLOUR_RULES = [
  "no-raw-color-literals/no-raw-color-literals",
  "no-raw-color-literals/no-raw-pdf-color-operators",
  "no-inline-style-colors/no-inline-style-colors",
] as const;

type ColourExemption = {
  readonly reason: string;
  readonly files: readonly string[];
};

const colourExemptions = [
  {
    reason: "The brand palette itself.",
    files: ["packages/brand/src/palette.ts"],
  },
  {
    reason: "The brand's glass, drawn once for every surface.",
    files: ["packages/ui/src/components/fluted-glass.shared.ts"],
  },
  {
    reason:
      "Tests, fixtures and browser-test harnesses assert the colours code " +
      "produces or a file contains; they define no design. Other rules' " +
      "fixtures are written to trigger those rules.",
    files: [
      "**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts}",
      "**/__tests__/**",
      "**/__fixtures__/**",
      "**/fixtures/**",
      "**/e2e/**",
      "apps/api/src/tests/**",
      "apps/desktop/tests/**",
    ],
  },
  {
    reason:
      "Theme values written outside a stylesheet because none is loaded " +
      "there: the sandboxed visual's fallback tokens (the host theme replaces " +
      "them), the browser's theme-color meta and the desktop pre-paint, " +
      "which carry the theme's resolved background. Tests pin the meta and " +
      "the pre-paint to the resolved theme (apps/mobile/src/ui-theme.gen.ts).",
    files: [
      "apps/api/src/handlers/visual-sandbox/browser/presentation-css.ts",
      "apps/web/src/routes/-root-head.ts",
      "apps/desktop/src/mainview/public/prepaint-theme.js",
      // React Native reads no CSS: the mobile theme is theme.css resolved to
      // sRGB by scripts/generate-mobile-ui-theme.ts, checked in CI.
      "apps/mobile/src/ui-theme.gen.ts",
    ],
  },
  {
    reason:
      "Ink drawn into the picture a clip is saved as: document data that " +
      "must look the same whatever theme it was drawn in.",
    files: ["apps/desktop/src/clipboard/clip-markup.ts"],
  },
  {
    reason:
      "A drawable's mask: Android's bar tints the glyph, so the black in the " +
      "file is never seen.",
    files: ["scripts/generate-mobile-icons.ts"],
  },
  {
    reason: "Third-party brand artwork, drawn in its owner's colours.",
    files: [...THIRD_PARTY_ARTWORK_FILES],
  },
  {
    reason:
      "A clip group stores its colour as a hex, so the palette is written " +
      "out; scripts/sky-palette.test.ts binds it to the theme.",
    files: ["apps/desktop/src/clipboard/clipboard-style.ts"],
  },
  {
    reason:
      "The press kit's released swatches: published values a reader copies, " +
      "changed only with a deliberate brand release.",
    files: ["apps/landing/src/lib/press-kit-swatches.ts"],
  },
  {
    reason:
      "Document data: a user's file, a source's markup, a sample document or " +
      "a file format's own default.",
    files: [
      // The hidden-text style the court's published HTML uses.
      "packages/case-law-parsers/src/sk-us.ts",
      // Class styles restored for the sender's own email markup.
      "apps/api/src/lib/files/email-sender-styles.ts",
      // Seeded sample emails and documents.
      "apps/api/scripts/seed-content/**",
      // The XLSX comment shape's fill is Excel's own comment default.
      "packages/spreadsheet/src/xlsx.ts",
      // An awareness placeholder the collaboration server replaces; never drawn.
      "apps/web/src/components/docx/use-folio-collaboration-room.ts",
      // A third-party page's computed colours, compared to find hidden text.
      "packages/browser-page/src/page-script.ts",
    ],
  },
  {
    reason:
      "Surfaces no stylesheet reaches name their palette once: mail clients " +
      "drop CSS custom properties, the email preview is a standalone " +
      "document, and the OG card is rasterised SVG.",
    files: [
      "packages/transactional/emails/_shared.ts",
      "apps/api/src/lib/files/email-preview-palette.ts",
      "apps/landing/src/lib/og-card.ts",
    ],
  },
] as const satisfies readonly ColourExemption[];

const colourExemptionOverrides = colourExemptions.map(({ files }) => ({
  files: [...files],
  rules: Object.fromEntries(COLOUR_RULES.map((rule) => [rule, "off"] as const)),
}));

// Only the rows that declare an enforcement kind reach the lint rule; the rest
// document an owner that no rule can yet prove. Each row passes only the
// fields the rule reads: lint rule options must be plain JSON, and a row's
// `summary` may be a function.
const enforcedOwnershipEntries = OWNERSHIP.filter(
  (entry) =>
    entry.enforcement.kind !== "none" &&
    entry.enforcement.kind !== "custom-rule" &&
    entry.enforcement.kind !== "status-set",
).map(({ id, owner, enforcement }) => ({ id, owner, enforcement }));

// Public route files may build handlers only from the factories whose context
// is anonymous. The ban lists every other factory, so a new one is banned
// until its scope says otherwise.
const anonymousHandlerFactories = factoriesWhere(
  ({ context }) => context === "anonymous",
);
const nonAnonymousHandlerFactories = factoriesWhere(
  ({ context }) => context !== "anonymous",
);

// The web build adds no polyfill for ES2025 `RegExp.escape`. An override that
// configures `no-restricted-properties` replaces the base list, so each one
// spreads this too (scripts/oxlint-override-union.test.ts).
const regExpEscapeRestriction = {
  object: "RegExp",
  property: "escape",
  message:
    "Use regExpEscape from '@stll/text-normalize': it gives the same output, and native RegExp.escape throws on browsers older than Chromium 136, Firefox 134 and Safari 18.2.",
};

const PUBLIC_SSR_AMBIENT_STATE_MESSAGE =
  "Public SSR modules must use a hydration-safe adapter with a deterministic server snapshot.";
const IDLE_SCHEDULER_MESSAGE =
  "Use scheduleIdle from '@/lib/platform/schedule-idle': Safari does not support requestIdleCallback; the shared scheduler provides a cancellable timeout fallback.";
const idleCallbackGlobals = ["requestIdleCallback", "cancelIdleCallback"].map(
  (name) => ({
    name,
    message: IDLE_SCHEDULER_MESSAGE,
  }),
);
const idleCallbackProperties = idleCallbackGlobals.map(({ name, message }) => ({
  property: name,
  message,
}));
const publicSsrBrowserGlobals = [
  "devicePixelRatio",
  "document",
  "history",
  "innerHeight",
  "innerWidth",
  "localStorage",
  "location",
  "matchMedia",
  "navigator",
  "outerHeight",
  "outerWidth",
  "pageXOffset",
  "pageYOffset",
  "screen",
  "scrollX",
  "scrollY",
  "self",
  "sessionStorage",
  "visualViewport",
  "window",
].map((name) => ({ name, message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE }));
const publicSsrDateNowRestriction = {
  object: "Date",
  property: "now",
  message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
};
const publicSsrAmbientProperties = [
  {
    object: "Temporal",
    property: "Now",
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  },
  {
    object: "Date",
    property: "parse",
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  },
  {
    object: "Math",
    property: "random",
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  },
  {
    object: "crypto",
    property: "getRandomValues",
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  },
  {
    object: "crypto",
    property: "randomUUID",
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  },
  {
    object: "performance",
    property: "now",
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  },
  ...[
    "Collator",
    "DateTimeFormat",
    "DisplayNames",
    "ListFormat",
    "NumberFormat",
    "PluralRules",
    "RelativeTimeFormat",
    "Segmenter",
  ].map((property) => ({
    object: "Intl",
    property,
    message: PUBLIC_SSR_AMBIENT_STATE_MESSAGE,
  })),
];
const publicSsrAmbientStateRules = {
  "no-restricted-globals": [
    "error",
    {
      globals: [...publicSsrBrowserGlobals, ...idleCallbackGlobals],
      checkGlobalObject: true,
    },
  ],
  "no-restricted-properties": [
    "error",
    publicSsrDateNowRestriction,
    ...publicSsrAmbientProperties,
    ...idleCallbackProperties,
    regExpEscapeRestriction,
  ],
} satisfies NonNullable<LintScope["rules"]>;

// One override carries every registered derived attribute: an oxlint override
// replaces a rule's whole configuration, so a second override for the same
// files would silently drop the first one's attributes.
const derivedAttributeRuleOptions = {
  attributes: DERIVED_ATTRIBUTES.map(({ name, detector, within }) => ({
    name,
    detector,
    within,
  })),
};

// One rule per @stll/ui component that replaces native markup, generated
// from .oxlint-plugins/no-native-ui-registry.ts.
const NO_NATIVE_UI_RULE_IDS = nativeEntries().map(({ module }) =>
  nativeRuleId(module),
);

// The same rules for components that have a React Native renderer, for the
// app that renders through them.
const NO_NATIVE_UI_REACT_NATIVE_RULE_IDS =
  reactNativeRuleModules().map(nativeRuleId);

const fixtureRuleOverrides = [
  {
    files: [".oxlint-plugins/__fixtures__/no-raw-sha256.fixture.ts"],
    rules: {
      "no-raw-sha256/no-raw-sha256": ["error", { hmacTarget: "bun" }],
      // The fixture hashes with MD5, SHA-1 and runtime algorithms on purpose.
      "crypto-algorithm-policy/crypto-algorithm-policy": "off",
      "no-unused-vars": "off",
      "no-new": "off",
      "prefer-const": "off",
      "typescript/no-floating-promises": "off",
      "typescript/dot-notation": "off",
      "typescript/unbound-method": "off",
    },
  } as const satisfies LintScope,
  {
    // The fixture's subject is un-awaited promise chains and the helper's
    // promise-returning work functions, which the type-aware promise rules
    // would report as well.
    files: [
      ".oxlint-plugins/__fixtures__/no-floating-promise-chain.fixture.ts",
    ],
    rules: {
      "typescript/no-floating-promises": "off",
      "typescript/promise-function-async": "off",
    },
  } as const satisfies LintScope,
  fixtureRuleOverride("require-json-import-attribute.fixture.ts", [
    "require-json-import-attribute/require-json-import-attribute",
  ]),
  fixtureRuleOverride("require-stable-geometry.fixture.ts", [
    "require-stable-geometry/require-stable-geometry",
  ]),
  fixtureRuleOverride("require-invoice-link-delivery-gate.fixture.ts", [
    "require-invoice-link-delivery-gate/require-invoice-link-delivery-gate",
  ]),
  fixtureRuleOverride("no-raw-e2e-router-push.fixture.ts", [
    "no-raw-e2e-router-push/no-raw-e2e-router-push",
  ]),
  fixtureRuleOverride("no-raw-e2e-mcp-call.fixture.ts", [
    "no-raw-e2e-mcp-call/no-raw-e2e-mcp-call",
  ]),
  fixtureRuleOverride("e2e-proven-presence.fixture.ts", [
    "e2e-proven-presence/no-absence-before-render",
    "e2e-proven-presence/no-assertion-behind-visibility",
    "e2e-proven-presence/no-unnamed-refusal",
    "e2e-proven-presence/no-empty-list-pass",
    "e2e-proven-presence/no-one-shot-read",
  ]),
  fixtureRuleOverride("no-raw-e2e-route-fulfill.fixture.ts", [
    "no-raw-e2e-route-fulfill/no-raw-e2e-route-fulfill",
  ]),
  fixtureRuleOverride("no-direct-cli-transport.fixture.ts", [
    "no-direct-cli-transport/no-direct-cli-transport",
  ]),
  fixtureRuleOverride("no-raw-api-error-telemetry.fixture.ts", [
    "no-raw-api-error-telemetry/no-raw-api-error-telemetry",
  ]),
  fixtureRuleOverride("capability-request.fixture.ts", [
    "capability-request/capability-request",
  ]),
  fixtureRuleOverride("no-unsafe-controller-editor-access.fixture.ts", [
    "no-unsafe-controller-editor-access/no-unsafe-controller-editor-access",
  ]),
  fixtureRuleOverride("drizzle.fixture.ts", [
    "drizzle/enforce-delete-with-where",
    "drizzle/enforce-update-with-where",
    "drizzle/no-direct-entity-reparent",
  ]),
  ...[
    "no-swallowed-item-error.fixture.ts",
    "no-swallowed-item-error.fixture.legacy.ts",
    "no-swallowed-item-error.fixture.stale.ts",
  ].map((file) =>
    fixtureRuleOverride(file, [
      "no-swallowed-item-error/no-swallowed-item-error",
    ]),
  ),
  fixtureRuleOverride("no-swallowed-item-error.fixture.test.ts", [
    "no-swallowed-item-error/no-test-swallowed-error",
  ]),
  fixtureRuleOverride("no-test-support-import.fixture.ts", [
    "no-test-support-import/no-test-support-import",
  ]),
  fixtureRuleOverride("no-retained-promise.fixture.ts", [
    "no-retained-promise/no-retained-promise",
  ]),
  fixtureRuleOverride("no-eager-message-catalog.fixture.ts", [
    "no-eager-message-catalog/no-eager-message-catalog",
  ]),
  fixtureRuleOverride("mutation-writes-type-only.fixture.ts", [
    "mutation-writes-type-only/mutation-writes-type-only",
  ]),
  fixtureRuleOverride("retention-source-independence.fixture.ts", [
    "retention-source-independence/retention-source-independence",
  ]),
  fixtureRuleOverride("settings-layout-primitives.fixture.ts", [
    "settings-layout-primitives/settings-layout-primitives",
  ]),
  fixtureRuleOverride("retention-oracle-owner.fixture.ts", [
    "retention-oracle-owner/retention-oracle-owner",
  ]),
  fixtureRuleOverride("no-failure-as-empty.fixture.ts", [
    "no-failure-as-empty/no-failure-as-empty",
  ]),
  fixtureRuleOverride("provider-call-error-message.fixture.ts", [
    "provider-call-error-message/provider-call-error-message",
  ]),
  fixtureRuleOverride("require-contract-domains.fixture.tsx", [
    "require-contract-domains/require-contract-domains",
  ]),
  {
    files: [".oxlint-plugins/__fixtures__/public-ssr-ambient-state.fixture.ts"],
    rules: publicSsrAmbientStateRules,
  },
  fixtureRuleOverride("auth-lifecycle.fixture.ts", [
    "auth-lifecycle/member-removal-revokes-artifacts",
    "auth-lifecycle/no-direct-auth-artifact-delete",
  ]),
  fixtureRuleOverride("forbid-process-env-outside-env-ts.fixture.ts", [
    "forbid-process-env-outside-env-ts/forbid-process-env-outside-env-ts",
    "forbid-process-env-outside-env-ts/runtime-mode-keys",
  ]),
  fixtureRuleOverride("forbid-dev-runner-config-reads.fixture.ts", [
    "forbid-dev-runner-config-reads/forbid-dev-runner-config-reads",
  ]),
  fixtureRuleOverride("local-browser-no-network.fixture.ts", [
    "local-browser-no-network/local-browser-no-network",
  ]),
  fixtureRuleOverride("require-caller-feature-access.fixture.tsx", [
    "require-caller-feature-access/require-caller-feature-access",
  ]),
  fixtureRuleOverride("no-raw-deployment-feature-read.fixture.ts", [
    "no-raw-deployment-feature-read/no-raw-deployment-feature-read",
  ]),
  fixtureRuleOverride("docs-source-policy.fixture.ts", [
    "docs-source-policy/docs-source-policy",
  ]),
  fixtureRuleOverride("third-party-notices.fixture.ts", [
    "third-party-notices/third-party-notices",
  ]),
  fixtureRuleOverride("mcp-security.fixture.ts", [
    "mcp-security/no-direct-oauth-client-join",
    "mcp-security/redact-oauth-registration-response",
  ]),
  fixtureRuleOverride("no-async-context-enter-with.fixture.ts", [
    "no-async-context-enter-with/no-async-context-enter-with",
  ]),
  fixtureRuleOverride("no-enqueue-from-event-listener.fixture.ts", [
    "no-enqueue-from-event-listener/no-enqueue-from-event-listener",
  ]),
  fixtureRuleOverride("no-redundant-base64-copy.fixture.ts", [
    "no-redundant-base64-copy/no-redundant-base64-copy",
  ]),
  fixtureRuleOverride("no-repeated-glob-construction.fixture.ts", [
    "no-repeated-glob-construction/no-repeated-glob-construction",
  ]),
  fixtureRuleOverride("no-text-encoder-byte-length.fixture.ts", [
    "no-text-encoder-byte-length/no-text-encoder-byte-length",
  ]),
  fixtureRuleOverride("no-unfiltered-query-cache-store.fixture.ts", [
    "no-unfiltered-query-cache-store/no-unfiltered-query-cache-store",
  ]),
  fixtureRuleOverride("prefer-bun-native.fixture.ts", [
    "prefer-bun-native/no-buffer-string-encoding",
    "prefer-bun-native/no-headers-from-entries",
  ]),
  fixtureRuleOverride("request-lifetime.fixture.ts", [
    "request-lifetime/confine-request-reads",
  ]),
  fixtureRuleOverride("no-literal-document-byte-limit.fixture.ts", [
    "no-literal-document-byte-limit/no-literal-document-byte-limit",
  ]),
  fixtureRuleOverride("mime-type-owner.fixture.ts", [
    "mime-type-owner/no-local-mime-type",
    "mime-type-owner/mime-type-suffix",
  ]),
  fixtureRuleOverride("no-ambient-nondeterminism.fixture.ts", [
    "no-ambient-nondeterminism/no-ambient-nondeterminism",
  ]),
  fixtureRuleOverride("calendar-day.fixture.ts", [
    "calendar-day/no-utc-user-day",
    "calendar-day/no-viewer-day-comparison",
    "calendar-day/no-local-day-format",
  ]),
  ...["calendar-day.fixture.legacy.ts", "calendar-day.fixture.stale.ts"].map(
    (file) => fixtureRuleOverride(file, ["calendar-day/no-utc-user-day"]),
  ),
  fixtureRuleOverride("calendar-day.fixture.scheduler.ts", [
    "calendar-day/no-wall-clock-scheduler-decision",
  ]),
  ...[
    "refusal-code.fixture.ts",
    "refusal-code.fixture.legacy.ts",
    "refusal-code.fixture.stale.ts",
  ].map((file) =>
    fixtureRuleOverride(file, ["refusal-code/require-refusal-code"]),
  ),
  fixtureRuleOverride("require-cn-for-classname-composition.fixture.tsx", [
    "require-cn-for-classname-composition/require-cn-for-classname-composition",
  ]),
  fixtureRuleOverride("no-body-ownership-ids.fixture.ts", [
    "no-body-ownership-ids/no-body-ownership-ids",
  ]),
  fixtureRuleOverride("no-crypto-random-uuid.fixture.ts", [
    "no-crypto-random-uuid/no-crypto-random-uuid",
  ]),
  fixtureRuleOverride("no-inline-endpoint-in-routes.fixture.ts", [
    "no-inline-endpoint-in-routes/no-inline-endpoint-in-routes",
  ]),
  fixtureRuleOverride("no-hand-built-date-range-filter.fixture.tsx", [
    "no-hand-built-date-range-filter/no-hand-built-date-range-filter",
  ]),
  fixtureRuleOverride("no-canonical-money-form-parse.fixture.ts", [
    "no-canonical-money-form-parse/no-canonical-money-form-parse",
  ]),
  fixtureRuleOverride("no-ad-hoc-inline-rename.fixture.tsx", [
    "no-ad-hoc-inline-rename/no-ad-hoc-inline-rename",
  ]),
  fixtureRuleOverride("no-first-observer-entry.fixture.ts", [
    "no-first-observer-entry/no-first-observer-entry",
  ]),
  fixtureRuleOverride("no-manual-memo.fixture.tsx", [
    "no-manual-memo/no-manual-memo",
  ]),
  fixtureRuleOverride("no-hookless-use-function.fixture.ts", [
    "no-hookless-use-function/no-hookless-use-function",
  ]),
  fixtureRuleOverride("no-inline-style-colors.fixture.tsx", [
    "no-inline-style-colors/no-inline-style-colors",
  ]),
  fixtureRuleOverride("no-raw-color-literals.fixture.ts", [
    "no-raw-color-literals/no-raw-color-literals",
    "no-raw-color-literals/no-raw-pdf-color-operators",
  ]),
  fixtureRuleOverride("no-inline-heavy-host-props.fixture.tsx", [
    "no-inline-heavy-host-props/no-inline-heavy-host-props",
  ]),
  fixtureRuleOverride("no-ad-hoc-find-shortcut.fixture.ts", [
    "no-ad-hoc-find-shortcut/no-ad-hoc-find-shortcut",
  ]),
  fixtureRuleOverride("no-hand-rolled-typed-character.fixture.ts", [
    "no-hand-rolled-typed-character/no-hand-rolled-typed-character",
  ]),
  fixtureRuleOverride("no-ambient-hotkey-format.fixture.ts", [
    "no-ambient-hotkey-format/no-ambient-hotkey-format",
  ]),
  fixtureRuleOverride("no-offset-pagination.fixture.ts", [
    "no-offset-pagination/no-offset-pagination",
  ]),
  fixtureRuleOverride("require-tenant-page-limit.fixture.ts", [
    "require-tenant-page-limit/require-tenant-page-limit",
  ]),
  fixtureRuleOverride("require-tenant-page-limit.fixture.tsx", [
    "require-tenant-page-limit/require-tenant-page-limit",
  ]),
  fixtureRuleOverride("require-tenant-page-limit.fixture.impostor.ts", [
    "require-tenant-page-limit/require-tenant-page-limit",
  ]),
  fixtureRuleOverride("no-optional-mutation-command.fixture.ts", [
    "no-optional-mutation-command/no-optional-mutation-command",
  ]),
  fixtureRuleOverride("no-physical-properties.fixture.ts", [
    "no-physical-properties/no-physical-properties",
  ]),
  fixtureRuleOverride("no-layout-motion-classes.fixture.ts", [
    "no-layout-motion-classes/no-layout-motion-classes",
  ]),
  fixtureRuleOverride("require-truncated-text.fixture.ts", [
    "require-truncated-text/require-truncated-text",
  ]),
  fixtureRuleOverride("no-painted-cutout.fixture.ts", [
    "no-painted-cutout/no-painted-cutout",
  ]),
  fixtureRuleOverride("prefer-temporal.fixture.ts", [
    "prefer-temporal/prefer-temporal",
  ]),
  fixtureRuleOverride("no-raw-api-url.fixture.ts", [
    "no-raw-api-url/no-direct-api-env",
    "no-raw-api-url/no-raw-api-url",
  ]),
  fixtureRuleOverride("no-raw-api-url.fixture.media.fixture.tsx", [
    "no-raw-api-url/no-api-media-url",
  ]),
  fixtureRuleOverride("no-raw-resource-uri.fixture.ts", [
    "no-raw-resource-uri/no-raw-resource-uri",
    "no-raw-resource-uri/require-rfc3986-resource-encoding",
  ]),
  fixtureRuleOverride("no-raw-error-logging.fixture.ts", [
    "no-raw-error-logging/no-raw-error-logging",
  ]),
  fixtureRuleOverride("no-raw-error-output.fixture.ts", [
    "no-raw-error-output/no-raw-error-output",
  ]),
  fixtureRuleOverride("require-fingerprint-fields.fixture.ts", [
    "require-fingerprint-fields/require-fingerprint-fields",
  ]),
  fixtureRuleOverride("no-raw-mcp-error-result.fixture.ts", [
    "no-raw-mcp-error-result/no-raw-mcp-error-result",
  ]),
  fixtureRuleOverride("failure-sink-handle.fixture.ts", [
    "failure-sink-handle/failure-sink-handle",
  ]),
  fixtureRuleOverride("no-redacted-log-attribute-key.fixture.ts", [
    "no-redacted-log-attribute-key/no-redacted-log-attribute-key",
  ]),
  fixtureRuleOverride("no-raw-foreground-opacity.fixture.ts", [
    "no-raw-foreground-opacity/no-raw-foreground-opacity",
  ]),
  fixtureRuleOverride("no-raw-public-law-seo.fixture.ts", [
    "no-raw-public-law-seo/no-raw-public-law-seo",
  ]),
  fixtureRuleOverride("no-discarded-toast-error.fixture.ts", [
    "no-discarded-toast-error/no-discarded-toast-error",
  ]),
  fixtureRuleOverride("no-direct-error-toast.fixture.ts", [
    "no-direct-error-toast/no-direct-error-toast",
  ]),
  fixtureRuleOverride("no-rendered-error-translation.fixture.tsx", [
    "no-rendered-error-translation/no-rendered-error-translation",
  ]),
  fixtureRuleOverride("require-valibot-message.fixture.ts", [
    "require-valibot-message/require-valibot-message",
  ]),
  fixtureRuleOverride("no-live-test-base.fixture.ts", [
    "no-live-test-base/no-live-test-base",
  ]),
  fixtureRuleOverride("no-raw-child-exit-status.fixture.ts", [
    "no-raw-child-exit-status/no-raw-child-exit-status",
  ]),
  fixtureRuleOverride("no-raw-router-invalidation.fixture.ts", [
    "no-raw-router-invalidation/no-raw-router-invalidation",
  ]),
  fixtureRuleOverride("no-raw-user-id-schema.fixture.ts", [
    "no-raw-user-id-schema/no-raw-user-id-schema",
  ]),
  fixtureRuleOverride("confine-aggregate-lock.fixture.ts", [
    "confine-aggregate-lock/confine-aggregate-lock",
  ]),
  fixtureRuleOverride("count-gated-completion.fixture.ts", [
    "count-gated-completion/count-gated-completion",
  ]),
  fixtureRuleOverride("no-object-shape-mutation.fixture.ts", [
    "no-object-shape-mutation/no-object-shape-mutation",
  ]),
  fixtureRuleOverride("no-adhoc-outcome-screen.fixture.tsx", [
    "no-adhoc-outcome-screen/no-adhoc-outcome-screen",
  ]),
  fixtureRuleOverride("collection-empty-owner.fixture.tsx", [
    "collection-empty-owner/collection-empty-owner",
  ]),
  fixtureRuleOverride("no-dialog-trigger-menu-item.fixture.tsx", [
    "no-dialog-trigger-menu-item/no-dialog-trigger-menu-item",
  ]),
  fixtureRuleOverride("no-decorated-search-input.fixture.tsx", [
    "no-decorated-search-input/no-decorated-search-input",
  ]),
  fixtureRuleOverride("no-banned-glyph.fixture.tsx", [
    "no-banned-glyph/no-banned-glyph",
  ]),
  fixtureRuleOverride("no-hand-built-document-run-queue.fixture.ts", [
    "no-hand-built-document-run-queue/no-hand-built-document-run-queue",
  ]),
  fixtureRuleOverride("no-hand-built-step-marker.fixture.tsx", [
    "no-hand-built-step-marker/no-hand-built-step-marker",
  ]),
  fixtureRuleOverride("no-component-as-column-part.fixture.tsx", [
    "no-component-as-column-part/no-component-as-column-part",
  ]),
  fixtureRuleOverride("no-decorative-heading-accent.fixture.tsx", [
    "no-decorative-heading-accent/no-decorative-heading-accent",
  ]),
  fixtureRuleOverride("no-literal-aria-label.fixture.tsx", [
    "no-literal-aria-label/no-literal-aria-label",
  ]),
  fixtureRuleOverride("no-custom-account-modal.fixture.tsx", [
    "no-custom-account-modal/no-custom-account-modal",
  ]),
  fixtureRuleOverride("no-placeholder-stella-mark.fixture.tsx", [
    "no-placeholder-stella-mark/no-placeholder-stella-mark",
  ]),
  fixtureRuleOverride("no-section-sign-glyph.fixture.tsx", [
    "no-section-sign-glyph/no-section-sign-glyph",
  ]),
  fixtureRuleOverride("no-persisted-name-placeholders.fixture.ts", [
    "no-persisted-name-placeholders/no-persisted-name-placeholders",
  ]),
  fixtureRuleOverride("no-em-dash-copy.fixture.tsx", [
    "no-em-dash-copy/no-em-dash-copy",
  ]),
  fixtureRuleOverride("no-style-substring-match.fixture.ts", [
    "no-style-substring-match/no-style-substring-match",
  ]),
  fixtureRuleOverride("no-inert-autofocus.fixture.tsx", [
    "no-inert-autofocus/no-inert-autofocus",
  ]),
  fixtureRuleOverride("no-raw-workspace-status.fixture.ts", [
    "no-raw-workspace-status/no-raw-workspace-status",
  ]),
  fixtureRuleOverride("one-statement-time-per-row-write.fixture.ts", [
    "one-statement-time-per-row-write/one-statement-time-per-row-write",
  ]),
  fixtureRuleOverride("no-optional-chain-null-compare.fixture.ts", [
    "no-optional-chain-null-compare/no-optional-chain-null-compare",
    "no-optional-chain-null-compare/no-optional-chain-absent-match",
  ]),
  fixtureRuleOverride("no-constructed-fetch-object.fixture.ts", [
    "no-constructed-fetch-object/no-constructed-fetch-object",
  ]),
  fixtureRuleOverride("no-constructed-context-value.fixture.tsx", [
    "no-constructed-context-value/no-constructed-context-value",
  ]),
  fixtureRuleOverride("no-ad-hoc-text-mark.fixture.tsx", [
    "no-ad-hoc-text-mark/no-ad-hoc-text-mark",
  ]),
  fixtureRuleOverride("no-hand-drawn-run-state.fixture.tsx", [
    "no-hand-drawn-run-state/no-hand-drawn-run-state",
  ]),
  fixtureRuleOverride("no-raw-file-input.fixture.tsx", [
    "no-raw-file-input/no-raw-file-input",
  ]),
  fixtureRuleOverride("no-ad-hoc-file-delivery.fixture.ts", [
    "no-ad-hoc-file-delivery/no-ad-hoc-file-delivery",
  ]),
  fixtureRuleOverride("no-native-ui.fixture.tsx", NO_NATIVE_UI_RULE_IDS),
  fixtureRuleOverride("no-nested-interactive.fixture.tsx", [
    "no-nested-interactive/no-nested-interactive",
  ]),
  fixtureRuleOverride("plain-button-placement-only.fixture.tsx", [
    "plain-button-placement-only/plain-button-placement-only",
  ]),
  fixtureRuleOverride("one-notice-per-write.fixture.ts", [
    "one-notice-per-write/one-notice-per-write",
  ]),
  fixtureRuleOverride("no-stale-form-reset.fixture.tsx", [
    "no-stale-form-reset/no-stale-form-reset",
  ]),
  fixtureRuleOverride("form-layout-owner.fixture.tsx", [
    "form-layout-owner/form-layout-owner",
  ]),
  fixtureRuleOverride("disabled-switch-needs-reason.fixture.tsx", [
    "disabled-switch-needs-reason/disabled-switch-needs-reason",
  ]),
  fixtureRuleOverride("no-checkbox-in-settings-row.fixture.tsx", [
    "no-checkbox-in-settings-row/no-checkbox-in-settings-row",
  ]),
  fixtureRuleOverride("no-single-item-menu.fixture.tsx", [
    "no-single-item-menu/no-single-item-menu",
  ]),
  fixtureRuleOverride("require-entity-actions-row.fixture.tsx", [
    "require-entity-actions-row/require-entity-actions-row",
  ]),
  fixtureRuleOverride("require-panel-query-activation.fixture.tsx", [
    "require-panel-query-activation/require-panel-query-activation",
  ]),
  fixtureRuleOverride("require-timestamp-tooltip.fixture.tsx", [
    "require-timestamp-tooltip/require-timestamp-tooltip",
  ]),
  fixtureRuleOverride("no-person-select.fixture.tsx", [
    "no-person-select/no-person-select",
  ]),
  fixtureRuleOverride("searchable-long-select.fixture.tsx", [
    "searchable-long-select/searchable-long-select",
  ]),
  fixtureRuleOverride("no-ad-hoc-chat-link.fixture.tsx", [
    "no-ad-hoc-chat-link/no-ad-hoc-chat-link",
  ]),
  fixtureRuleOverride("public-site-links.fixture.tsx", [
    "public-site-links/no-public-site-literal",
    "public-site-links/no-raw-in-app-href",
  ]),
  fixtureRuleOverride("primitive-size-needs-leading.fixture.tsx", [
    "primitive-size-needs-leading/primitive-size-needs-leading",
  ]),
  fixtureRuleOverride("no-font-utility-in-reader.fixture.tsx", [
    "no-font-utility-in-reader/no-font-utility-in-reader",
  ]),
  fixtureRuleOverride("no-auto-hyphenation-in-reader.fixture.tsx", [
    "no-auto-hyphenation-in-reader/no-auto-hyphenation-in-reader",
  ]),
  fixtureRuleOverride("no-justified-reader-text.fixture.tsx", [
    "no-justified-reader-text/no-justified-reader-text",
  ]),
  fixtureRuleOverride("no-raw-reader-scroll.fixture.ts", [
    "no-raw-reader-scroll/no-raw-reader-scroll",
  ]),
  fixtureRuleOverride("no-sm-breakpoint-in-desktop.fixture.tsx", [
    "no-sm-breakpoint-in-desktop/no-sm-breakpoint-in-desktop",
  ]),
  fixtureRuleOverride("no-hand-rolled-setup-choice.fixture.tsx", [
    "no-hand-rolled-setup-choice/no-hand-rolled-setup-choice",
  ]),
  fixtureRuleOverride("detached-work-durable-source.fixture.ts", [
    "detached-work-durable-source/detached-work-durable-source",
  ]),
  fixtureRuleOverride("no-hand-drawn-voice.fixture.tsx", [
    "no-hand-drawn-voice/no-hand-drawn-voice",
  ]),
  fixtureRuleOverride("form-control-name.fixture.tsx", [
    "form-control-name/form-control-name",
  ]),
  fixtureRuleOverride("no-coloured-gradient.fixture.tsx", [
    "no-coloured-gradient/no-coloured-gradient",
  ]),
  fixtureRuleOverride("dialog-footer-owns-actions.fixture.tsx", [
    "dialog-footer-owns-actions/dialog-footer-owns-actions",
  ]),
  fixtureRuleOverride("field-parts-inside-field.fixture.tsx", [
    "field-parts-inside-field/field-parts-inside-field",
  ]),
  fixtureRuleOverride("composer-attachments-in-frame.fixture.tsx", [
    "composer-attachments-in-frame/composer-attachments-in-frame",
  ]),
  fixtureRuleOverride("no-dom-node-poll-assertion.fixture.tsx", [
    "no-dom-node-poll-assertion/no-dom-node-poll-assertion",
  ]),
  fixtureRuleOverride("no-early-effect-read.fixture.tsx", [
    "no-early-effect-read/no-early-effect-read",
  ]),
  fixtureRuleOverride("control-state-owner.fixture.ts", [
    "control-state-owner/control-state-owner",
  ]),
  fixtureRuleOverride("review-decision-map-owner.fixture.ts", [
    "review-decision-map-owner/review-decision-map-owner",
  ]),
  fixtureRuleOverride("due-rows-in-laps.fixture.ts", [
    "due-rows-in-laps/due-rows-in-laps",
  ]),
  fixtureRuleOverride("stored-cursor-owner.fixture.ts", [
    "stored-cursor-owner/stored-cursor-owner",
  ]),
  fixtureRuleOverride("text-mark-not-in-button.fixture.tsx", [
    "text-mark-not-in-button/text-mark-not-in-button",
  ]),
  fixtureRuleOverride("no-secret-in-log-sink.fixture.ts", [
    "no-secret-in-log-sink/no-secret-in-log-sink",
  ]),
  fixtureRuleOverride("no-unbranded-ownership-id-param.fixture.ts", [
    "no-unbranded-ownership-id-param/no-unbranded-ownership-id-param",
  ]),
  fixtureRuleOverride("no-direct-property-table-write.fixture.ts", [
    "no-direct-property-table-write/no-direct-property-table-write",
  ]),
  fixtureRuleOverride("no-direct-field-write.fixture.ts", [
    "no-direct-field-write/no-direct-field-write",
  ]),
  fixtureRuleOverride("no-chat-table-write.fixture.ts", [
    "no-chat-table-write/no-chat-table-write",
  ]),
  fixtureRuleOverride("require-library-last-editor.fixture.ts", [
    "require-library-last-editor/require-library-last-editor",
  ]),
  fixtureRuleOverride("no-chat-turn-time-order.fixture.ts", [
    "no-chat-turn-time-order/no-chat-turn-time-order",
  ]),
  fixtureRuleOverride("no-chat-turn-ordinal-write.fixture.ts", [
    "no-chat-turn-ordinal-write/no-chat-turn-ordinal-write",
  ]),
  fixtureRuleOverride("no-direct-pdf-save.fixture.ts", [
    "no-direct-pdf-save/no-direct-pdf-save",
  ]),
  fixtureRuleOverride("no-raw-matter-visibility.fixture.ts", [
    "no-raw-matter-visibility/no-raw-matter-visibility",
  ]),
  fixtureRuleOverride("no-direct-entity-insert.fixture.ts", [
    "no-direct-entity-insert/no-direct-entity-insert",
  ]),
  fixtureRuleOverride("no-unvalidated-clause-write.fixture.ts", [
    "no-unvalidated-clause-write/no-unvalidated-clause-write",
  ]),
  fixtureRuleOverride("no-unvalidated-clause-write.fixture.unowned.ts", [
    "no-unvalidated-clause-write/no-unvalidated-clause-write",
  ]),
  fixtureRuleOverride("no-direct-template-version-write.fixture.ts", [
    "no-direct-template-version-write/no-direct-template-version-write",
  ]),
  fixtureRuleOverride("no-condition-combinator-outside-conditions.fixture.ts", [
    "no-condition-combinator-outside-conditions/no-condition-combinator-outside-conditions",
  ]),
  fixtureRuleOverride(
    "no-condition-combinator-outside-conditions.fixture.type-import.ts",
    [
      "no-condition-combinator-outside-conditions/no-condition-combinator-outside-conditions",
    ],
  ),
  fixtureRuleOverride("no-unjustified-double-assertion.fixture.ts", [
    "no-unjustified-double-assertion/no-unjustified-double-assertion",
  ]),
  fixtureRuleOverride("no-forged-plain-text.fixture.ts", [
    "no-forged-plain-text/no-forged-plain-text",
  ]),
  fixtureRuleOverride("no-untranslated-jsx-literal.fixture.tsx", [
    "no-untranslated-jsx-literal/no-untranslated-jsx-literal",
  ]),
  fixtureRuleOverride("narrative-prose-component.fixture.tsx", [
    "narrative-prose-component/require-prose",
  ]),
  fixtureRuleOverride("bun-test-hygiene.fixture.ts", [
    "bun-test-hygiene/no-focused-tests",
    "bun-test-hygiene/no-disabled-tests",
    "bun-test-hygiene/no-identical-title",
    "bun-test-hygiene/no-promise-matchers",
    "bun-test-hygiene/no-global-testing-library-screen",
    "bun-test-hygiene/no-unmanaged-database-client",
    "bun-test-hygiene/no-forced-database-drop",
    "bun-test-hygiene/require-fetch-after-all",
    "bun-test-hygiene/no-wait-for-under-fake-timers",
    "bun-test-hygiene/require-module-mock-reset",
  ]),
  fixtureRuleOverride("no-same-fixture-member-oracle.fixture.ts", [
    "no-same-fixture-member-oracle/no-same-fixture-member-oracle",
  ]),
  fixtureRuleOverride("test-timing.fixture.tsx", [
    "test-timing/no-ci-fixture-delay",
  ]),
  fixtureRuleOverride("test-timing.fixture.ts", [
    "test-timing/no-real-time-wait",
    "test-timing/no-polling-loop",
    "test-timing/no-literal-wait-timeout",
    "test-timing/no-unreasoned-timeout",
    "test-timing/no-file-existence-wait",
    "test-timing/no-unpinned-lock-wait",
  ]),
  fixtureRuleOverride("no-untyped-updates.fixture.ts", [
    "no-untyped-updates/no-untyped-updates",
  ]),
  fixtureRuleOverride("no-direct-buffer-cleanup-intent-delete.fixture.ts", [
    "no-direct-buffer-cleanup-intent-delete/no-direct-buffer-cleanup-intent-delete",
  ]),
  fixtureRuleOverride("public-case-law-db-boundary.fixture.ts", [
    "public-case-law-db-boundary/public-case-law-db-boundary",
  ]),
  fixtureRuleOverride("public-law-read-boundary.fixture.ts", [
    "public-law-read-boundary/require-language-alternate-counts",
    "public-law-read-boundary/require-configured-read-transaction",
    "public-law-read-boundary/require-owned-public-read-transport",
  ]),
  fixtureRuleOverride("require-billing-cap-crossings.fixture.ts", [
    "require-billing-cap-crossings/require-billing-cap-crossings",
  ]),
  fixtureRuleOverride("require-locked-rows-write.fixture.ts", [
    "require-locked-rows-write/require-locked-rows-write",
  ]),
  fixtureRuleOverride("require-running-entry-guard.fixture.ts", [
    "require-running-entry-guard/require-running-entry-guard",
  ]),
  fixtureRuleOverride("no-source-relative-runtime-path.fixture.ts", [
    "no-source-relative-runtime-path/no-source-relative-runtime-path",
  ]),
  fixtureRuleOverride("no-local-word-hyphens.fixture.ts", [
    "no-local-word-hyphens/no-local-word-hyphens",
  ]),
  fixtureRuleOverride("require-worker-database-login-posture.fixture.ts", [
    "require-worker-database-login-posture/require-worker-database-login-posture",
  ]),
  fixtureRuleOverride("require-audit-on-mutation.fixture.ts", [
    "require-audit-on-mutation/require-audit-on-mutation",
  ]),
  fixtureRuleOverride("require-buffer-cleanup-intent-status.fixture.ts", [
    "require-buffer-cleanup-intent-status/require-buffer-cleanup-intent-status",
  ]),
  fixtureRuleOverride("require-derived-check-enum.fixture.ts", [
    "require-derived-check-enum/require-derived-check-enum",
  ]),
  fixtureRuleOverride("require-api-error-check.fixture.ts", [
    "require-api-error-check/require-api-error-check",
  ]),
  fixtureRuleOverride("require-fetch-timeout.fixture.ts", [
    "require-fetch-timeout/require-fetch-timeout",
  ]),
  fixtureRuleOverride("no-fetch-response-body-replacement.fixture.ts", [
    "no-fetch-response-body-replacement/no-fetch-response-body-replacement",
  ]),
  fixtureRuleOverride("require-bounded-request-schema.fixture.ts", [
    "require-bounded-request-schema/require-bounded-request-schema",
  ]),
  fixtureRuleOverride("no-unbounded-response-body.fixture.ts", [
    "no-unbounded-response-body/no-unbounded-response-body",
  ]),
  fixtureRuleOverride("no-computed-key-record-assignment.fixture.ts", [
    "no-computed-key-record-assignment/no-computed-key-record-assignment",
  ]),
  fixtureRuleOverride("exhaustive-union-map.fixture.ts", [
    "exhaustive-union-map/exhaustive-union-map",
  ]),
  fixtureRuleOverride("no-suspended-shared-write.fixture.ts", [
    "no-suspended-shared-write/no-suspended-shared-write",
  ]),
  fixtureRuleOverride("require-finally-flag-reset.fixture.ts", [
    "require-finally-flag-reset/require-finally-flag-reset",
  ]),
  fixtureRuleOverride("no-identity-wrapper.fixture.ts", [
    "no-identity-wrapper/no-identity-wrapper",
  ]),
  fixtureRuleOverride("require-readonly-exported-collection.fixture.ts", [
    "require-readonly-exported-collection/require-readonly-exported-collection",
  ]),
  fixtureRuleOverride("no-hand-rolled-execute-rows.fixture.ts", [
    "no-hand-rolled-execute-rows/no-hand-rolled-execute-rows",
  ]),
  fixtureRuleOverride("no-nullable-join-nested-selection.fixture.ts", [
    "no-nullable-join-nested-selection/no-nullable-join-nested-selection",
  ]),
  fixtureRuleOverride("legislation-window.fixture.ts", [
    "legislation-window/legislation-window-through-helper",
    "legislation-window/legislation-window-hint-display-only",
  ]),
  fixtureRuleOverride("require-file-transport-disposition.fixture.ts", [
    "require-file-transport-disposition/require-file-transport-disposition",
  ]),
  fixtureRuleOverride("require-schema-form-options.fixture.tsx", [
    "require-schema-form-options/require-schema-form-options",
  ]),
  fixtureRuleOverride("require-router-select.fixture.ts", [
    "require-router-select/require-router-select",
  ]),
  fixtureRuleOverride("require-contained-handler.fixture.tsx", [
    "require-contained-handler/no-portal-under-interactive-ancestor",
    "require-contained-handler/require-contained-handler",
  ]),
  fixtureRuleOverride("require-complete-compaction-generation.fixture.ts", [
    "require-complete-compaction-generation/require-complete-compaction-generation",
  ]),
  fixtureRuleOverride("no-model-timeout-abort-signal.fixture.ts", [
    "no-model-timeout-abort-signal/no-model-timeout-abort-signal",
  ]),
  fixtureRuleOverride("require-safe-route-handlers.fixture.ts", [
    "require-safe-route-handlers/no-direct-handler-config",
    "require-safe-route-handlers/require-safe-route-handlers",
  ]),
  fixtureRuleOverride("require-write-contract.fixture.ts", [
    "require-write-contract/require-write-contract",
  ]),
  fixtureRuleOverride("require-workspace-handler-config.fixture.ts", [
    "require-workspace-handler-config/require-workspace-handler-config",
  ]),
  fixtureRuleOverride("require-safe-outbound-target.fixture.ts", [
    "require-safe-outbound-target/require-safe-outbound-target",
  ]),
  fixtureRuleOverride("require-transaction-abort.fixture.ts", [
    "require-transaction-abort/require-transaction-abort",
  ]),
  fixtureRuleOverride("security-guards.fixture.tsx", [
    "security-guards/no-raw-filename-write",
    "security-guards/no-unsanitized-href",
    "security-guards/no-unscoped-user-query",
    "security-guards/require-secure-document-response",
  ]),
  fixtureRuleOverride("require-query-key-factory.fixture.ts", [
    "require-query-key-factory/require-query-key-factory",
  ]),
  fixtureRuleOverride("require-query-options-key.fixture.ts", [
    "require-query-options-key/require-query-options-key",
  ]),
  fixtureRuleOverride("stella-toast.fixture.ts", ["stella-toast/stella-toast"]),
  fixtureRuleOverride("suppression-hygiene.fixture.tsx", [
    "no-nested-interactive/no-nested-interactive",
    "suppression-hygiene/no-unwaivable-suppression",
  ]),
  fixtureRuleOverride("suppression-hygiene.fixture.ts", [
    "suppression-hygiene/no-foreign-directive",
    "suppression-hygiene/require-description",
  ]),
  fixtureRuleOverride("s3-object-boundary.fixture.ts", [
    "s3-object-boundary/no-native-s3-object-read",
    "s3-object-boundary/no-etag-content-identity",
    "s3-object-boundary/no-native-s3-object-write",
  ]),
  fixtureRuleOverride("result-boundary.fixture.ts", [
    "result-boundary/no-throw-outside-boundary",
    "result-boundary/no-try-catch-outside-boundary",
    "result-boundary/no-rejected-result-error",
    "result-boundary/no-wrapped-rejection-type-test",
  ]),
];

// Tooling that runs from a checkout, never in a deployed runtime.
const toolingScriptFiles = [
  "scripts/**",
  "apps/*/scripts/**",
  "packages/*/scripts/**",
  "packages/scripts/**",
] as const;

// Product UI that renders to a reader: the web app, the desktop shell, and the
// shared component packages they compose.
const productUiFiles = [
  ...PRODUCT_FRONTEND_FILES,
  "apps/desktop/src/**/*.{ts,tsx}",
  "packages/ui/src/**/*.{ts,tsx}",
  "packages/workspace-ui/src/**/*.{ts,tsx}",
  "packages/chat/src/**/*.{ts,tsx}",
] as const;
const productUiComponentFiles = productUiFiles.map((glob) =>
  glob.replace("*.{ts,tsx}", "*.tsx"),
);

// The functions the React Compiler bails out of, by file: the keys of
// scripts/react-compiler-bailouts.json read `<file>::<function>`.
const reactCompilerBailoutFunctions = new Map<string, string[]>();
for (const key of Object.keys(reactCompilerBailouts)) {
  const separator = key.indexOf("::");
  const file = key.slice(0, separator);
  reactCompilerBailoutFunctions.set(file, [
    ...(reactCompilerBailoutFunctions.get(file) ?? []),
    key.slice(separator + 2),
  ]);
}

const browserSurfaceFiles = [
  "apps/web/src/**/*.{ts,tsx}",
  "apps/desktop/src/**/*.{ts,tsx}",
  "apps/landing/src/**/*.{ts,tsx}",
  "apps/playground/src/**/*.{ts,tsx}",
  "packages/ui/src/**/*.{ts,tsx}",
] as const;

// Sources bundled for a browser, webview or React Native host, where
// `import.meta.url` is not a `file:` URL. Their tests run in Bun.
const browserBundleFiles = [
  ...browserSurfaceFiles,
  "apps/extension/src/**/*.{ts,tsx}",
  "apps/mobile/src/**/*.{ts,tsx}",
  "apps/outlook/src/**/*.{ts,tsx}",
  "apps/visual-preview/browser/**/*.{ts,tsx}",
  "packages/browser-page/src/**/*.{ts,tsx}",
  "packages/chat/src/**/*.{ts,tsx}",
  "packages/mcp-apps/src/**/*.{ts,tsx}",
  "packages/workspace-ui/src/**/*.{ts,tsx}",
] as const;

// Shared `no-restricted-imports` entries.
//
// Oxlint resolves overrides by replacement, not by merge: for a given file the
// last override that mentions a rule supplies that rule's entire
// configuration. A scope that adds one import restriction therefore has to
// restate every restriction it inherits from the base rule and from the
// broader overrides that also match its files, or those bans silently stop
// being reported. Compose each scope from the groups below instead of
// retyping them; `scripts/oxlint-override-union.test.ts` fails when a scope
// drops an inherited entry without a declared reason.
const noZodImport = {
  name: "zod",
  message: "Use 'valibot' instead of 'zod'.",
};

// XML is read with saxes, one pass that validates while it reads.
const noFastXmlParserImport = {
  name: "fast-xml-parser",
  message: "Read XML with 'saxes'.",
};

const noCheerioImport = {
  name: "cheerio",
  message:
    "Use @stll/html for string loading or @stll/html for types; the main entry bundles byte decoders (encoding-sniffer and whatwg-encoding).",
};

const noClassicTypeScriptImport = {
  name: "typescript",
  message:
    "'typescript' is only the copy linters peer on, not a dependency. Use 'typescript6' for the classic API, or 'tsrs/*' for the TypeScript 7 API.",
};

// The API serves its routes from its own HTTP core on Bun.serve
// (apps/api/src/http) with valibot schemas, and the web reads them through
// @stll/api-client. Each retired module is named so none comes back.
const noRetiredHttpFrameworkImports = [
  "elysia",
  "elysia/error",
  "@elysia/cors",
  "@elysia/eden",
  "@sinclair/typebox",
  "@sinclair/typebox/compiler",
  "@sinclair/typebox/errors",
  "@sinclair/typebox/value",
].map((name) => ({
  name,
  message:
    "Routes use the API's own HTTP core (apps/api/src/http) and valibot schemas; the browser uses @stll/api-client.",
}));

// ZIP archives are read and written with @stll/docx-core/zip, whose reads
// stay within the sizes an archive declares.
const noRetiredZipImports = [
  {
    name: "jszip",
    message: "Use ZipArchive from '@stll/docx-core/zip'.",
  },
  {
    name: "client-zip",
    message: "Use createZipStream from '@stll/docx-core/zip/stream'.",
  },
];

// Transactional emails render through @stll/transactional's own components
// and renderer: react-email brought a Tailwind compiler, a syntax
// highlighter and a formatter into the API bundle that no email used.
const noReactEmailImports = [
  "@react-email/components",
  "@react-email/render",
].map((name) => ({
  name,
  message:
    "Build emails from packages/transactional/components and render them with '@stll/transactional/render'.",
}));

// Every module of the retired frameworks, by scope, for files whose
// `no-restricted-imports` entry can carry patterns. The rule fixtures use it:
// a fixture written against a retired framework exercises a rule shape no
// current code has, and passes while the rule matches nothing.
const noRetiredHttpFrameworkImportPatterns = [
  {
    group: ["elysia/**", "@elysia/**", "@elysiajs/**", "@sinclair/typebox/**"],
    message:
      "Routes use the API's own HTTP core (apps/api/src/http) and valibot schemas; a rule fixture is written in the shapes that code uses today.",
  },
];

const webLocalApiImportGroup = ["@/api/*", "@/api/**/*"];

const webProtectedRouteImportGroup = [
  "@/routes/_protected",
  "@/routes/_protected/**",
  "@/routes/_protected.*",
  "@/routes/_protected.*/**",
];

const webCrossWorkspaceImports = [
  {
    group: ["@stll/api", "@stll/api/**"],
    message:
      "apps/web reads API types from '@/generated/api-routes.gen' (bun --filter @stll/api gen:web-api-types).",
  },
  {
    group: [
      "@stll/desktop",
      "@stll/desktop/**",
      "@stll/landing",
      "@stll/landing/**",
    ],
    message: "apps/web must not import other app workspaces directly.",
  },
];

// The design system is published from its own source: it has to build,
// test, and typecheck with nothing but its declared dependencies present.
// Bans reaching sideways into an application, into a private workspace
// package, and back into itself through the package name (the intra-package
// graph is relative, so a self-reference would only survive in-repo).
const uiAppCodeImportBan = {
  group: ["@/*", "@/**", "apps/*", "apps/**", "**/apps/**"],
  message:
    "@stll/ui must not reach into application code; move the shared part into the package or keep the component in the app.",
};

const uiStandaloneImports = [
  {
    group: ["@stll/*", "@stll/*/**"],
    message:
      "@stll/ui must build standalone; it may not import another workspace package, including itself by name.",
  },
  uiAppCodeImportBan,
];

// Workspace packages that exist only to help tests, each a devDependency of
// @stll/ui. scripts/build-ui-library.ts excludes tests from the published
// entry points, so these imports stay in tests. Production src stays banned,
// and so does every package not named here.
const UI_TEST_HELPER_PACKAGES = ["@stll/property-testing"] as const;

const BUN_TEST_FILES = [
  "**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs,cjs}",
  "**/{test,tests,__tests__}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}",
];

const UI_TEST_FILES = [
  "packages/ui/src/**/*.test.{ts,tsx}",
  "packages/ui/src/**/*.dom.test.tsx",
];

const uiTestStandaloneImports = [
  {
    group: [
      "@stll/*",
      "@stll/*/**",
      ...UI_TEST_HELPER_PACKAGES.flatMap((name) => [`!${name}`, `!${name}/**`]),
    ],
    message:
      "@stll/ui tests may import only the workspace test-helper packages; any other workspace package, including @stll/ui by name, would break the standalone build.",
  },
  uiAppCodeImportBan,
];

// The all-locales folio catalog entries (and their `getFolioMessages`) bundle
// every editor locale into the importing chunk. apps/web loads English eagerly
// and each other locale on demand through `folioMessageLoaders`.
const webFolioAllLocalesImports = [
  "@stll/folio-react/messages",
  "@stll/folio-core/i18n/messages",
].map((name) => ({
  name,
  allowTypeImports: true,
  message:
    "Import one locale from '@stll/folio-react/messages/<locale>' (see folioMessageLoaders in '@/i18n/i18n-store'); the all-locales entry ships every folio catalog.",
}));

const webDatePickerImport = {
  // Both spellings: the grouped subpath is a deprecated alias of the flat one
  // and still resolves, so banning only the flat one would leave a way around.
  group: [
    "@stll/ui/date-picker-popover",
    "@stll/ui/components/date-picker-popover",
  ],
  message:
    "Use '@/components/date-picker-popover' so locale labels are injected.",
};

// use-intl's formatter formats in the UI language; FormattingProvider's
// formatter applies the reader's region, calendar, numbering and week start.
const webUseIntlFormatterImport = {
  name: "use-intl",
  importNames: ["useFormatter"],
  message:
    "Import useFormatter from '@/i18n/formatting-context', which formats in the reader's formatting locale rather than the UI language.",
};

// A citation's kind decides its chip: a paragraph of the open decision
// previews from its loaded text, another decision from its metadata. The one
// owner dispatches on that kind, so a surface never picks a chip itself.
const webCitationChipImport = {
  group: ["**/paragraph-reference", "**/decision-citation-chip"],
  message:
    "Render citations through '@/components/references/citation-chip', which picks the chip by citation kind.",
};

// use-intl's useLocale is the UI language, which differs from the formatting
// locale whenever the reader picks a regional format. Each has one named owner,
// so a call site states which one it reads.
const webUseIntlLocaleImport = {
  name: "use-intl",
  importNames: ["useLocale"],
  message:
    "Read the UI language with useMessageLocale from '@/i18n/message-locale', or the formatting locale with useFormattingLocale from '@/i18n/formatting-context'.",
};

// The package formats in the host's formatting locale, which reaches it
// through WorkspaceUiFormattingProvider; use-intl's formatter and locale are
// the UI language.
const workspaceUiUseIntlFormattingImport = {
  name: "use-intl",
  importNames: ["useFormatter", "useLocale"],
  message:
    "Import useFormatter or useFormattingLocale from './formatting', which format in the host's formatting locale rather than the UI language.",
};

// `flexRender` mounts a column's function as a component. Columns are built
// anew with new data, so what it draws starts over and an open menu closes.
const webFlexRenderImport = {
  name: "@tanstack/react-table",
  importNames: ["flexRender"],
  message:
    "Use drawColumnPart from '@/components/workspaces/table/draw-column-part', which keeps what a cell or header draws through new data.",
};

// A `PermissionGrant` proves the signed-in member's own standing, so only the
// modules that read that standing may issue one.
const webPermissionGrantIssuerImport = {
  name: "@/lib/organization/permissions/permission-grant",
  importNames: ["permissionGrantFor"],
  message:
    "Take the grant from PermissionGate or usePermissionGrant in a component, or from ensurePermissionGrant in a loader.",
};

const apiSafeIdBrandingImport = {
  name: "@/api/lib/branded-types",
  importNames: ["toSafeId"],
  message:
    "Only approved boundary modules and tests may brand raw IDs with toSafeId.",
};

// `@valibot/to-json-schema` copies every `v.metadata` key into the schema it
// emits, internal annotations included. The API converts through one owner
// that strips them; type-only imports stay allowed.
const apiValibotJsonSchemaImport = {
  name: "@valibot/to-json-schema",
  allowTypeImports: true,
  message:
    "Convert through '@/api/lib/json-schema/valibot-to-json-schema', which keeps internal v.metadata out of emitted schemas.",
};

// The portable contract helper brands any string for any id kind, so reaching
// it directly would route around both the sanctioned boundaries above and the
// SafeIdType union. apps/web re-exports it once; apps/api never imports it.
const apiPortableSafeIdBrandingImport = {
  name: "@stll/api-contract/safe-id",
  importNames: ["toSafeId"],
  message:
    "Brand ids through '@/api/lib/safe-id-boundaries', not the portable contract helper.",
};

// Un-awaited API work starts through `detached(() => work, "feature.action")`
// in the capture module, which runs it outside the caller's query counter. A
// local `createDetached` copy would take started promises and charge them to
// whichever request or job happened to start them.
const apiDetachedFactoryImport = {
  name: "@stll/errors",
  importNames: ["createDetached"],
  message:
    "Start detached work with `detached(() => work, \"feature.action\")` from '@/api/lib/analytics/capture'; pass `onRejection` for site-specific failure handling.",
};

// The model factory builds every provider text adapter and holds its stream
// to the provider stream contract (one terminal event, last; a cut-off stream
// is a run error). It also builds every provider client with the client's own
// retries off, so a request is retried only by the generation layer
// (`provider-retry-policy.ts`, held by `tanstack-ai-models.retries.test.ts`).
// An adapter or client built anywhere else skips both, so the runtime entry
// points of the adapter packages, of the provider SDKs (with the families the
// API does not use yet), and of the adapter subclass the factory builds,
// belong to the factory; type-only imports stay allowed. This rule reads
// import declarations only; `provider-client-construction` in
// `scripts/ownership/` holds the dynamic imports.
export const API_PROVIDER_ADAPTER_MODULES = PROVIDER_CLIENT_MODULES;

const apiProviderAdapterImports = API_PROVIDER_ADAPTER_MODULES.map((name) => ({
  name,
  allowTypeImports: true,
  message:
    "Build provider adapters through createTanStackTextAdapterFactory in '@/api/lib/tanstack-ai-models', which holds their streams to the provider stream contract.",
}));

// pragmatic-drag-and-drop's element adapter keeps exactly one live drop
// target, and one draggable, per element behind a private WeakMap registry:
// a second direct `dropTargetForElements`/`draggable` call on a node it is
// already watching silently replaces the first, with no error anywhere.
// That is exactly how a flat-column kanban card target once went dark, so
// each surface that plugs into the adapter funnels registration through one
// owner that can detect a same-element conflict instead of calling the
// adapter directly. `monitorForElements` (no per-element registry) is not
// restricted.
const webPragmaticDragAdapterImport = {
  name: "@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter",
  importNames: ["draggable", "dropTargetForElements"],
  message:
    "Register element drag sources and drop targets through '@/lib/drag-and-drop/element-registration'.",
};

const uiPragmaticDragAdapterImport = {
  name: "@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter",
  importNames: ["draggable", "dropTargetForElements"],
  message:
    "Register element drag sources and drop targets through the surface's registration owner (kanban: drag-interactions.ts), not directly: pragmatic-drag-and-drop keeps only one live drop target per element, so a second direct registration silently replaces the first.",
};

// The adapter is a single published entry point with no public subpaths;
// nothing should import a level deeper than the module the two bans above
// already cover.
const pragmaticDragAdapterDeepImportBan = {
  group: ["@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter/*"],
  message:
    "Import only '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter'; it has no public subpaths.",
};

// Oxlint 1.80 split the monolithic react/react-compiler rule into categories.
// These are one logical ruleset: spreads preserve the former whole-compiler
// exemption only where the compiler cannot meaningfully analyze the source.
// `react/invariant` and `react/todo` are off everywhere (base rules below).
const reactCompilerRulesOff = {
  "react/capitalized-calls": "off",
  "react/error-boundaries": "off",
  "react/exhaustive-effect-dependencies": "off",
  "react/globals": "off",
  "react/hooks": "off",
  "react/immutability": "off",
  "react/incompatible-library": "off",
  "react/memo-dependencies": "off",
  "react/no-deriving-state-in-effects": "off",
  "react/preserve-manual-memoization": "off",
  "react/purity": "off",
  "react/refs": "off",
  "react/rule-suppression": "off",
  "react/set-state-in-effect": "off",
  "react/set-state-in-render": "off",
  "react/static-components": "off",
  "react/syntax": "off",
  "react/unsupported-syntax": "off",
  "react/use-memo": "off",
  "react/void-use-memo": "off",
} satisfies NonNullable<LintScope["rules"]>;

// oxlint-tailwindcss validates generated utilities. These classes are owned by
// component CSS or inline <style> blocks instead, so list each spelling rather
// than exempting broad prefixes that could hide a Tailwind typo.
const customCssClassNames = [
  // Root colour-scheme selector defined by packages/ui/src/styles/theme.css.
  "dark",
  "animate-flow-in",
  "animate-slide-in",
  "auth-gradient",
  "catalogue-row-in",
  "chat-editor",
  "clause-directive",
  "clause-editor",
  "cli-client",
  "cli-command",
  "cli-command-character",
  "cli-cursor",
  "cli-discover-tag",
  "cli-idle-prompt",
  "cli-main-window",
  "cli-response",
  "cli-result",
  "cli-selected",
  "cli-story",
  "cli-story-auto",
  "cli-story-reflection",
  "cli-story-scene-only",
  "cli-story-transparent",
  "cli-story-two-window",
  "cli-story-wash",
  "cli-story-with-scroll-reveal",
  "cli-summary",
  "cli-window",
  "cwp-draw",
  "cwp-pop",
  "cwp-press",
  "cwp-rise",
  "document-preview-surface",
  "draft-line",
  "entity-span",
  "folio-ai-bar-editor",
  "folio-ai-bar-editor--custom-placeholder",
  "folio-ai-host",
  "folio-docx-preview",
  "folio-peek",
  "fixture-board",
  "is-assistant",
  "is-system",
  "is-user",
  "kanban-test-list",
  "line",
  "mac-titlebar",
  "mac-traffic-glyph",
  "mac-traffic-light",
  "mac-traffic-minus",
  "mac-window",
  "markdown-hybrid-editor",
  "ray",
  "reader-apparatus",
  "reader-apparatus-summary",
  "reader-body",
  "reader-case-law",
  "reader-chrome",
  "reader-note-back",
  "reader-note-label",
  "reader-note-ref",
  "reader-page-marker",
  "reader-page-tick",
  "reader-paper",
  "reader-prose",
  "reader-scroll",
  "reader-signature",
  "reader-statute",
  "research-burst",
  "review-line",
  "scan",
  "search-document-highlight",
  "showcase-description",
  "showcase-grid",
  "showcase-tile",
  "showcase-title",
  "soft-band",
  "soft-scrim",
  "soft-solid",
  "soft-surface",
  "soft-veil",
  "stella-office-spreadsheet",
  "story-step",
  "story-step-visible",
  "view-layout-preview-kanban-carry",
  "word",
] satisfies string[];

// Exact files with verified Bun execution owners; new paths do not inherit a runtime.
const bunNativeFiles = [
  ".oxlint-plugins/__tests__/no-raw-sha256.test.ts",
  ".oxlint-plugins/__tests__/no-redundant-base64-copy.test.ts",
  ".oxlint-plugins/__tests__/no-text-encoder-byte-length.test.ts",
  ".oxlint-plugins/__tests__/prefer-bun-native.test.ts",
  "apps/api/evals/template-authoring.ts",
  "apps/api/scripts/ai-native-image-canary.ts",
  "apps/api/scripts/ai-provider-canary.ts",
  "apps/api/scripts/seed-dev.ts",
  "apps/api/scripts/visual-sandbox-fonts.test.ts",
  "apps/api/scripts/visual-sandbox-fonts.ts",
  "apps/api/src/agent-auth/credentials.ts",
  "apps/api/src/db/schema/bytea.test.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/eu-ecj-notice.test.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/hu-bhgy.ts",
  "packages/case-law-adapters/src/pl-nsa.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/sk-us.test.ts",
  "apps/api/src/handlers/case-law/ingestion/parsers/eu-ecj-formex-parts.ts",
  "apps/api/src/handlers/chat/link-icons/cache.ts",
  "apps/api/src/handlers/chat/message-page.test.ts",
  "apps/api/src/handlers/chat/third-party-boundary.test.ts",
  "apps/api/src/handlers/chat/upload-files.test.ts",
  "apps/api/src/handlers/chat/upload-files.ts",
  "apps/api/src/handlers/desktop-registry/redeem-link.postgres.test.ts",
  "apps/api/src/handlers/docx-suggestions/cursor.property.test.ts",
  "apps/api/src/handlers/entities/pdf-signing-certificate.ts",
  "apps/api/src/handlers/entities/pdf-signing-signature.integration.test.ts",
  "apps/api/src/handlers/entities/pdf-signing-signature.ts",
  "apps/api/src/handlers/entities/version-cursor.test.ts",
  "apps/api/src/handlers/legal-resolve/authorization.test.ts",
  "apps/api/src/handlers/legislation/search-relaxed.contract.test.ts",
  "apps/api/src/handlers/lists/verifications/get.db.test.ts",
  "apps/api/src/lib/auth/microsoft365/graph-oauth.ts",
  "apps/api/src/handlers/soft-law/adapters/edpb.test.ts",
  "apps/api/src/handlers/soft-law/adapters/edpb.ts",
  "apps/api/src/handlers/soft-law/adapters/wp29.test.ts",
  "apps/api/src/handlers/soft-law/adapters/wp29.ts",
  "apps/api/src/handlers/soft-law/eu-expressions.db.test.ts",
  "apps/api/src/handlers/soft-law/ingestion.db.test.ts",
  "apps/api/src/handlers/templates/list-cursor.test.ts",
  "apps/api/src/handlers/templates/prepare.ts",
  "apps/api/src/handlers/workspaces/activity-cursor.test.ts",
  "apps/api/src/lib/agent-client-credential-storage.postgres.test.ts",
  "apps/api/src/lib/agent-client-credentials.postgres.test.ts",
  "apps/api/src/lib/agent-client-credentials.test.ts",
  "apps/api/src/lib/auth/http-basic-auth.ts",
  "apps/api/src/lib/auth/mcp-web-handoff.ts",
  "apps/api/src/lib/auth/session-lifetime-store.ts",
  "apps/api/src/lib/bbox/ai-generate-b-boxes.ts",
  "apps/api/src/lib/business-registries/desktop/proof.test.ts",
  "apps/api/src/lib/business-registries/desktop/proof.ts",
  "apps/api/src/lib/business-registries/desktop/renewal.postgres.test.ts",
  "apps/api/src/lib/chat/provider-image-input.test.ts",
  "apps/api/src/lib/chat/provider-image-input.ts",
  "apps/api/src/lib/content-encryption.test.ts",
  "apps/api/src/lib/content-encryption.ts",
  "apps/api/src/lib/data-url.ts",
  "apps/api/src/lib/db-pagination.test.ts",
  "apps/api/src/lib/db/operator-registrations/input.test.ts",
  "apps/api/src/lib/db/service-client-operator.ts",
  "apps/api/src/lib/email/inbound/address.ts",
  "apps/api/src/lib/email/inbound/authentication.test.ts",
  "apps/api/src/lib/email/inbound/email-file.test-fixture.ts",
  "apps/api/src/lib/email/inbound/message.test.ts",
  "apps/api/src/lib/email/inbound/original-signature.test.ts",
  "apps/api/src/lib/email/inbound/upload.db.test.ts",
  "apps/api/src/lib/entities/window-cursor.ts",
  "apps/api/src/lib/files/email-to-html.test.ts",
  "apps/api/src/lib/files/email-to-html.ts",
  "apps/api/src/lib/files/organization-file-usage-reconcile.ts",
  "apps/api/src/lib/files/pdf-signing/certificate-chain.test.ts",
  "apps/api/src/lib/files/pdf-signing/certificate-chain.ts",
  "apps/api/src/lib/files/pdf-signing/sign-pdf.test.ts",
  "apps/api/src/lib/files/pdf-signing/sign-pdf.ts",
  "apps/api/src/lib/files/pdf-signing/timestamp-trust.test.ts",
  "apps/api/src/lib/folio-collab-rooms.test.ts",
  "apps/api/src/lib/folio-collab-rooms.ts",
  "apps/api/src/lib/health/database-login-probe.postgres.test.ts",
  "apps/api/src/lib/hosted-usage-provider/verify-signature.test.ts",
  "apps/api/src/lib/hosted-usage-provider/verify-signature.ts",
  "apps/api/src/lib/legal-search/corpus-search-cursor.test.ts",
  "apps/api/src/lib/legal-search/corpus-search-cursor.ts",
  "apps/api/src/lib/mcp-upstream/oauth.ts",
  "apps/api/src/lib/member-credential-lifecycle.db.test.ts",
  "apps/api/src/lib/pagination.property.test.ts",
  "apps/api/src/lib/pagination.ts",
  "apps/api/src/lib/provider-document-adapters.test.ts",
  "apps/api/src/lib/search/cursor.test.ts",
  "apps/api/src/lib/search/cursor.ts",
  "apps/api/src/lib/stella-openrouter-text-adapter.test.ts",
  "apps/api/src/lib/tanstack-ai-models.test.ts",
  "apps/api/src/lib/workflow/ai-generate-batch.ts",
  "apps/api/src/mcp/decision-reader.logic.test.ts",
  "apps/api/src/mcp/feedback-approval.ts",
  "apps/api/src/mcp/file-comparison-links-tool.test.ts",
  "apps/api/src/mcp/file-comparison-prepare-tool.test.ts",
  "apps/api/src/mcp/file-comparison-prepare-tool.ts",
  "apps/api/src/mcp/file-comparison-run.test.ts",
  "apps/api/src/mcp/sha256-storage-parity.test.ts",
  "apps/api/src/mcp/template-tools.test.ts",
  "apps/api/src/mcp/template-tools.ts",
  "apps/api/src/scripts/mcp-canary.ts",
  "apps/api/src/tests/helpers/case-law-enrolled-fixtures.ts",
  "apps/api/src/tests/helpers/oauth-grant.ts",
  "apps/api/src/tests/helpers/read-fault-drivers.ts",
  "apps/api/src/tests/security/business-registry-credentials-rls.integration.test.ts",
  "apps/collab/src/server.test.ts",
  "apps/collab/src/server.ts",
  "apps/landing/scripts/render-og-card.ts",
  "apps/landing/src/lib/og-card.ts",
  "apps/web/src/lib/desktop-bridge.test.ts",
  "packages/agent-engine/scripts/e2e-mcp-canary.ts",
  "packages/agent-engine/src/bun-docker/provider.ts",
  "packages/business-registries/src/companies-house/client.test.ts",
  "packages/catalogue/scripts/generate-manifest.ts",
  "packages/mcp-apps/scripts/build-mcp-apps.ts",
  "packages/property-testing/src/sha256.property.test.ts",
  "packages/scripts/src/dev-runtime.ts",
  "packages/sha256/src/sha256.test.ts",
  "scripts/check-published-versions.test.ts",
  "scripts/ci-checks-partition.test.ts",
  "scripts/ci-windows-dry-run-result.test.ts",
  "scripts/cla-workflow.test.ts",
  "scripts/dated-waiver-fix-task.ts",
  "scripts/dated-waiver-publish.ts",
  "scripts/dependency-review-workflow.test.ts",
  "scripts/generated-conflicts.ts",
  "scripts/gh-retry.test.ts",
  "scripts/product-media.test.ts",
  "scripts/product-media.ts",
  "scripts/verify.test.ts",
  "scripts/verify.ts",
];

const config = {
  // Oxlint does not inherit `env` through `extends`.
  env: core.env,
  extends: [core, react, shadcn, native],
  // `typeAware` and `reportUnusedDisableDirectives` stay CLI flags: the
  // pre-commit hook and the docs-source check run without type information,
  // where every suppression of a type-aware rule would read as unused.
  options: { denyWarnings: true },
  settings: {
    shadcn: SHADCN_LINT_SETTINGS,
    // The design-system primitives render the named DOM element, so the a11y
    // rules check them as such. `Link` is left out: TanStack's `to` is not an
    // `href`, and anchor rules would misread it.
    "jsx-a11y": {
      components: {
        Button: "button",
        Input: "input",
        Label: "label",
        Textarea: "textarea",
      },
    },
    react: {
      linkComponents: [{ name: "Link", attributes: ["to"] }],
    },
    tailwindcss: {
      entryPoint: [
        { files: "apps/web/**", use: "apps/web/src/styles/app.css" },
        {
          files: "apps/desktop/**",
          use: "apps/desktop/src/mainview/index.css",
        },
        {
          files: "apps/playground/**",
          use: "apps/playground/src/styles.css",
        },
        {
          files: "apps/landing/**",
          use: "apps/landing/src/styles/global.css",
        },
        // Shared packages use the web entry point as the canonical complete
        // @stll/ui theme. Consumer-specific entry points are intentionally
        // checked above before this shared fallback.
        { files: "packages/ui/**", use: "apps/web/src/styles/app.css" },
        { files: "packages/chat/**", use: "apps/web/src/styles/app.css" },
        {
          files: "packages/workspace-ui/**",
          use: "apps/web/src/styles/app.css",
        },
      ],
      // `style` and `styles` commonly hold CSSProperties or unrelated values;
      // Tailwind classes remain covered in JSX attributes and cn/cva calls.
      exclude: { variablePatterns: ["^styles?$"] },
    },
  },
  rules: {
    "confine-aggregate-lock/confine-aggregate-lock": "error",
    // The rule holds test code to its writes and every module to how it
    // creates a state fixture.
    "no-direct-test-state/no-direct-test-state": "error",
    "count-gated-completion/count-gated-completion": "error",
    "no-object-shape-mutation/no-object-shape-mutation": "error",
    "require-static-timeout-label/require-static-timeout-label": "error",
    "no-raw-sha256/no-raw-sha256": "error",
    // Weak algorithms everywhere; public-key cryptography only in the owners
    // registered in scripts/crypto-algorithm-owners.ts.
    "crypto-algorithm-policy/crypto-algorithm-policy": "error",
    // Every base rule is decided here or in the vendored presets, never by a
    // spread: a spread replaces preset severities without naming the rules,
    // and scripts/check-oxlint-effective-config.ts fails on that.
    "stella-lowercase/stella-lowercase": "error",
    "no-first-observer-entry/no-first-observer-entry": "error",
    "no-plan-scan-node-literals/no-plan-scan-node-literals": "error",
    "no-raw-colors/no-raw-colors": "error",
    // Colour comes from the theme tokens or @stll/brand everywhere; the
    // exemptions are `colourExemptions` above, each with its reason.
    "no-raw-color-literals/no-raw-color-literals": "error",
    "no-raw-color-literals/no-raw-pdf-color-operators": "error",
    "no-inline-style-colors/no-inline-style-colors": "error",
    "no-useless-assignment": "error",
    "no-restricted-properties": ["error", regExpEscapeRestriction],
    "promise/no-return-in-finally": "error",
    // A `.then` callback returns or throws; `no-useless-return` is off below
    // so the trailing `return;` this asks for can stay.
    "promise/always-return": "error",
    "typescript/no-unnecessary-condition": [
      "error",
      { allowConstantLoopConditions: "only-allowed-literals" },
    ],
    "typescript/consistent-type-definitions": ["error", "type"],
    "no-redeclare": "error",
    // NonNullable<unknown> deliberately admits every defined handler payload;
    // Record<never, never> models empty adapter options and negative type tests.
    // This rule rejects both contracts, including unresolved Drizzle generics.
    "typescript/no-generated-empty-object-type": "off",
    "typescript/no-misused-promises": [
      "error",
      {
        checksConditionals: true,
        checksVoidReturn: { attributes: false },
      },
    ],
    "typescript/no-unsafe-enum-assignment": "error",
    "typescript/strict-boolean-expressions": [
      "error",
      { allowNullableString: true, allowNullableBoolean: true },
    ],
    "typescript/no-confusing-void-expression": [
      "error",
      { ignoreArrowShorthand: true, ignoreVoidReturningFunctions: true },
    ],
    "typescript/prefer-nullish-coalescing": [
      "error",
      { ignorePrimitives: { string: true, boolean: true } },
    ],
    "typescript/return-await": ["error", "error-handling-correctness-only"],
    // Same-scope lexical reads retain temporal-dead-zone checks. References
    // inside functions may name variables declared later; their call order
    // decides when those reads run. Class ordering stays checked.
    "eslint/no-use-before-define": [
      "error",
      {
        functions: false,
        classes: true,
        variables: false,
        allowNamedExports: false,
      },
    ],
    // Preset style rules, decided by cost: each fires far more often than
    // its fix is worth, so it stays off.
    // Route files, React components and generated modules follow their
    // framework's names, not one case (54 files).
    "unicorn/filename-case": "off",
    // Closures stay next to their only caller (1004 findings).
    "unicorn/consistent-function-scoping": "off",
    // Its fix drops the `undefined` that `useRef<T | undefined>(undefined)`
    // needs (2767 findings).
    "unicorn/no-useless-undefined": "off",
    // Style only: an if/else of statements reads as well (40 findings).
    "unicorn/prefer-ternary": "off",
    // Wrapping callback and event APIs needs `new Promise` (365 findings).
    "promise/avoid-new": "off",
    // Event handlers and stream callbacks are callbacks by design (507
    // findings).
    "promise/prefer-await-to-callbacks": "off",
    // Effects and fire-and-forget calls run outside an async function (485
    // findings).
    "promise/prefer-await-to-then": "off",
    // Arrow functions take the name of their binding (1086 findings).
    "func-names": "off",
    // Style only; `function-component-definition` owns component style (343
    // findings).
    "func-style": "off",
    // `i++` in a loop has no ASI hazard under the formatter (733 findings).
    "no-plusplus": "off",
    // As with unicorn/no-negated-condition: the negated form is often clearer
    // (237 findings).
    "no-negated-condition": "off",
    // `const x = object.x` is as clear; the fix churns without catching bugs
    // (2273 findings).
    "prefer-destructuring": "off",
    // Methods that implement an interface need not read `this` (26 findings).
    "class-methods-use-this": "off",
    // A TaggedError family lives beside the module that raises it (86
    // findings).
    "max-classes-per-file": "off",
    // Trailing comments document table rows and literal values (962 findings).
    "no-inline-comments": "off",
    "no-live-test-base/no-live-test-base": "error",
    "no-raw-child-exit-status/no-raw-child-exit-status": "error",
    // The upstream rule treats String#slice like Array#slice and can turn
    // substring checks into single-character Set membership under --fix.
    // It has no fix-only option.
    "unicorn/prefer-set-has": "off",
    // Design-system rules (@shadcn/lint): policy, overlap resolution, and
    // backlog handling live in scripts/design-lint-policy.ts.
    ...SHADCN_LINT_RULES,
    // Override ultracite defaults for Stella
    // The generic rule fires on every sequential await, including the ones a
    // stream, a cursor, a rate limit, or an ordered write requires; it was
    // waived far more often than it was obeyed. The cost it exists to catch
    // is per-iteration I/O, which `scripts/db-await-in-loop.ts` and
    // `no-network-await-in-loop` flag with the owner in hand.
    "no-await-in-loop": "off",
    "no-console": "error",
    "no-unused-vars": [
      "error",
      {
        argsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
        ignoreRestSiblings: true,
        varsIgnorePattern: "^_",
      },
    ],
    // The TypeScript extension below recognizes returned thenables. Retain
    // the base rule only for JavaScript through the override below.
    "require-await": "off",

    "typescript/require-await": "error",

    // Stylistic only; the negated form (`a !== b ? x : y`) is often
    // clearer than the swapped equivalent. No bug-catching value.
    "unicorn/no-negated-condition": "off",
    // Net-positive a11y rule but blanket-disabled here because many
    // role attributes live on coss/Base UI primitives where swapping
    // to a semantic tag breaks composition (e.g. `<div role="row">`
    // inside a non-table grid). Re-enable and clean up per-file.
    "jsx-a11y/prefer-tag-over-role": "off",
    // Disabled: render-prop buttons whose accessible name comes from dynamic
    // children, and intentionally empty `<th />` cells (selection and action
    // columns), read as unlabelled controls.
    "jsx-a11y/control-has-associated-label": "off",
    // Disabled: the `??=` form it suggests can re-trigger
    // `typescript/no-unnecessary-condition` on typed-as-defined
    // properties (e.g. `result.fonts ??= {}`). Pure stylistic anyway.
    "logical-assignment-operators": "off",

    // React correctness is checked in every app and shared package.
    "react/jsx-key": "error",
    "react/jsx-props-no-spread-multi": "error",
    "react/no-array-index-key": "error",
    "react/no-danger-with-children": "error",
    "react/void-dom-elements-no-children": "error",
    // The web sync wrapper owns a dependency array just like useEffect.
    // useMountEffect is deliberately dependency-less and stays unregistered.
    "react/exhaustive-deps": [
      "error",
      { additionalHooks: "(useExternalSyncEffect|useLayoutSyncEffect)" },
    ],
    // Ultracite configures only named components as arrows, leaving Oxlint's
    // function-expression default for memo callbacks in conflict with
    // `prefer-arrow-callback`. Use one total component style.
    "react/function-component-definition": [
      "error",
      {
        namedComponents: "arrow-function",
        unnamedComponents: "arrow-function",
      },
    ],
    "react/jsx-no-script-url": ["error", { includeFromSettings: true }],
    "react/no-unknown-property": "error",
    // Allow component creation in prop position: i18n rich-text render
    // callbacks (`t.rich({ link: (chunks) => <a/> })`) and IIFE-as-prop
    // element builders are idiomatic here and are not remounted components.
    "react/no-unstable-nested-components": ["error", { allowAsProps: true }],

    // Keep `import/no-cycle`: current web profiling puts it below 1% of rule
    // time. The Module Side Effects section in AGENTS.md documents the TDZ class
    // of bugs that circular imports cause with module-level singletons.
    // The rule has 0 current hits, but its job is regression protection.
    "import/no-cycle": "error",

    // Disabled: `typescript/consistent-type-imports` already enforces type-only
    // imports, including web where `verbatimModuleSyntax` is disabled.
    // The lint rule only checks the stylistic placement of the `type`
    // keyword inside the import (`import { type X }` vs `import type
    // { X }`) — pure formatting, ~11% of lint time, no bug-catching value.
    "import/consistent-type-specifier-style": "off",

    // Disabled: rule visits ~33k AST nodes to enforce adjacency between
    // get/set accessors for the same property. The codebase models state
    // through plain objects, hooks, and Drizzle queries — class
    // get/set pairs are essentially absent — so the rule fires on
    // nothing while taking ~10% of lint time.
    "eslint/grouped-accessor-pairs": "off",
    "no-restricted-imports": [
      "error",
      {
        paths: [
          noZodImport,
          noFastXmlParserImport,
          noClassicTypeScriptImport,
          ...noRetiredHttpFrameworkImports,
          ...noRetiredZipImports,
          ...noReactEmailImports,
        ],
      },
    ],
    "no-bare-error/no-bare-error": "error",
    "no-raw-api-error-telemetry/no-raw-api-error-telemetry": "error",
    "capability-request/capability-request": "error",
    "no-minted-auth-provider-id/no-minted-auth-provider-id": "error",
    "ai-output-strict-schema/ai-output-strict-schema": "error",
    "decision-shaped-output-schema/decision-shaped-output-schema": "error",
    "require-complete-compaction-generation/require-complete-compaction-generation":
      "error",
    "no-model-timeout-abort-signal/no-model-timeout-abort-signal": "error",
    "no-domain-enum/no-domain-enum": "error",
    "tagged-error-requires-message/tagged-error-requires-message": "error",
    "provider-call-error-message/provider-call-error-message": "error",
    "require-custom-jsonb-column/require-custom-jsonb-column": "error",
    // The column-cast allowlist lives in per-file overrides below, scoped to
    // the files that own the schema objects, so the same spelling elsewhere
    // stays flagged.
    "no-bare-jsonb-cast/no-bare-jsonb-cast": "error",
    "no-hand-rolled-sql-case/no-hand-rolled-sql-case": "error",
    "no-hand-rolled-role-set/no-hand-rolled-role-set": "error",
    "require-timestamptz-column/require-timestamptz-column": "error",
    "no-naive-timestamp-cast/no-naive-timestamp-cast": "error",
    "no-inline-timestamp-cursor-sql/no-inline-timestamp-cursor-sql": "error",
    "no-variable-arity-values/no-variable-arity-values": "error",
    "require-timestamp-id-cursor-codec/require-timestamp-id-cursor-codec":
      "error",
    "require-tenant-page-limit/require-tenant-page-limit": "error",
    "no-direct-audit-log-insert/no-direct-audit-log-insert": "error",
    "no-direct-clause-variant-insert/no-direct-clause-variant-insert": "error",
    "no-ad-hoc-chat-request/no-ad-hoc-chat-request": "error",
    "scanned-file-boundary/scanned-file-boundary": "error",
    "no-document-xml-element-regex/no-document-xml-element-regex": "error",
    "no-direct-property-table-write/no-direct-property-table-write": "error",
    "no-direct-entity-insert/no-direct-entity-insert": "error",
    "no-direct-field-write/no-direct-field-write": "error",
    "no-independent-fallback-state/no-independent-fallback-state": "error",
    "no-direct-ai-config-write/no-direct-ai-config-write": "error",
    "no-direct-folio-snapshot-retirement/no-direct-folio-snapshot-retirement":
      "error",
    "no-direct-legislation-revision-write/no-direct-legislation-revision-write":
      "error",
    "no-direct-decision-identifier-column-write/no-direct-decision-identifier-column-write":
      "error",
    "case-law-graph-write-owner/case-law-graph-write-owner": "error",
    "no-unvalidated-clause-write/no-unvalidated-clause-write": "error",
    "no-direct-template-version-write/no-direct-template-version-write":
      "error",
    "no-condition-combinator-outside-conditions/no-condition-combinator-outside-conditions":
      "error",
    "no-direct-buffer-cleanup-intent-delete/no-direct-buffer-cleanup-intent-delete":
      "error",
    "require-buffer-cleanup-intent-status/require-buffer-cleanup-intent-status":
      "error",
    // Cursor query fields come from `paginationCursorSchema()`, which owns the
    // length cap and the description an MCP client reads. The BOE search
    // cursor is not that: it is an upstream page number, validated by its own
    // syntax pattern and capped at five characters.
    "require-pagination-cursor-schema/require-pagination-cursor-schema": [
      "error",
      {
        allowedFiles: ["apps/api/src/handlers/legislation/boe/search.ts"],
      },
    ],
    // Anchored on the timestamp column, so the operand is always required
    // to carry the safe form; helpers that emit their own cast are named in
    // `allowedOperandCalls` rather than inferred from shape.
    "no-truncated-timestamp-comparison/no-truncated-timestamp-comparison": [
      "error",
      {
        allowedOperandCalls: [
          "pgTimestampCursorBoundary",
          "pgTimestampCursorValue",
          "timestampCasToken",
          "databaseNow",
        ],
      },
    ],
    // The operand the rule above lets through under `::timestamptz`: a
    // Date is still truncated there. Changed lines only until its rollout
    // in scripts/guard-rollouts ends.
    "no-truncated-timestamp-comparison/no-date-under-timestamp-cast": "error",
    // A chat turn's start time does not order turns; `lib/chat/turn-order.ts`
    // states the order from the turn's ordinal. Changed lines only until its
    // rollout in scripts/guard-rollouts ends.
    "no-chat-turn-time-order/no-chat-turn-time-order": "error",
    // The database assigns a chat turn's position and the thread's counter;
    // no product code writes either column. Changed lines only until its
    // rollout in scripts/guard-rollouts ends.
    "no-chat-turn-ordinal-write/no-chat-turn-ordinal-write": "error",
    "no-spread-input-in-query-key/no-spread-input-in-query-key": "error",
    "no-facade-imports/no-facade-imports": "error",
    "no-strict-stored-ast/no-strict-stored-ast": "error",
    "docs-source-policy/docs-source-policy": "error",
    // Code or data ported from a named third-party project is backed by a
    // notice file that names it, and a published package ships that notice.
    // Changed lines only until its rollout in scripts/guard-rollouts ends.
    "third-party-notices/third-party-notices": "error",
    "no-unsafe-inner-html/no-unsafe-inner-html": "error",
    "no-static-catalogue-route-import/no-static-catalogue-route-import": [
      "error",
      {
        routeFiles: [
          "apps/web/src/routes/knowledge/tools.tsx",
          "apps/web/src/routes/knowledge/-member/tools.page.tsx",
          "apps/web/src/routes/knowledge/-member/member-tools-page.tsx",
          "apps/web/src/routes/knowledge/-components/catalogue/tool-detail-inspector-registration.tsx",
        ],
      },
    ],
    "suppression-hygiene/require-description": "error",
    "suppression-hygiene/canonical-rule-id": "error",
    "suppression-hygiene/no-foreign-directive": "error",
    "typescript/ban-ts-comment": [
      "error",
      {
        "ts-expect-error": "allow-with-description",
        "ts-ignore": true,
        "ts-nocheck": false,
        "ts-check": false,
        minimumDescriptionLength: 3,
      },
    ],
    "no-nanoid/no-nanoid": "error",
    "no-section-sign-glyph/no-section-sign-glyph": "error",
    "no-persisted-name-placeholders/no-persisted-name-placeholders": "error",
    "no-style-substring-match/no-style-substring-match": "error",
    "no-inert-autofocus/no-inert-autofocus": "error",
    "no-hand-built-date-range-filter/no-hand-built-date-range-filter": "error",
    "confine-server-reads/confine-server-reads": "error",
    "no-direct-matter-glyph/no-direct-matter-glyph": "error",
    "no-unowned-icon/no-unowned-icon": "error",
    "no-stale-form-reset/no-stale-form-reset": "error",
    "form-layout-owner/form-layout-owner": "error",
    "no-direct-entity-glyph/no-direct-entity-glyph": "error",
    "no-direct-lucide-import/no-direct-lucide-import": "error",
    "no-raw-property-assert/no-raw-property-assert": "error",
    "no-raw-user-avatar-primitive/no-raw-user-avatar-primitive": "error",
    "no-shadowed-user-name-helpers/no-shadowed-user-name-helpers": "error",
    "no-hand-rolled-user-identity/no-hand-rolled-user-identity": "error",
    "no-hand-rolled-contact-mark/no-hand-rolled-contact-mark": "error",
    "no-hand-rolled-reference-chip/no-hand-rolled-reference-chip": "error",
    "no-unpaired-playbook-verdict/no-unpaired-playbook-verdict": "error",
    "require-relative-time-helpers/require-relative-time-helpers": "error",
    "no-raw-date-input/no-raw-date-input": "error",
    "no-unvalidated-json-domain-cast/no-unvalidated-json-domain-cast": "error",
    "no-unjustified-double-assertion/no-unjustified-double-assertion": "error",
    "no-forged-plain-text/no-forged-plain-text": "error",
    "no-partial-record-satisfies/no-partial-record-satisfies": "error",
    "require-contained-handler/no-portal-under-interactive-ancestor": "error",
    "require-contained-handler/require-contained-handler": "error",
    "require-function-replacer/require-function-replacer": "error",

    // Object keys follow meaning (id first, related fields together).
    "sort-keys": "off",
    // promise/always-return requires the trailing `return;` in `.then`
    // callbacks that this rule flags.
    "no-useless-return": "off",
    // Only a handful of task markers exist; "todo" is also domain vocabulary
    // (kanban todos, React Compiler "Todo" bailouts).
    "no-warning-comments": "off",
    "no-unmodified-loop-condition": [
      "error",
      { checkConditionalExpressions: true },
    ],
    ...SIZE_LINT_RULES,

    // Annotations on literal initializers are deliberate widening
    // (`const marker: string = "…"`); removing them narrows to the literal.
    "typescript/no-inferrable-types": "off",

    // Redundant with switch-exhaustiveness-check: an exhaustive switch
    // covers every union member by construction, so a `default:` clause
    // would be unreachable. Use exhaustive cases for internal
    // discriminated unions; per-line disable switch-exhaustiveness for
    // genuinely wide enums (OOXML w:numFmt etc.) where default+fallthrough
    // is the intended behaviour.
    "default-case": "off",

    // A `default:` clause must not hide an unhandled member of a closed union.
    // Catch-all parsers over genuinely open upstream strings should narrow the
    // known domain first or carry a scoped suppression explaining that the
    // default represents an explicit unknown-upstream disposition.
    "typescript/switch-exhaustiveness-check": [
      "error",
      {
        considerDefaultExhaustiveForUnions: false,
        requireDefaultForNonUnion: true,
      },
    ],
    // Interpolate only values with a meaningful string form: a nullish,
    // `any`, RegExp or `never` operand renders "undefined", "[object ...]" or
    // a pattern where text was meant. Numbers and booleans stay allowed.
    "typescript/restrict-template-expressions": [
      "error",
      {
        allowAny: false,
        allowBoolean: true,
        allowNever: false,
        allowNullish: false,
        allowNumber: true,
        allowRegExp: false,
      },
    ],

    // Formatting only: braces around `case` bodies.
    "unicorn/switch-case-braces": "off",
    // Formatting only: the letter case of `\x`/`\u` escapes.
    "unicorn/escape-case": "off",
    // `\x1b` and `\u001b` name the same character.
    "unicorn/no-hex-escape": "off",
    // A global regex `replace` and `replaceAll` behave the same.
    "unicorn/prefer-string-replace-all": "off",
    // Nearly every hit is a test double spelling out a fake upstream body.
    "unicorn/prefer-response-static-json": "off",
    // Filling a new Map or Set line by line reads as well as a literal.
    "unicorn/no-immediate-mutation": "off",
    // Disabled: the legitimate "throw Error() needs new" case is already
    // covered (more strictly) by the custom no-bare-error rule, and oxlint
    // 1.70+ broadened this rule to flag error-named factory calls in a class
    // `extends` clause — a false positive on the better-result
    // `TaggedError("X")<{...}>()` pattern used throughout the codebase.
    "unicorn/throw-new-error": "off",
    // Flags `for (const n of [...el.childNodes])`, where the copy detaches a
    // live NodeList (or Set) from the mutations the loop body makes.
    "unicorn/no-useless-spread": "off",
    // `(await response.json()).field` is clear; a temporary adds nothing.
    "unicorn/no-await-expression-member": "off",
    // `Array.from(x)` and `[...x]` are equivalent copies.
    "unicorn/prefer-spread": "off",
    // Restates the core preset: the fix mutates the mapped items and
    // contradicts no-computed-key-record-assignment, so object spread is the
    // one record copy. scripts/oxlint-rule-decisions.test.ts holds it off.
    "oxc/no-map-spread": "off",

    // Naming convention only (`[value, setValue]`).
    "react/hook-use-state": "off",
    // These categories report React Compiler implementation limits and internal
    // invariants. The former monolithic rule filtered them unless
    // reportAllBailouts was enabled; keep that behavior while actionable
    // categories remain enabled by Ultracite.
    "react/invariant": "off",
    // Compiler implementation limits, as with react/invariant above.
    "react/todo": "off",
    // no-unsafe-inner-html checks what reaches `dangerouslySetInnerHTML`.
    "react/no-danger": "off",
    // Naming convention only, like hook-use-state above.
    "react/jsx-handler-names": "off",

    // Libraries document members of their default export (`fc.property`).
    "import/no-named-as-default-member": "off",
    // Libraries document their default export as the entry point
    // (`import Bold from "@tiptap/extension-bold"`).
    "import/no-named-as-default": "off",

    // The rule is still nursery; restrict it to actual nullish operands so
    // replacing a truthiness check cannot change 0/false/empty-string behavior.
    "typescript/prefer-optional-chain": ["error", { requireNullish: true }],
    "typescript/only-throw-error": [
      "error",
      {
        allow: [
          {
            from: "package",
            name: ["Redirect", "AnyRedirect", "NotFoundError"],
            package: "@tanstack/router-core",
          },
        ],
      },
    ],
    // It rewrites `x as NonNullable<T>` to `x!`, which no-non-null-assertion
    // bans.
    "typescript/non-nullable-type-assertion-style": "off",

    // Importing a symbol, then exporting it, is how a module that also uses
    // it locally re-exports it.
    "unicorn/prefer-export-from": "off",
    // Its parseInt(x, 10) -> Number(x) transform is not semantics-preserving
    // (lenient prefix parsing, "" handling, hex strings); ingestion adapters
    // rely on parseInt behavior.
    "unicorn/prefer-number-coercion": "off",
    // Style only: one `push` with several arguments.
    "unicorn/prefer-single-call": "off",
    // Style only: `a="x"` over `a={"x"}` in JSX.
    "react/jsx-curly-brace-presence": "off",
    // Short patterns read better with positional groups.
    "prefer-named-capture-group": "off",
    // Quotes and apostrophes render correctly in JSX text.
    "react/no-unescaped-entities": "off",
    // Fires on any method named setState; no class components exist here.
    "react/no-set-state": "off",
    // Arrow components take their name from the binding.
    "react/display-name": "off",

    // The React Compiler memoizes context values where it compiles, and this
    // built-in misses the React 19 `<XContext value>` form for an imported
    // context. no-constructed-context-value covers the code the compiler does
    // not reach.
    "react/jsx-no-constructed-context-values": "off",
  },
  ignorePatterns: OXLINT_IGNORE_PATTERNS,

  jsPlugins: [
    { name: "gdp-ts", specifier: "./scripts/oxlint-presets/gdp-plugin.mjs" },
    "./.oxlint-plugins/require-contract-domains.ts",
    "./.oxlint-plugins/require-static-timeout-label.ts",
    ...SHADCN_LINT_JS_PLUGINS,
    ...UI_STYLE_OWNERSHIP_JS_PLUGINS,
    // The package's plugins load through local re-exports; the modules say why.
    "./scripts/oxlint-presets/stella-lowercase-plugin.mjs",
    "./.oxlint-plugins/no-raw-cache-control.ts",
    "./.oxlint-plugins/no-raw-cloudfront-viewer-header.ts",
    "./.oxlint-plugins/confine-sql-close.ts",
    "./.oxlint-plugins/confine-online-ddl.ts",
    "./.oxlint-plugins/raw-hash-from-source-fingerprint.ts",
    "./.oxlint-plugins/checked-stored-payload-read.ts",
    "./.oxlint-plugins/no-raw-sha256.ts",
    "./.oxlint-plugins/crypto-algorithm-policy.ts",
    "./.oxlint-plugins/no-hand-rolled-concurrency.ts",
    "@tanstack/eslint-plugin-query",
    "@tanstack/eslint-plugin-router",
    "./.oxlint-plugins/drizzle.ts",
    { name: "tailwindcss", specifier: "./scripts/oxlint-presets/tailwind.ts" },
    "./scripts/oxlint-presets/no-raw-colors-plugin.mjs",
    "./.oxlint-plugins/no-raw-date-input.ts",
    "./.oxlint-plugins/no-native-ui.ts",
    "./.oxlint-plugins/no-nested-interactive.ts",
    "./.oxlint-plugins/plain-button-placement-only.ts",
    "./.oxlint-plugins/no-stale-form-reset.ts",
    "./.oxlint-plugins/form-layout-owner.ts",
    "./.oxlint-plugins/disabled-switch-needs-reason.ts",
    "./.oxlint-plugins/no-checkbox-in-settings-row.ts",
    "./.oxlint-plugins/decision-bar-owns-choices.ts",
    "./.oxlint-plugins/no-single-item-menu.ts",
    "./.oxlint-plugins/require-entity-actions-row.ts",
    "./.oxlint-plugins/require-panel-query-activation.ts",
    "./.oxlint-plugins/require-timestamp-tooltip.ts",
    "./.oxlint-plugins/no-raw-date-parsing.ts",
    "./.oxlint-plugins/prefer-temporal.ts",
    "./.oxlint-plugins/no-raw-locale-format.ts",
    "./.oxlint-plugins/no-input-dir-auto.ts",
    "./.oxlint-plugins/require-dir-on-rendered-name.ts",
    "./.oxlint-plugins/require-in-flow-viewport-popup.ts",
    "./.oxlint-plugins/no-unformatted-number.ts",
    "./.oxlint-plugins/no-literal-minor-unit-scale.ts",
    "./.oxlint-plugins/no-literal-document-byte-limit.ts",
    "./.oxlint-plugins/mime-type-owner.ts",
    "./.oxlint-plugins/no-canonical-money-form-parse.ts",
    "./.oxlint-plugins/no-raw-foreground-opacity.ts",
    "./.oxlint-plugins/no-ad-hoc-inline-rename.ts",
    "./.oxlint-plugins/no-first-observer-entry.ts",
    "./.oxlint-plugins/no-manual-memo.ts",
    "./.oxlint-plugins/no-plan-scan-node-literals.ts",
    "./.oxlint-plugins/no-hookless-use-function.ts",
    "./.oxlint-plugins/no-inline-style-colors.ts",
    "./.oxlint-plugins/no-raw-color-literals.ts",
    "./.oxlint-plugins/no-inline-heavy-host-props.ts",
    "./.oxlint-plugins/no-ad-hoc-find-shortcut.ts",
    "./.oxlint-plugins/no-hand-rolled-typed-character.ts",
    "./.oxlint-plugins/no-ambient-hotkey-format.ts",
    "./.oxlint-plugins/no-ambient-nondeterminism.ts",
    "./.oxlint-plugins/calendar-day.ts",
    "./.oxlint-plugins/refusal-code.ts",
    "./.oxlint-plugins/no-physical-properties.ts",
    "./.oxlint-plugins/no-layout-motion-classes.ts",
    "./.oxlint-plugins/require-truncated-text.ts",
    "./.oxlint-plugins/no-painted-cutout.ts",
    "./.oxlint-plugins/no-body-ownership-ids.ts",
    "./.oxlint-plugins/no-raw-error-logging.ts",
    "./.oxlint-plugins/no-raw-error-output.ts",
    "./.oxlint-plugins/no-raw-mcp-error-result.ts",
    "./.oxlint-plugins/failure-sink-handle.ts",
    "./.oxlint-plugins/require-fingerprint-fields.ts",
    "./.oxlint-plugins/require-invoice-link-delivery-gate.ts",
    "./.oxlint-plugins/no-redacted-log-attribute-key.ts",
    "./.oxlint-plugins/no-untyped-updates.ts",
    "./.oxlint-plugins/no-nanoid.ts",
    "./.oxlint-plugins/require-oauth-grant-admission.ts",
    "./.oxlint-plugins/no-placeholder-stella-mark.ts",
    "./.oxlint-plugins/no-section-sign-glyph.ts",
    "./.oxlint-plugins/no-persisted-name-placeholders.ts",
    "./.oxlint-plugins/no-em-dash-copy.ts",
    "./.oxlint-plugins/no-style-substring-match.ts",
    "./.oxlint-plugins/no-inert-autofocus.ts",
    "./.oxlint-plugins/no-raw-workspace-status.ts",
    "./.oxlint-plugins/one-statement-time-per-row-write.ts",
    "./.oxlint-plugins/no-optional-chain-null-compare.ts",
    "./.oxlint-plugins/no-constructed-fetch-object.ts",
    "./.oxlint-plugins/no-constructed-context-value.ts",
    "./.oxlint-plugins/no-hand-built-date-range-filter.ts",
    "./.oxlint-plugins/no-direct-matter-glyph.ts",
    "./.oxlint-plugins/no-unowned-icon.ts",
    "./.oxlint-plugins/no-direct-entity-glyph.ts",
    "./.oxlint-plugins/no-direct-lucide-import.ts",
    "./.oxlint-plugins/no-raw-property-assert.ts",
    "./.oxlint-plugins/no-test-support-import.ts",
    "./.oxlint-plugins/no-retained-promise.ts",
    "./.oxlint-plugins/no-eager-message-catalog.ts",
    "./.oxlint-plugins/mutation-writes-type-only.ts",
    "./.oxlint-plugins/retention-source-independence.ts",
    "./.oxlint-plugins/retention-oracle-owner.ts",
    "./.oxlint-plugins/settings-layout-primitives.ts",
    "./.oxlint-plugins/no-banned-glyph.ts",
    "./.oxlint-plugins/no-hand-built-document-run-queue.ts",
    "./.oxlint-plugins/no-hand-built-step-marker.ts",
    "./.oxlint-plugins/no-custom-account-modal.ts",
    "./.oxlint-plugins/no-raw-file-input.ts",
    "./.oxlint-plugins/no-ad-hoc-file-delivery.ts",
    "./.oxlint-plugins/no-person-select.ts",
    "./.oxlint-plugins/searchable-long-select.ts",
    "./.oxlint-plugins/no-ad-hoc-text-mark.ts",
    "./.oxlint-plugins/no-hand-drawn-run-state.ts",
    "./.oxlint-plugins/no-raw-user-avatar-primitive.ts",
    "./.oxlint-plugins/no-shadowed-user-name-helpers.ts",
    "./.oxlint-plugins/no-hand-rolled-user-identity.ts",
    "./.oxlint-plugins/no-hand-rolled-contact-mark.ts",
    "./.oxlint-plugins/no-hand-rolled-reference-chip.ts",
    "./.oxlint-plugins/no-unpaired-playbook-verdict.ts",
    "./.oxlint-plugins/require-relative-time-helpers.ts",
    "./.oxlint-plugins/no-crypto-random-uuid.ts",
    "./.oxlint-plugins/s3-object-boundary.ts",
    "./.oxlint-plugins/no-raw-use-effect.ts",
    "./.oxlint-plugins/no-raw-use-layout-effect.ts",
    "./.oxlint-plugins/mobile-window-overlay-owner.ts",
    "./.oxlint-plugins/mobile-chevron-owner.ts",
    "./.oxlint-plugins/mobile-sized-text-fixed.ts",
    "./.oxlint-plugins/mobile-header-items-owner.ts",
    "./.oxlint-plugins/mobile-empty-section.ts",
    "./.oxlint-plugins/mobile-file-name-owner.ts",
    "./.oxlint-plugins/mobile-bar-insets-owner.ts",
    "./.oxlint-plugins/mobile-load-failure-needs-retry.ts",
    "./.oxlint-plugins/mobile-header-shown-owner.ts",
    "./.oxlint-plugins/tooltip-provider-owner.ts",
    "./.oxlint-plugins/copy-feedback-owner.ts",
    "./.oxlint-plugins/sql-client-owner.ts",
    "./.oxlint-plugins/skill-access-owner.ts",
    "./.oxlint-plugins/no-direct-unsaved-work-guard.ts",
    "./.oxlint-plugins/require-cn-for-classname-composition.ts",
    "./.oxlint-plugins/no-ref-mirror.ts",
    "./.oxlint-plugins/no-adhoc-outcome-screen.ts",
    "./.oxlint-plugins/collection-empty-owner.ts",
    "./.oxlint-plugins/no-shared-suspense-query.ts",
    "./.oxlint-plugins/no-raw-query-error-capture.ts",
    "./.oxlint-plugins/no-bare-chrome-query.ts",
    "./.oxlint-plugins/query-data-requires-state.ts",
    "./.oxlint-plugins/no-strict-route-read-in-chrome.ts",
    "./.oxlint-plugins/no-route-context-in-panel-tabs.ts",
    "./.oxlint-plugins/no-render-phase-update.ts",
    "./.oxlint-plugins/no-effect-state-write.ts",
    "./.oxlint-plugins/no-ref-callback-state-write.ts",
    "./.oxlint-plugins/no-current-target-in-updater.ts",
    "./.oxlint-plugins/require-schema-form-options.ts",
    "./.oxlint-plugins/require-router-select.ts",
    "./.oxlint-plugins/require-loader-prefetch.ts",
    "./.oxlint-plugins/query-invalidation-scope.ts",
    "./.oxlint-plugins/require-matter-affordance.ts",
    "./.oxlint-plugins/require-identity-visual.ts",
    "./.oxlint-plugins/require-matter-option-label.ts",
    "./.oxlint-plugins/no-raw-route-query-client.ts",
    "./.oxlint-plugins/no-discarded-toast-error.ts",
    "./.oxlint-plugins/one-notice-per-write.ts",
    "./.oxlint-plugins/no-direct-error-toast.ts",
    "./.oxlint-plugins/no-rendered-error-translation.ts",
    "./.oxlint-plugins/require-valibot-message.ts",
    "./.oxlint-plugins/no-live-test-base.ts",
    "./.oxlint-plugins/no-raw-child-exit-status.ts",
    "./.oxlint-plugins/no-raw-router-invalidation.ts",
    "./.oxlint-plugins/no-optional-mutation-command.ts",
    "./.oxlint-plugins/no-beforeload-redirect.ts",
    "./.oxlint-plugins/no-document-redirect.ts",
    "./.oxlint-plugins/route-pending-component.ts",
    "./.oxlint-plugins/require-safe-route-handlers.ts",
    "./.oxlint-plugins/require-workspace-handler-config.ts",
    "./.oxlint-plugins/require-write-contract.ts",
    "./.oxlint-plugins/no-inline-endpoint-in-routes.ts",
    "./.oxlint-plugins/security-guards.ts",
    "./.oxlint-plugins/no-unbranded-ownership-id-param.ts",
    "./.oxlint-plugins/no-unjustified-double-assertion.ts",
    "./.oxlint-plugins/no-forged-plain-text.ts",
    "./.oxlint-plugins/no-raw-user-id-schema.ts",
    "./.oxlint-plugins/no-offset-pagination.ts",
    "./.oxlint-plugins/require-query-limit.ts",
    "./.oxlint-plugins/require-search-scope.ts",
    "./.oxlint-plugins/no-direct-ingestion-checkpoint-write.ts",
    "./.oxlint-plugins/document-prompt-input.ts",
    "./.oxlint-plugins/citation-evidence-text-fence.ts",
    "./.oxlint-plugins/citation-holder-read-owner.ts",
    "./.oxlint-plugins/no-source-raw-projection.ts",
    "./.oxlint-plugins/no-unguarded-case-law-replay-write.ts",
    "./.oxlint-plugins/no-api-env-in-public-reader.ts",
    "./.oxlint-plugins/public-law-document-window.ts",
    "./.oxlint-plugins/no-bare-case-law-source-ingestion-lease.ts",
    "./.oxlint-plugins/no-literal-decision-court.ts",
    "./.oxlint-plugins/no-identity-page-abort.ts",
    "./.oxlint-plugins/no-literal-derived-attribute.ts",
    "./.oxlint-plugins/no-raw-parser-html.ts",
    "./.oxlint-plugins/no-swallowed-item-error.ts",
    "./.oxlint-plugins/no-failure-as-empty.ts",
    "./.oxlint-plugins/no-raw-decision-text-fields.ts",
    "./.oxlint-plugins/no-unowned-file-version-write.ts",
    "./.oxlint-plugins/mcp-security.ts",
    "./.oxlint-plugins/auth-lifecycle.ts",
    "./.oxlint-plugins/stella-toast.ts",
    "./.oxlint-plugins/no-untranslated-jsx-literal.ts",
    "./.oxlint-plugins/narrative-prose-component.ts",
    "./.oxlint-plugins/forbid-process-env-outside-env-ts.ts",
    "./.oxlint-plugins/forbid-dev-runner-config-reads.ts",
    "./.oxlint-plugins/local-browser-no-network.ts",
    "./.oxlint-plugins/no-raw-deployment-feature-read.ts",
    "./.oxlint-plugins/require-caller-feature-access.ts",
    "./.oxlint-plugins/docs-source-policy.ts",
    "./.oxlint-plugins/third-party-notices.ts",
    "./.oxlint-plugins/confine-server-reads.ts",
    "./.oxlint-plugins/no-facade-imports.ts",
    "./.oxlint-plugins/no-strict-stored-ast.ts",
    "./.oxlint-plugins/no-secret-in-log-sink.ts",
    "./.oxlint-plugins/no-raw-api-url.ts",
    "./.oxlint-plugins/no-raw-resource-uri.ts",
    "./.oxlint-plugins/no-legacy-entity-route.ts",
    "./.oxlint-plugins/require-api-error-check.ts",
    "./.oxlint-plugins/require-function-replacer.ts",
    "./.oxlint-plugins/require-fetch-timeout.ts",
    "./.oxlint-plugins/no-fetch-response-body-replacement.ts",
    "./.oxlint-plugins/require-file-transport-disposition.ts",
    "./.oxlint-plugins/require-escape-like.ts",
    "./.oxlint-plugins/sql-perf.ts",
    "./.oxlint-plugins/no-bare-error.ts",
    "./.oxlint-plugins/no-raw-api-error-telemetry.ts",
    "./.oxlint-plugins/capability-request.ts",
    "./.oxlint-plugins/no-unsafe-controller-editor-access.ts",
    "./.oxlint-plugins/no-minted-auth-provider-id.ts",
    "./.oxlint-plugins/ai-output-strict-schema.ts",
    "./.oxlint-plugins/decision-shaped-output-schema.ts",
    "./.oxlint-plugins/require-complete-compaction-generation.ts",
    "./.oxlint-plugins/no-model-timeout-abort-signal.ts",
    "./.oxlint-plugins/no-module-url-pathname.ts",
    "./.oxlint-plugins/no-rm-retry-options.ts",
    "./.oxlint-plugins/no-source-relative-runtime-path.ts",
    "./.oxlint-plugins/no-local-word-hyphens.ts",
    "./.oxlint-plugins/require-audit-on-mutation.ts",
    "./.oxlint-plugins/require-library-last-editor.ts",
    "./.oxlint-plugins/require-running-entry-guard.ts",
    "./.oxlint-plugins/require-worker-database-login-posture.ts",
    "./.oxlint-plugins/require-billing-cap-crossings.ts",
    "./.oxlint-plugins/require-locked-rows-write.ts",
    "./.oxlint-plugins/require-transaction-abort.ts",
    "./.oxlint-plugins/no-direct-audit-log-insert.ts",
    "./.oxlint-plugins/no-direct-clause-variant-insert.ts",
    "./.oxlint-plugins/no-ad-hoc-chat-request.ts",
    "./.oxlint-plugins/scanned-file-boundary.ts",
    "./.oxlint-plugins/no-document-xml-element-regex.ts",
    "./.oxlint-plugins/no-direct-property-table-write.ts",
    "./.oxlint-plugins/no-direct-field-write.ts",
    "./.oxlint-plugins/no-chat-table-write.ts",
    "./.oxlint-plugins/fill-diagnostics.ts",
    "./.oxlint-plugins/no-independent-fallback-state.ts",
    "./.oxlint-plugins/no-direct-ai-config-write.ts",
    "./.oxlint-plugins/no-direct-folio-snapshot-retirement.ts",
    "./.oxlint-plugins/no-direct-legislation-revision-write.ts",
    "./.oxlint-plugins/no-direct-decision-identifier-column-write.ts",
    "./.oxlint-plugins/case-law-graph-write-owner.ts",
    "./.oxlint-plugins/no-unvalidated-clause-write.ts",
    "./.oxlint-plugins/no-direct-template-version-write.ts",
    "./.oxlint-plugins/no-raw-matter-visibility.ts",
    "./.oxlint-plugins/no-direct-entity-insert.ts",
    "./.oxlint-plugins/no-direct-pdf-save.ts",
    "./.oxlint-plugins/no-condition-combinator-outside-conditions.ts",
    "./.oxlint-plugins/no-direct-buffer-cleanup-intent-delete.ts",
    "./.oxlint-plugins/require-buffer-cleanup-intent-status.ts",
    "./.oxlint-plugins/no-unvalidated-json-domain-cast.ts",
    "./.oxlint-plugins/no-raw-public-law-seo.ts",
    "./.oxlint-plugins/public-case-law-db-boundary.ts",
    "./.oxlint-plugins/public-law-read-boundary.ts",
    "./.oxlint-plugins/require-contained-handler.ts",
    "./.oxlint-plugins/suppression-hygiene.ts",
    "./.oxlint-plugins/no-domain-enum.ts",
    "./.oxlint-plugins/tagged-error-requires-message.ts",
    "./.oxlint-plugins/provider-call-error-message.ts",
    "./.oxlint-plugins/require-custom-jsonb-column.ts",
    "./.oxlint-plugins/no-bare-jsonb-cast.ts",
    "./.oxlint-plugins/no-hand-rolled-role-set.ts",
    "./.oxlint-plugins/no-hand-rolled-sql-case.ts",
    "./.oxlint-plugins/no-hand-rolled-execute-rows.ts",
    "./.oxlint-plugins/no-nullable-join-nested-selection.ts",
    "./.oxlint-plugins/require-derived-check-enum.ts",
    "./.oxlint-plugins/require-timestamptz-column.ts",
    "./.oxlint-plugins/no-naive-timestamp-cast.ts",
    "./.oxlint-plugins/no-inline-timestamp-cursor-sql.ts",
    "./.oxlint-plugins/no-variable-arity-values.ts",
    "./.oxlint-plugins/legislation-window.ts",
    "./.oxlint-plugins/require-timestamp-id-cursor-codec.ts",
    "./.oxlint-plugins/require-tenant-page-limit.ts",
    "./.oxlint-plugins/require-pagination-cursor-schema.ts",
    "./.oxlint-plugins/require-bounded-request-schema.ts",
    "./.oxlint-plugins/no-unbounded-response-body.ts",
    "./.oxlint-plugins/no-computed-key-record-assignment.ts",
    "./.oxlint-plugins/exhaustive-union-map.ts",
    "./.oxlint-plugins/no-suspended-shared-write.ts",
    "./.oxlint-plugins/require-finally-flag-reset.ts",
    "./.oxlint-plugins/no-identity-wrapper.ts",
    "./.oxlint-plugins/require-readonly-exported-collection.ts",
    "./.oxlint-plugins/no-dynamic-key-in-operator.ts",
    "./.oxlint-plugins/no-truncated-timestamp-comparison.ts",
    "./.oxlint-plugins/no-chat-turn-time-order.ts",
    "./.oxlint-plugins/no-chat-turn-ordinal-write.ts",
    "./.oxlint-plugins/no-spread-input-in-query-key.ts",
    "./.oxlint-plugins/require-query-key-factory.ts",
    "./.oxlint-plugins/require-query-options-key.ts",
    "./.oxlint-plugins/no-unsafe-inner-html.ts",
    "./.oxlint-plugins/no-vacuous-throw-assertion.ts",
    "./.oxlint-plugins/no-source-text-assertion.ts",
    "./.oxlint-plugins/no-asserted-transaction.ts",
    "./.oxlint-plugins/parser-fixture-reader-guard.ts",
    "./.oxlint-plugins/no-serial-lint-case.ts",
    "./.oxlint-plugins/no-direct-dom-unregister.ts",
    "./.oxlint-plugins/no-dropped-fake-timers.ts",
    "./.oxlint-plugins/no-internal-module-mock.ts",
    "./.oxlint-plugins/no-direct-test-state.ts",
    "./.oxlint-plugins/no-unmigrated-test-grant.ts",
    "./.oxlint-plugins/no-ambient-time-in-tests.ts",
    "./.oxlint-plugins/no-real-timers-in-tests.ts",
    "./.oxlint-plugins/no-wallclock-assertions-in-tests.ts",
    "./.oxlint-plugins/no-global-fetch-replacement.ts",
    "./.oxlint-plugins/no-shared-checkout-mutation.ts",
    "./.oxlint-plugins/no-centered-scroll-column.ts",
    "./.oxlint-plugins/touch-target-owner.ts",
    "./.oxlint-plugins/responsive-grid-base-columns.ts",
    "./.oxlint-plugins/heading-owner.ts",
    "./.oxlint-plugins/no-css-capitals.ts",
    "./.oxlint-plugins/dotted-detail-owner.ts",
    "./.oxlint-plugins/inspector-header-title.ts",
    "./.oxlint-plugins/no-raw-overflow-scroll.ts",
    "./.oxlint-plugins/no-control-beside-textbox.ts",
    "./.oxlint-plugins/composer-attachments-in-frame.ts",
    "./.oxlint-plugins/no-adhoc-textbox-growth.ts",
    "./.oxlint-plugins/radius-scale.ts",
    "./.oxlint-plugins/no-raw-context-menu.ts",
    "./.oxlint-plugins/public-site-links.ts",
    "./.oxlint-plugins/no-hover-only-reveal.ts",
    "./.oxlint-plugins/no-imported-class-constant.ts",
    "./.oxlint-plugins/no-static-catalogue-route-import.ts",
    "./.oxlint-plugins/require-json-import-attribute.ts",
    "./.oxlint-plugins/require-stable-geometry.ts",
    "./.oxlint-plugins/no-raw-e2e-router-push.ts",
    "./.oxlint-plugins/no-raw-e2e-route-fulfill.ts",
    "./.oxlint-plugins/e2e-proven-presence.ts",
    "./.oxlint-plugins/no-raw-e2e-mcp-call.ts",
    "./.oxlint-plugins/no-direct-cli-transport.ts",
    "./.oxlint-plugins/no-workspace-field-value-drift.ts",
    "./.oxlint-plugins/icon-button-requires-tooltip.ts",
    "./.oxlint-plugins/semantic-controls.ts",
    "./.oxlint-plugins/no-disabled-tooltip-trigger.ts",
    "./.oxlint-plugins/disabled-control-needs-reason.ts",
    "./.oxlint-plugins/no-button-whitespace-normal.ts",
    "./.oxlint-plugins/no-stretched-button.ts",
    "./.oxlint-plugins/primitive-size-needs-leading.ts",
    "./.oxlint-plugins/no-dialog-trigger-menu-item.ts",
    "./.oxlint-plugins/no-decorated-search-input.ts",
    "./.oxlint-plugins/ui-accessibility.ts",
    "./.oxlint-plugins/no-decorative-heading-accent.ts",
    "./.oxlint-plugins/no-literal-aria-label.ts",
    "./.oxlint-plugins/no-ad-hoc-chat-link.ts",
    "./.oxlint-plugins/no-font-utility-in-reader.ts",
    "./.oxlint-plugins/no-auto-hyphenation-in-reader.ts",
    "./.oxlint-plugins/no-justified-reader-text.ts",
    "./.oxlint-plugins/no-raw-reader-scroll.ts",
    "./.oxlint-plugins/no-sm-breakpoint-in-desktop.ts",
    "./.oxlint-plugins/no-hand-rolled-setup-choice.ts",
    "./.oxlint-plugins/detached-work-durable-source.ts",
    "./.oxlint-plugins/no-hand-drawn-voice.ts",
    "./.oxlint-plugins/form-control-name.ts",
    "./.oxlint-plugins/no-coloured-gradient.ts",
    "./.oxlint-plugins/dialog-footer-owns-actions.ts",
    "./.oxlint-plugins/field-parts-inside-field.ts",
    "./.oxlint-plugins/no-dom-node-poll-assertion.ts",
    "./.oxlint-plugins/no-early-effect-read.ts",
    "./.oxlint-plugins/control-state-owner.ts",
    "./.oxlint-plugins/review-decision-map-owner.ts",
    "./.oxlint-plugins/due-rows-in-laps.ts",
    "./.oxlint-plugins/stored-cursor-owner.ts",
    "./.oxlint-plugins/text-mark-not-in-button.ts",
    "./.oxlint-plugins/require-safe-window-open.ts",
    "./.oxlint-plugins/require-safe-outbound-target.ts",
    "./.oxlint-plugins/require-polite-publisher-fetch.ts",
    "./.oxlint-plugins/no-object-url-leak.ts",
    "./.oxlint-plugins/require-frame-loop-cleanup.ts",
    "./.oxlint-plugins/require-stream-reader-disposal.ts",
    "./.oxlint-plugins/no-auth-token-in-web-storage.ts",
    "./.oxlint-plugins/no-path-prefix-containment.ts",
    "./.oxlint-plugins/no-raw-path-relative.ts",
    "./.oxlint-plugins/no-direct-unicode-normalize.ts",
    "./.oxlint-plugins/no-adhoc-email-fold.ts",
    "./.oxlint-plugins/no-raw-case-number-key-equality.ts",
    "./.oxlint-plugins/no-local-letter-spacing.ts",
    "./.oxlint-plugins/no-local-paragraph-label.ts",
    "./.oxlint-plugins/no-ambient-dev-docker.ts",
    "./.oxlint-plugins/no-eager-singleton.ts",
    "./.oxlint-plugins/no-network-await-in-loop.ts",
    "./.oxlint-plugins/no-network-in-transaction.ts",
    "./.oxlint-plugins/require-cached-collator.ts",
    "./.oxlint-plugins/no-case-folded-search-match.ts",
    "./.oxlint-plugins/require-query-signal.ts",
    "./.oxlint-plugins/require-stable-snapshot.ts",
    "./.oxlint-plugins/require-stable-editor-options.ts",
    "./.oxlint-plugins/no-component-as-column-part.ts",
    "./.oxlint-plugins/require-use-shallow.ts",
    "./.oxlint-plugins/no-raw-stored-json.ts",
    "./.oxlint-plugins/no-raw-browser-storage.ts",
    "./.oxlint-plugins/no-raw-history-state.ts",
    "./.oxlint-plugins/no-literal-view-id.ts",
    "./.oxlint-plugins/partial-index-literal.ts",
    "./.oxlint-plugins/no-route-identity-from-path.ts",
    "./.oxlint-plugins/no-detached-void.ts",
    "./.oxlint-plugins/no-broad-translation-callable.ts",
    "./.oxlint-plugins/no-partial-record-satisfies.ts",
    "./.oxlint-plugins/require-toast-error-capture.ts",
    "./.oxlint-plugins/no-swallowed-rejection.ts",
    "./.oxlint-plugins/no-known-value-widening.ts",
    "./.oxlint-plugins/require-detached-label-shape.ts",
    "./.oxlint-plugins/no-floating-promise-chain.ts",
    "./.oxlint-plugins/no-awaited-builder-union.ts",
    "./.oxlint-plugins/confine-owner.ts",
    "./.oxlint-plugins/mcp-authorized-context-owner.ts",
    "./.oxlint-plugins/no-unanchored-footnotes.ts",
    "./.oxlint-plugins/no-template-block-anchor.ts",
    "./.oxlint-plugins/no-spread-into-call.ts",
    "./.oxlint-plugins/no-parser-inline-flatten.ts",
    "./.oxlint-plugins/confine-aggregate-lock.ts",
    "./.oxlint-plugins/count-gated-completion.ts",
    "./.oxlint-plugins/no-object-shape-mutation.ts",
    "./.oxlint-plugins/no-direct-status-set.ts",
    "./.oxlint-plugins/no-discarded-transition-result.ts",
    "./.oxlint-plugins/queue-worker-error-sink.ts",
    "./.oxlint-plugins/require-coordination-key.ts",
    "./.oxlint-plugins/no-async-context-enter-with.ts",
    "./.oxlint-plugins/no-enqueue-from-event-listener.ts",
    "./.oxlint-plugins/no-redundant-base64-copy.ts",
    "./.oxlint-plugins/no-repeated-glob-construction.ts",
    "./.oxlint-plugins/no-text-encoder-byte-length.ts",
    "./.oxlint-plugins/no-unfiltered-query-cache-store.ts",
    "./.oxlint-plugins/prefer-bun-native.ts",
    "./.oxlint-plugins/request-lifetime.ts",
    "./.oxlint-plugins/no-omitted-prop-respread.ts",
    "./.oxlint-plugins/no-duplicate-jsx-sibling-key.ts",
    "./.oxlint-plugins/no-lazy-wrapped-content.ts",
    "./.oxlint-plugins/require-lazy-part.ts",
    "./.oxlint-plugins/bun-test-hygiene.ts",
    "./.oxlint-plugins/test-timing.ts",
    "./.oxlint-plugins/no-same-fixture-member-oracle.ts",
    "./.oxlint-plugins/result-boundary.ts",
    "./.oxlint-plugins/require-exhaustive-panic.ts",
  ],

  overrides: [
    {
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/require-oauth-grant-admission.fixture.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "require-oauth-grant-admission/require-oauth-grant-admission": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-render-phase-update.fixture.tsx",
        ...NO_RENDER_PHASE_UPDATE_GOVERNED_PATHS.map(
          (directory) => `${directory}/**/*.{ts,tsx}`,
        ),
      ],
      rules: {
        "no-render-phase-update/no-render-phase-update": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-effect-state-write.fixture.tsx",
        ...NO_RENDER_PHASE_UPDATE_GOVERNED_PATHS.map(
          (directory) => `${directory}/**/*.{ts,tsx}`,
        ),
      ],
      // Tests drive React on purpose, including the nested update a test of
      // the render-storm canary must cause; the DOM-test storm check holds
      // them instead.
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "no-effect-state-write/no-effect-state-write": "error",
      },
    },
    {
      // A ref callback created during render re-attaches whenever its
      // identity changes; one that writes state re-renders into a new
      // identity. Every React surface; tests render once and are out of scope.
      files: [
        ".oxlint-plugins/__fixtures__/no-ref-callback-state-write.fixture.tsx",
        ...PRODUCT_FRONTEND_FILES,
        ...REACT_SURFACE_FILES_BEYOND_PRODUCT,
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "no-ref-callback-state-write/no-ref-callback-state-write": "error",
      },
    },
    {
      // A redirect stays in the document; `openDocument` starts the next one.
      files: [
        ".oxlint-plugins/__fixtures__/no-document-redirect.fixture.ts",
        "apps/web/src/**/*.{ts,tsx}",
      ],
      rules: {
        "no-document-redirect/no-document-redirect": "error",
      },
    },
    {
      // `currentTarget` is cleared before a queued state updater runs. Every
      // React surface.
      files: [
        ".oxlint-plugins/__fixtures__/no-current-target-in-updater.fixture.tsx",
        ...PRODUCT_FRONTEND_FILES,
        ...REACT_SURFACE_FILES_BEYOND_PRODUCT,
      ],
      rules: {
        "no-current-target-in-updater/no-current-target-in-updater": "error",
      },
    },
    {
      // Page-level narrative copy owns a readable measure. Reusable component
      // internals and task-shaped surfaces are outside this narrow enrolment.
      files: [
        "apps/landing/src/components/ProductPage.astro",
        "apps/landing/src/pages/security.astro",
        "apps/landing/src/pages/support.astro",
        ".oxlint-plugins/__fixtures__/narrative-prose-component.fixture.tsx",
      ],
      rules: {
        "narrative-prose-component/require-prose": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-raw-query-error-capture.fixture.ts",
      ],
      rules: {
        "no-raw-query-error-capture/no-raw-query-error-capture": "error",
      },
    },
    {
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/mcp-authorized-context-owner.fixture.ts",
      ],
      rules: {
        "mcp-authorized-context-owner/mcp-authorized-context-owner": "error",
      },
    },
    {
      files: [
        "apps/api/**/*.{ts,tsx,js,mjs}",
        "packages/**/*.{ts,tsx,js,mjs}",
        ".oxlint-plugins/__fixtures__/confine-sql-close.fixture.ts",
      ],
      rules: {
        "confine-sql-close/confine-sql-close": "error",
      },
    },
    {
      // Tests, fixtures and the owner are skipped inside the rule; SQL
      // migration files are not JavaScript, so oxlint never reads them.
      files: [
        "apps/api/src/**/*.{ts,tsx,js,mjs}",
        ".oxlint-plugins/__fixtures__/confine-online-ddl.fixture.ts",
      ],
      rules: {
        "confine-online-ddl/confine-online-ddl": "error",
      },
    },
    {
      files: [
        "apps/api/src/handlers/ai-autocomplete/stream.ts",
        "apps/api/src/handlers/clauses/rewrite.ts",
        "apps/api/src/handlers/contacts/extract-procuracao.ts",
        "apps/api/src/handlers/entities/placements/suggest.ts",
        "apps/api/src/handlers/legal-reader/answers/stream.ts",
        "apps/api/src/handlers/templates/prefill.ts",
        "apps/api/src/lib/ai-change-summary.ts",
        "apps/api/src/lib/bbox/ai-generate-b-boxes.ts",
        "apps/api/src/lib/bilingual/ai.ts",
        "apps/api/src/lib/document-translation/ai.ts",
        "apps/api/src/lib/scouts/document-deadlines.ts",
        "apps/api/src/lib/skill-blind-tests/model.ts",
        "apps/api/src/lib/templates/suggest-template-fields.ts",
        "apps/api/src/lib/uploads/document-naming/document-naming.ts",
        ".oxlint-plugins/__fixtures__/document-prompt-input.fixture.ts",
      ],
      rules: { "document-prompt-input/document-prompt-input": "error" },
    },
    {
      files: [
        "apps/api/**/*.ts",
        ".oxlint-plugins/__fixtures__/citation-evidence-text-fence.fixture.ts",
      ],
      rules: {
        "citation-evidence-text-fence/citation-evidence-text-fence": "error",
      },
    },
    {
      // The citation library modules, where a decision is read as a
      // candidate holder; tests are skipped inside the rule. The authority
      // ranking reads every decision to rank its incoming edges and picks no
      // holder.
      files: [
        "apps/api/src/lib/case-law/citation-*.ts",
        ".oxlint-plugins/__fixtures__/citation-holder-read-owner.fixture.ts",
      ],
      excludeFiles: ["apps/api/src/lib/case-law/citation-authority.ts"],
      rules: {
        "citation-holder-read-owner/citation-holder-read-owner": "error",
      },
    },
    {
      files: [
        "packages/scripts/src/dev-*.ts",
        "packages/scripts/src/agent-session.ts",
        ".oxlint-plugins/__fixtures__/no-ambient-dev-docker.fixture.ts",
      ],
      excludeFiles: [
        "packages/scripts/src/*.test.ts",
        "packages/scripts/src/dev-docker.ts",
      ],
      rules: { "no-ambient-dev-docker/no-ambient-dev-docker": "error" },
    },
    {
      files: [
        "apps/**/*.{ts,tsx,js,mjs}",
        "packages/**/*.{ts,tsx,js,mjs}",
        "scripts/**/*.{ts,tsx,js,mjs}",
        ".oxlint-plugins/__fixtures__/no-hand-rolled-concurrency.fixture.ts",
      ],
      rules: {
        "no-hand-rolled-concurrency/no-hand-rolled-concurrency": [
          "error",
          { exceptions: concurrencyExceptions },
        ],
      },
    },
    {
      files: ["apps/api/src/**/*.ts"],
      rules: {
        "no-raw-matter-visibility/no-raw-matter-visibility": "error",
        "gdp-ts/no-define-proof": "error",
        "gdp-ts/no-proof-assertion": [
          "error",
          {
            proofImports: [
              "(^|/)proofs(/|$)",
              "(^|/)workspaces/matter-access-proof(?:\\.ts)?$",
            ],
          },
        ],
        "gdp-ts/no-matter-proof-forgery": "error",
        "gdp-ts/no-matter-proof-kind-outside-owner": "error",
        "gdp-ts/no-matter-access-context-escape": "error",
      },
    },
    {
      // Downloads go out through the shared FileDelivery owner, which keeps
      // file identity, expiry and text paging the same on every surface.
      files: ["apps/api/src/mcp/**/*.ts", "apps/api/src/handlers/**/*.ts"],
      rules: {
        "no-ad-hoc-file-delivery/no-ad-hoc-file-delivery": "error",
      },
    },
    {
      files: [
        "apps/api/src/handlers/signals/**/*.ts",
        "apps/api/src/lib/signals/**/*.ts",
        "apps/api/src/lib/proofs/**/*.ts",
      ],
      rules: {
        "gdp-ts/no-type-assertion": "error",
        "gdp-ts/no-any": "error",
      },
    },
    {
      // The API, the web, phone and desktop apps, and the packages; test
      // sources as `isTestFile` names them are out of scope.
      files: [
        "apps/{api,desktop,mobile,web}/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/*.type-test.ts",
        "**/__fixtures__/**",
        "**/__tests__/**",
        "**/tests/**",
      ],
      rules: { "no-test-support-import/no-test-support-import": "error" },
    },
    // A promise kept beyond one call; see the rule's row in
    // .oxlint-plugins/README.md. It runs where no-test-support-import does
    // (Tear model tests, `*.tear.ts`, are tests too) and fails only in the
    // public read path modules it names itself.
    {
      files: ["apps/api/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/*.type-test.ts",
        "**/*.tear.ts",
        "**/__fixtures__/**",
        "**/__tests__/**",
        "**/tests/**",
      ],
      rules: { "no-retained-promise/no-retained-promise": "error" },
    },
    // Web message catalogs load by domain; see the rule's row in
    // .oxlint-plugins/restricted-import.ts. Tests and their support modules
    // may read any catalog directly.
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.test.{ts,tsx}",
        "**/*-dom-page.tsx",
        "apps/web/src/test-setup.ts",
        "apps/web/src/testing/**",
      ],
      rules: {
        "no-eager-message-catalog/no-eager-message-catalog": "error",
        // The routes each resource mutation writes stay out of the startup
        // bundle; see the rule's row in .oxlint-plugins/restricted-import.ts.
        "mutation-writes-type-only/mutation-writes-type-only": "error",
      },
    },
    // Settings and admin pages compose from @stll/ui/settings; see the rule's
    // row in .oxlint-plugins/restricted-import.ts.
    {
      files: [
        "apps/web/src/routes/_protected.settings/**/*.{ts,tsx}",
        "apps/web/src/routes/_protected.admin/**/*.{ts,tsx}",
      ],
      excludeFiles: ["**/*.test.{ts,tsx}"],
      rules: {
        "settings-layout-primitives/settings-layout-primitives": "error",
      },
    },
    fixtureRuleOverride("require-static-timeout-label.fixture.ts", [
      "require-static-timeout-label/require-static-timeout-label",
    ]),
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/retention/sources/**/*.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "retention-source-independence/retention-source-independence": "error",
      },
    },
    {
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["**/*.test.ts", "apps/api/src/tests/**"],
      rules: { "retention-oracle-owner/retention-oracle-owner": "error" },
    },
    {
      files: ["apps/api/src/lib/proofs/checked-transaction.ts"],
      rules: {
        "gdp-ts/no-define-proof": "off",
        "gdp-ts/no-exported-prover": "error",
      },
    },
    {
      files: ["apps/web/e2e/**", "scripts/**"],
      rules: {
        "require-json-import-attribute/require-json-import-attribute": "error",
      },
    },
    {
      files: [
        "apps/web/e2e/**/*.geometry.spec.ts",
        "apps/web/e2e/**/*-geometry.spec.ts",
      ],
      rules: {
        "require-stable-geometry/require-stable-geometry": "error",
      },
    },
    {
      // A member's decision page swaps its gated fallback reader for the
      // authenticated one; the navigation owner waits for the one that stays.
      files: ["apps/web/e2e/**/*.ts"],
      excludeFiles: ["apps/web/e2e/helpers/decision-reader.ts"],
      rules: {
        "no-raw-e2e-router-push/no-raw-e2e-router-push": "error",
      },
    },
    {
      // A raw fulfill takes any JSON, so a mocked body drifts from the API
      // contract unnoticed; the owner types every body by its route.
      files: ["apps/web/e2e/**/*.ts"],
      excludeFiles: ["apps/web/e2e/helpers/route-mock.ts"],
      rules: {
        "no-raw-e2e-route-fulfill/no-raw-e2e-route-fulfill": "error",
      },
    },
    {
      // A failed tool answers with HTTP 200; the owner reads the body.
      files: ["apps/web/e2e/**/*.ts"],
      excludeFiles: ["apps/web/e2e/helpers/mcp.ts"],
      rules: {
        "no-raw-e2e-mcp-call/no-raw-e2e-mcp-call": "error",
      },
    },
    {
      // A check that passes on an empty page, or that a late element skips,
      // reads as proof and is none.
      files: ["apps/web/e2e/**/*.ts"],
      rules: {
        "e2e-proven-presence/no-absence-before-render": "error",
        "e2e-proven-presence/no-assertion-behind-visibility": "error",
        "e2e-proven-presence/no-one-shot-read": "error",
      },
    },
    {
      // Any failed answer passes `ok()` false or a status of at least 400, a
      // broken server's too; journeys name the refusal they expect.
      files: ["apps/web/e2e/core/**/*.ts"],
      rules: {
        "e2e-proven-presence/no-unnamed-refusal": "error",
        "e2e-proven-presence/no-empty-list-pass": "error",
      },
    },
    {
      // CLI OAuth tokens carry the MCP audience and are rejected by REST /v1/*
      // routes; commands must route through MCP capabilities or the sanctioned
      // CLI transport owners rather than calling fetch or apiFetch directly.
      files: ["packages/cli/src/**/*.ts"],
      excludeFiles: ["**/*.{test,spec}.ts", "**/__tests__/**"],
      rules: {
        "no-direct-cli-transport/no-direct-cli-transport": "error",
      },
    },
    {
      // Plugin fixtures include intentional lexical reads and class references
      // before declaration to exercise rule diagnostics, and discard bare
      // expressions and references with `void` so each rule sees them.
      files: [".oxlint-plugins/__fixtures__/**"],
      rules: {
        "no-raw-sha256/no-raw-sha256": "off",
        "eslint/no-use-before-define": "off",
        "typescript/no-meaningless-void-operator": "off",
        // The base bans plus every retired-framework subpath, so a fixture
        // cannot keep testing a rule against TypeBox or Elysia shapes.
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
            ],
            patterns: noRetiredHttpFrameworkImportPatterns,
          },
        ],
      },
    },
    {
      files: ["apps/api/src/**/*.ts", "apps/api/scripts/**/*.ts"],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/scripts/**/*.test.ts",
      ],
      rules: {
        "no-direct-status-set/no-direct-status-set": [
          "error",
          {
            owners: STATUS_TRANSITION_OWNERSHIP.owner,
            columns: STATUS_TRANSITION_OWNERSHIP.enforcement.columns,
          },
        ],
      },
    },
    {
      files: ["apps/api/src/**/*.ts", "apps/api/scripts/**/*.ts"],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/scripts/**/*.test.ts",
      ],
      rules: {
        "no-discarded-transition-result/no-discarded-transition-result":
          "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/no-direct-status-set.fixture.ts"],
      rules: {
        "no-direct-status-set/no-direct-status-set": [
          "error",
          {
            owners: STATUS_TRANSITION_OWNERSHIP.owner,
            columns: STATUS_TRANSITION_OWNERSHIP.enforcement.columns,
          },
        ],
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-discarded-transition-result.fixture.ts",
      ],
      rules: {
        "no-discarded-transition-result/no-discarded-transition-result":
          "error",
      },
    },
    {
      files: ["**/*.{ts,tsx,mts,cts,js,mjs}"],
      rules: { "s3-object-boundary/no-etag-content-identity": "error" },
    },
    {
      files: ["**/*.{ts,tsx,mts,cts,js,mjs,cjs,astro}"],
      excludeFiles: BUN_TEST_FILES,
      rules: { "no-spread-into-call/no-spread-into-call": "error" },
    },
    ...SHADCN_LINT_POLICY_OVERRIDES,
    ...SIZE_LINT_POLICY_OVERRIDES,
    ...(core.overrides ?? []),
    ...libraryOverrides,
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["apps/web/src/lib/platform/schedule-idle.ts"],
      rules: {
        "no-restricted-globals": [
          "error",
          { globals: idleCallbackGlobals, checkGlobalObject: true },
        ],
        "no-restricted-properties": [
          "error",
          ...idleCallbackProperties,
          regExpEscapeRestriction,
        ],
      },
    },
    {
      // `apps/web` runs each DOM test file in its own process; the packages
      // run them together, where `screen` reads another file's document.
      files: ["packages/**/*.dom.test.{ts,tsx}"],
      rules: { "bun-test-hygiene/no-global-testing-library-screen": "error" },
    },
    {
      // The built-in jest/vitest rules do not recognise `bun:test`; these
      // resolve test functions through their `bun:test` import.
      files: BUN_TEST_FILES,
      rules: {
        "bun-test-hygiene/no-focused-tests": "error",
        "bun-test-hygiene/no-disabled-tests": "error",
        "bun-test-hygiene/no-identical-title": "error",
        "bun-test-hygiene/no-promise-matchers": "error",
        "bun-test-hygiene/no-forced-database-drop": "error",
        "bun-test-hygiene/require-fetch-after-all": "error",
        "bun-test-hygiene/no-wait-for-under-fake-timers": "error",
        "bun-test-hygiene/require-module-mock-reset": "error",
        "no-same-fixture-member-oracle/no-same-fixture-member-oracle": "error",
      },
    },
    {
      // Security test suites must never silently skip, stub, or conditionally
      // bypass assertions. Only the five reviewed live-Postgres suites may
      // gate `describe.skip` / `describe.skipIf` on `STELLA_RUN_POSTGRES_TESTS`.
      files: ["apps/api/src/tests/security/**/*.test.ts"],
      excludeFiles: [
        "apps/api/src/tests/security/billing-arrangements.postgres.test.ts",
        "apps/api/src/tests/security/billing-visibility.postgres.test.ts",
        "apps/api/src/tests/security/case-law-decision-base-table-contract.postgres.test.ts",
        "apps/api/src/tests/security/public-law-reader-role.postgres.test.ts",
        "apps/api/src/tests/security/table-policy-settings.test.ts",
      ],
      rules: {
        "bun-test-hygiene/no-disabled-tests": ["error", { strict: true }],
      },
    },
    {
      // Reviewed live-Postgres security suites may gate top-level `describe`
      // blocks on `STELLA_RUN_POSTGRES_TESTS`, while all other skips/todos
      // stay banned.
      files: [
        "apps/api/src/tests/security/billing-arrangements.postgres.test.ts",
        "apps/api/src/tests/security/billing-visibility.postgres.test.ts",
        "apps/api/src/tests/security/case-law-decision-base-table-contract.postgres.test.ts",
        "apps/api/src/tests/security/public-law-reader-role.postgres.test.ts",
        "apps/api/src/tests/security/table-policy-settings.test.ts",
      ],
      rules: {
        "bun-test-hygiene/no-disabled-tests": [
          "error",
          { strict: true, allowDescribeEnvGate: "STELLA_RUN_POSTGRES_TESTS" },
        ],
      },
    },
    {
      // Tests wait on the work's own completion signal, not on the clock.
      // Existing sites are budgeted in scripts/test-timing-ledger.json,
      // which only shrinks.
      files: ["**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}"],
      rules: {
        "test-timing/no-literal-wait-timeout": "error",
        "test-timing/no-real-time-wait": "error",
        "test-timing/no-polling-loop": "error",
        "test-timing/no-file-existence-wait": "error",
      },
    },
    {
      // A lock wait a test observes names its session: the Postgres suites
      // share one server, and `pg_locks` lists every session on it.
      files: [
        "**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}",
        "apps/api/src/tests/**/*.ts",
      ],
      // The rule's own tests hold the rejected SQL as input text.
      excludeFiles: [".oxlint-plugins/__tests__/**"],
      rules: {
        "test-timing/no-unpinned-lock-wait": "error",
      },
    },
    {
      files: ["scripts/ci-*.test.ts"],
      rules: {
        "test-timing/no-ci-fixture-delay": "error",
      },
    },
    {
      // A raised timeout or retry needs its reason. The custom lint rule
      // tests take theirs from scripts/check-oxlint-test-timeouts.ts.
      files: ["**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}"],
      excludeFiles: [".oxlint-plugins/__tests__/**"],
      rules: {
        "test-timing/no-unreasoned-timeout": "error",
      },
    },
    {
      // The Postgres-gated suites run in one process, so a client a test
      // leaves open holds its connections until the run ends. Tests open them
      // through the one module that closes every client it opens.
      files: BUN_TEST_FILES,
      excludeFiles: ["apps/api/src/tests/gated-test-database.ts"],
      rules: {
        "bun-test-hygiene/no-unmanaged-database-client": "error",
      },
    },
    {
      files: [
        "apps/web/**/*.{js,jsx,ts,tsx}",
        "apps/desktop/src/**/*.{js,jsx,ts,tsx}",
        "apps/playground/src/**/*.{js,jsx,ts,tsx}",
        "apps/landing/src/**/*.{js,jsx,ts,tsx}",
        "packages/ui/src/**/*.{js,jsx,ts,tsx}",
        "packages/chat/src/**/*.{js,jsx,ts,tsx}",
        "packages/workspace-ui/src/**/*.{js,jsx,ts,tsx}",
      ],
      rules: {
        "tailwindcss/no-conflicting-classes": [
          "error",
          {
            // Revealing an sr-only control resets it to static positioning;
            // these keyboard-focus variants deliberately reposition it.
            allow: [
              [
                "^(?:focus|focus-visible):not-sr-only$",
                "^(?:focus|focus-visible):(absolute|w-max|border)$",
              ],
            ],
          },
        ],
        "tailwindcss/no-deprecated-classes": "error",
        "tailwindcss/no-duplicate-classes": "error",
        "tailwindcss/no-unknown-classes": [
          "error",
          { allowlist: customCssClassNames },
        ],
      },
    },
    {
      // Text is cut short only through `<TruncatedText>` (or another owner the
      // rule lists), which caps it at its container and shows what was cut.
      // Tests assert on rendered class names, so they stay out of scope.
      files: [
        "apps/web/**/*.{js,jsx,ts,tsx}",
        "apps/desktop/src/**/*.{js,jsx,ts,tsx}",
        "apps/playground/src/**/*.{js,jsx,ts,tsx}",
        "apps/landing/src/**/*.{js,jsx,ts,tsx}",
        "packages/ui/src/**/*.{js,jsx,ts,tsx}",
        "packages/chat/src/**/*.{js,jsx,ts,tsx}",
        "packages/workspace-ui/src/**/*.{js,jsx,ts,tsx}",
        "packages/decision-reader/src/**/*.{js,jsx,ts,tsx}",
        "packages/mcp-apps/src/**/*.{js,jsx,ts,tsx}",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}"],
      rules: {
        "require-truncated-text/require-truncated-text": [
          "error",
          {
            // Primitives that style text their callers render. Each entry
            // names the exact token, so another truncation in the same file
            // still fails.
            allowedFiles: [
              {
                path: "packages/ui/src/components/select.tsx",
                reason:
                  "Base UI's Select.Value renders the chosen label itself; the open list shows it in full.",
                utilities: ["truncate"],
              },
              {
                path: "packages/ui/src/components/select-classes.ts",
                reason:
                  "Base UI's Select.Value renders the chosen label itself; the open list shows it in full.",
                utilities: ["truncate"],
              },
              {
                path: "packages/ui/src/components/sidebar.tsx",
                reason:
                  "Menu buttons style the label span their callers render as children.",
                utilities: ["[&>span:last-child]:truncate"],
              },
              {
                path: "packages/ui/src/components/textarea.tsx",
                reason:
                  "The browser draws a field's prompt; an empty composer keeps it on one line.",
                utilities: [
                  "placeholder-shown:truncate",
                  "placeholder:truncate",
                ],
              },
              {
                path: "packages/ui/src/components/tooltip.tsx",
                reason:
                  "The viewport cuts the outgoing content to one line while the popup morphs to the incoming content's size.",
                utilities: ["**:data-previous:truncate"],
              },
            ],
          },
        ],
      },
    },
    {
      // Oxlint 1.80 split React Compiler diagnostics into independently
      // configurable categories. These files are the dependency-analysis
      // backlog first exposed by that split; exact paths keep new code and
      // new files checked while the legacy cases are repaired individually.
      files: [
        "apps/desktop/src/clipboard/ClipboardApp.tsx",
        "apps/landing/src/components/react/AnonymizeLiveDemo.tsx",
        "apps/landing/src/components/react/EditorLiveDemo.tsx",
        "apps/landing/src/components/react/previews/CliMcpPreview.tsx",
        "apps/web/src/components/ai-suggestions/file-chat-overlay.tsx",
        "apps/web/src/components/chat/chat-thread-messages.tsx",
        "apps/web/src/components/chat-editor-provider.tsx",
        "apps/web/src/components/inspector/anonymization-facet.tsx",
        "apps/web/src/components/inspector/inspector-panel.tsx",
        "apps/web/src/routes/knowledge/-components/template-studio-chat.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/calendar/calendar-view.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/cell-metadata-flags.tsx",
      ],
      rules: {
        "react/exhaustive-effect-dependencies": "off",
      },
    },
    {
      // These APIs intentionally return unstable functions. Preserve the
      // compiler's existing bailout for the current call sites, but keep the
      // category enabled everywhere else so the list can only shrink.
      files: [
        "apps/web/src/components/search-dialog.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column.tsx",
        "apps/web/src/components/workspaces/table/workspace-table/workspace-table.tsx",
        "apps/web/src/features/statutes/components/statute-compare-view.tsx",
        "apps/web/src/components/skill-changes/virtual-review-rows.tsx",
        "packages/ui/src/kanban/virtual-cell.tsx",
      ],
      rules: {
        "react/incompatible-library": "off",
      },
    },
    {
      // TanStack route objects are initialized before their components, while
      // those components read the exported Route object. Function declarations
      // preserve that intentional two-way declaration order without a TDZ. The
      // route slice also owns colocated components, so allow its existing mixed
      // style rather than imposing the incompatible global arrow-only policy.
      files: ["apps/web/src/routes/**/*.{ts,tsx}"],
      rules: {
        "react/function-component-definition": "off",
      },
    },
    {
      files: ["**/*.{js,jsx,mjs,cjs}"],
      rules: {
        "require-await": "error",
        "typescript/require-await": "off",
      },
    },
    {
      // Custom oxlint plugin rules traverse AST nodes that the runtime
      // delivers as untyped (effectively `any`). Strict any-flow rules
      // produce noise without real safety here.
      files: [".oxlint-plugins/**/*.{ts,tsx}"],
      rules: {
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/strict-boolean-expressions": "off",
        "require-unicode-regexp": "off",
        "no-nested-ternary": "off",
        // Regression fixtures deliberately embed ref-during-render and
        // stale-closure patterns to exercise the custom plugin rules; they
        // are not product code, so React Compiler noise stays off here.
        ...reactCompilerRulesOff,
        // Plugin sources and fixtures embed directive strings as
        // documentation/regression examples; do not lint them as real
        // directives.
        "suppression-hygiene/require-description": "off",
        "suppression-hygiene/no-foreign-directive": "off",
      },
    },
    {
      // This fixture intentionally passes unbound and value-returning ambient
      // functions through callback positions. Those TypeScript diagnostics
      // vary with Oxlint's target set, while the custom-rule directives are
      // the mutation proof this fixture owns.
      files: [
        ".oxlint-plugins/__fixtures__/no-ambient-nondeterminism.fixture.ts",
      ],
      rules: {
        "typescript/no-implied-eval": "off",
        "typescript/strict-void-return": "off",
        "typescript/unbound-method": "off",
      },
    },
    {
      // The only interpolations that legitimately take a bare `::jsonb`: each
      // casts a text column, not a bind parameter. Named rather than inferred
      // from shape (`payload.astJson` is a member expression too and is a
      // serialized value), and scoped to the file that owns the schema object
      // so the same spelling elsewhere stays flagged.
      files: ["apps/api/src/db/auth-schema.ts"],
      rules: {
        "no-bare-jsonb-cast/no-bare-jsonb-cast": [
          "error",
          { allowedColumnExpressions: ["table.metadata"] },
        ],
      },
    },
    {
      files: ["apps/api/src/lib/machine-api-key-scope.ts"],
      rules: {
        "no-bare-jsonb-cast/no-bare-jsonb-cast": [
          "error",
          { allowedColumnExpressions: ["apikey.metadata"] },
        ],
      },
    },
    {
      // A legislation version's dates answer "which text applied then" only
      // through the eligibility rule in legislation-validity-window.ts, which
      // joins window disposition and expression kind into every comparison.
      // The publisher's successor-start hint is display-only.
      files: [
        "apps/api/src/**/*.ts",
        "apps/web/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
      ],
      rules: {
        "legislation-window/legislation-window-through-helper": "error",
        "legislation-window/legislation-window-hint-display-only": "error",
      },
    },
    {
      // The comparison's owners: the helper and its browser twin, which check
      // eligibility first; the schema's partial unique indexes; the writer's
      // identity lookup and junction report, which place the version being
      // stored; and tests, which build and assert windows by hand.
      files: [
        "apps/api/src/lib/legal-search/legislation-validity-window.ts",
        "packages/api-contract/src/statute-version.ts",
        "apps/api/src/db/schema/legislation.ts",
        "apps/api/src/handlers/legislation/ingestion.ts",
        "apps/api/src/**/*.test.ts",
        "apps/web/src/**/*.test.{ts,tsx}",
      ],
      rules: {
        "legislation-window/legislation-window-through-helper": "off",
      },
    },
    {
      // The hint's owners: the schema, the writer that persists and hashes
      // it, and the display projections that label a version with it. No
      // applicability read, citator, provision linking or search projection
      // is among them.
      files: [
        "apps/api/src/db/schema/legislation.ts",
        "apps/api/src/handlers/legislation/ingestion.ts",
        "apps/api/src/lib/legal-search/legislation-ingestion-types.ts",
        "apps/api/src/lib/legal-search/legislation-expression-label.ts",
        "packages/api-contract/src/legislation-expression.ts",
        "apps/web/src/features/statutes/components/statute-expression-notice.tsx",
      ],
      rules: {
        "legislation-window/legislation-window-hint-display-only": "off",
      },
    },
    {
      // no-naive-timestamp-cast's fixture builds truncating comparisons on
      // purpose (`created_at > ${cursor}::timestamp`) to exercise that rule's
      // cast detection. They are examples, not call sites, so the comparison
      // guard is off there rather than layering a second disable directive on
      // every line.
      files: [
        ".oxlint-plugins/__fixtures__/no-naive-timestamp-cast.fixture.ts",
      ],
      rules: {
        "no-truncated-timestamp-comparison/no-truncated-timestamp-comparison":
          "off",
      },
    },
    {
      // Exercise the allowed-column case (`_columnCast`) in the fixture.
      files: [".oxlint-plugins/__fixtures__/no-bare-jsonb-cast.fixture.ts"],
      rules: {
        "no-bare-jsonb-cast/no-bare-jsonb-cast": [
          "error",
          { allowedColumnExpressions: ["table.metadata"] },
        ],
      },
    },
    {
      // Exercise mobile-header-shown-owner against its regression fixture;
      // the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-header-shown-owner.fixture.tsx",
      ],
      rules: {
        "mobile-header-shown-owner/mobile-header-shown-owner": "error",
      },
    },
    {
      // Exercise mobile-load-failure-needs-retry against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-load-failure-needs-retry.fixture.tsx",
      ],
      rules: {
        "mobile-load-failure-needs-retry/mobile-load-failure-needs-retry":
          "error",
      },
    },
    {
      // Exercise mobile-bar-insets-owner against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-bar-insets-owner.fixture.tsx",
      ],
      rules: {
        "mobile-bar-insets-owner/mobile-bar-insets-owner": "error",
      },
    },
    {
      // Exercise mobile-file-name-owner against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-file-name-owner.fixture.tsx",
      ],
      rules: {
        "mobile-file-name-owner/mobile-file-name-owner": "error",
      },
    },
    {
      // Exercise mobile-empty-section against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [".oxlint-plugins/__fixtures__/mobile-empty-section.fixture.tsx"],
      rules: {
        "mobile-empty-section/mobile-empty-section": "error",
      },
    },
    {
      // Exercise mobile-header-items-owner against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-header-items-owner.fixture.tsx",
      ],
      rules: {
        "mobile-header-items-owner/mobile-header-items-owner": "error",
      },
    },
    {
      // Exercise mobile-sized-text-fixed against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-sized-text-fixed.fixture.tsx",
      ],
      rules: {
        "mobile-sized-text-fixed/mobile-sized-text-fixed": "error",
      },
    },
    {
      // Exercise mobile-chevron-owner against its regression
      // fixture; the rule is otherwise scoped to apps/mobile/src.
      files: [".oxlint-plugins/__fixtures__/mobile-chevron-owner.fixture.tsx"],
      rules: {
        "mobile-chevron-owner/mobile-chevron-owner": "error",
      },
    },
    {
      // Exercise mobile-window-overlay-owner against its regression fixture;
      // the rule is otherwise scoped to apps/mobile/src.
      files: [
        ".oxlint-plugins/__fixtures__/mobile-window-overlay-owner.fixture.tsx",
      ],
      rules: {
        "mobile-window-overlay-owner/mobile-window-overlay-owner": "error",
      },
    },
    {
      // Exercise no-raw-use-effect against its regression fixture; the rule is
      // otherwise scoped to apps/web/src, which the fixtures dir is not.
      files: [".oxlint-plugins/__fixtures__/no-raw-use-effect.fixture.tsx"],
      rules: { "no-raw-use-effect/no-raw-use-effect": "error" },
    },
    {
      // Exercise no-raw-use-layout-effect against its regression fixture; the
      // rule is otherwise scoped to the React surfaces, which the fixtures dir
      // is not.
      files: [
        ".oxlint-plugins/__fixtures__/no-raw-use-layout-effect.fixture.tsx",
      ],
      rules: {
        "no-raw-use-layout-effect/no-raw-use-layout-effect": "error",
      },
    },
    {
      // Every Bun SQL client and bun-sql drizzle database comes from the
      // owner, which decodes int8 by column mode (Bun 1.4.4 returns strings).
      files: [
        "apps/**/*.{ts,tsx,mts}",
        "packages/**/*.{ts,tsx,mts}",
        "scripts/**/*.{ts,mts}",
        ".oxlint-plugins/__fixtures__/sql-client-owner.fixture.ts",
      ],
      rules: { "sql-client-owner/sql-client-owner": "error" },
    },
    {
      // What somebody may do to a skill is read from its grants by one module.
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/skill-access-owner.fixture.ts",
      ],
      rules: { "skill-access-owner/skill-access-owner": "error" },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/tooltip-provider-owner.fixture.tsx",
      ],
      rules: {
        "tooltip-provider-owner/tooltip-provider-owner": "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/copy-feedback-owner.fixture.tsx"],
      rules: {
        "copy-feedback-owner/copy-feedback-owner": "error",
        "copy-feedback-owner/no-raw-copy-listener": "error",
        "copy-feedback-owner/no-raw-clipboard-write": "error",
      },
    },
    {
      // Exercise no-direct-unsaved-work-guard against its regression fixture;
      // the rule is otherwise scoped to apps/web/src.
      files: [
        ".oxlint-plugins/__fixtures__/no-direct-unsaved-work-guard.fixture.ts",
      ],
      rules: {
        "no-direct-unsaved-work-guard/no-direct-unsaved-work-guard": "error",
      },
    },
    {
      // Exercise require-query-signal against its regression fixture; the
      // rule is otherwise scoped to apps/web/src, which the fixtures dir is
      // not.
      files: [".oxlint-plugins/__fixtures__/require-query-signal.fixture.ts"],
      rules: { "require-query-signal/require-query-signal": "error" },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-raw-route-query-client.fixture.tsx",
      ],
      rules: {
        "no-raw-route-query-client/no-raw-route-query-client": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-beforeload-redirect.fixture.tsx",
      ],
      rules: {
        "no-beforeload-redirect/no-beforeload-redirect": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/route-pending-component.fixture.tsx",
      ],
      rules: {
        "route-pending-component/route-pending-component": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/route-pending-component.fixture.shell.pending.fixture.tsx",
      ],
      rules: {
        "route-pending-component/pending-module-imports": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/route-pending-component.fixture.shell.page.fixture.tsx",
        ".oxlint-plugins/__fixtures__/route-pending-component.fixture.unpaired.page.fixture.tsx",
      ],
      rules: {
        "route-pending-component/page-module-shell": "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/no-ref-mirror.fixture.tsx"],
      rules: { "no-ref-mirror/no-ref-mirror": "error" },
    },
    ...UI_STYLE_OWNERSHIP_SCOPES,
    {
      // Every place a flow's end or an HTML page could be built in TypeScript:
      // the web and desktop apps, the design system, the CLI and the API.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/cli/src/**/*.ts",
        "apps/api/src/**/*.ts",
      ],
      rules: {
        "no-adhoc-outcome-screen/no-adhoc-outcome-screen": "error",
      },
    },
    {
      // Where a collection's empty state is drawn: the web app's pages.
      files: ["apps/web/src/**/*.tsx"],
      rules: {
        "collection-empty-owner/collection-empty-owner": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-legacy-entity-route.fixture.tsx",
      ],
      rules: {
        "no-legacy-entity-route/no-legacy-entity-route": "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/require-use-shallow.fixture.tsx"],
      rules: { "require-use-shallow/require-use-shallow": "error" },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-stable-editor-options.fixture.tsx",
      ],
      rules: {
        "require-stable-editor-options/require-stable-editor-options": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-stable-snapshot.fixture.tsx",
      ],
      rules: { "require-stable-snapshot/require-stable-snapshot": "error" },
    },
    {
      files: [".oxlint-plugins/__fixtures__/require-escape-like.fixture.ts"],
      rules: { "require-escape-like/require-escape-like": "error" },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-static-catalogue-route-import.fixture.tsx",
      ],
      rules: {
        "no-static-catalogue-route-import/no-static-catalogue-route-import": [
          "error",
          {
            routeFiles: [
              ".oxlint-plugins/__fixtures__/no-static-catalogue-route-import.fixture.tsx",
            ],
          },
        ],
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-shared-suspense-query.fixture.tsx",
      ],
      rules: {
        "no-shared-suspense-query/no-shared-suspense-query": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-loader-prefetch.fixture.tsx",
        ".oxlint-plugins/__fixtures__/require-loader-prefetch-loader.fixture.tsx",
        ".oxlint-plugins/__fixtures__/require-loader-prefetch-nonroute.fixture.tsx",
        ".oxlint-plugins/__fixtures__/require-loader-prefetch-nosuspense.fixture.tsx",
        ".oxlint-plugins/__fixtures__/routes/-components/require-loader-prefetch-child.fixture.tsx",
        ".oxlint-plugins/__fixtures__/routes/require-loader-prefetch-child-missing.fixture.tsx",
        ".oxlint-plugins/__fixtures__/routes/require-loader-prefetch-child-ok.fixture.tsx",
      ],
      rules: {
        "require-loader-prefetch/require-loader-prefetch": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/query-invalidation-scope.fixture.ts",
        "apps/web/src/**/*.{ts,tsx}",
      ],
      excludeFiles: ["**/*.test.{ts,tsx}"],
      rules: {
        "query-invalidation-scope/no-self-refresh": "error",
        "query-invalidation-scope/query-invalidation-scope": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-strict-route-read-in-chrome.fixture.tsx",
      ],
      rules: {
        "no-strict-route-read-in-chrome/no-strict-route-read-in-chrome":
          "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/no-bare-chrome-query.fixture.tsx"],
      rules: {
        "no-bare-chrome-query/no-bare-chrome-query": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/query-data-requires-state.fixture.tsx",
      ],
      rules: {
        "query-data-requires-state/query-data-requires-state": "error",
      },
    },
    {
      // Repository and workspace tooling: CLIs that print reports, plus the
      // on-demand eval runs. Anchored so `apps/api/src/scripts`, which ships
      // as runtime workers and backfills, keeps the product rules.
      files: [
        ...toolingScriptFiles,
        "apps/*/evals/**",
        "packages/property-testing/src/index.ts",
      ],
      rules: {
        "no-console": "off",
        // `noPropertyAccessFromIndexSignature` requires bracket access on the
        // index-signature types these config/JSON parsers work with, which is
        // exactly what `dot-notation` flags. Keep the rule for real named
        // properties; allow the bracket form the compiler mandates.
        "typescript/dot-notation": [
          "error",
          { allowIndexSignaturePropertyAccess: true },
        ],
        // Scripts import from untyped packages and use dynamic data;
        // strict unsafe-any rules add friction without real safety.
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/strict-boolean-expressions": "off",
        "typescript/no-redundant-type-constituents": "off",
      },
    },
    {
      // Astro's content config wires virtual loader/schema helpers that
      // oxlint's type-aware pass sees as error-typed outside Astro's checker.
      files: ["apps/landing/src/content.config.ts"],
      rules: {
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-call": "off",
      },
    },
    {
      // TipTap v3 builds `Editor.chain()` (ChainedCommands) and `isActive`
      // from a large intersection of module-augmented command interfaces.
      // oxlint's type-aware pass resolves the editor to `error`-typed here
      // (the only web consumer of toggleBold/toggleHeading/isActive), while
      // tsc --noEmit type-checks the file clean.
      files: ["apps/web/src/routes/knowledge/-components/clause-editor.tsx"],
      rules: {
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/strict-boolean-expressions": "off",
      },
    },
    {
      // Load-test CLIs and the operator commands shipped in the API image
      // print usage, progress and reports to the terminal; keep product API
      // code on structured logging. The type rules still apply to both.
      files: [
        "apps/api/src/tests/load/**/*.ts",
        "apps/api/src/scripts/**/*.ts",
      ],
      rules: { "no-console": "off" },
    },
    {
      // `.claude/mcp/**` is local Claude tooling, not shipped product
      // code. It uses standard Node-style `throw new Error(...)` because
      // it doesn't depend on better-result.
      files: [".claude/mcp/**/*.ts"],
      rules: { "no-bare-error/no-bare-error": "off" },
    },
    {
      // This helper serializes its boundary into the page before modules load,
      // so it cannot import `panic()` there.
      files: ["apps/desktop/tests/browser/tauri-ipc.ts"],
      rules: { "no-bare-error/no-bare-error": "off" },
    },
    {
      // Playwright end-to-end tests. They run outside the app process
      // (no env module, no `panic()` plumbing) and talk to a live HTTP
      // API where bare `throw new Error(...)` is the right signal.
      files: ["apps/web/e2e/**/*.ts"],
      rules: {
        "no-console": "off",
        "no-bare-error/no-bare-error": "off",
        "no-non-null-assertion": "off",
        "typescript/no-unsafe-type-assertion": "off",
      },
    },
    {
      // Drizzle schema files are guarded by check-migrations.sh, which
      // requires a new migration on any byte-level change. Keep regex
      // flags off here so adding the rule globally doesn't force an
      // empty migration.
      //
      // The remaining files contain HTML-stripping / markdown-escape /
      // CSS-quoting regexes that CodeQL flags as XSS or escape-bypass
      // when re-analysed. Each has been verified to be safe in context
      // (output is plain text, an HTML AST parser, the CSSOM, or
      // already markdown-escaped upstream), so keep the regexes byte-
      // identical to main and disable the rule here.
      files: [
        "apps/api/src/db/schema.ts",
        "apps/api/src/db/auth-schema.ts",
        "packages/case-law-adapters/src/utils.ts",
        "apps/web/src/components/workspaces/create-property.tsx",
        "packages/chat/src/html-to-markdown.ts",
      ],
      rules: { "require-unicode-regexp": "off" },
    },
    {
      files: [...productUiFiles],
      rules: {
        "no-raw-colors/no-raw-colors": "error",
        "no-raw-foreground-opacity/no-raw-foreground-opacity": "error",
        "no-ad-hoc-inline-rename/no-ad-hoc-inline-rename": "error",
        "no-canonical-money-form-parse/no-canonical-money-form-parse": "error",
        "no-inline-style-colors/no-inline-style-colors": "error",
        "no-inline-heavy-host-props/no-inline-heavy-host-props": "error",
        "no-physical-properties/no-physical-properties": "error",
        "no-layout-motion-classes/no-layout-motion-classes": [
          "error",
          {
            // Surfaces that change their own box, and motion that is not
            // interface feedback. Each exemption names the exact existing
            // utility, so another layout transition or long duration in the
            // same file still fails.
            allowedFiles: [
              {
                path: "apps/web/src/routes/knowledge/-components/template-studio-selection-gesture.tsx",
                reason:
                  "Teaching animation: a one-shot cross-fade from the template to its filled result, slow enough to follow.",
                utilities: ["duration-500"],
              },
              {
                path: "packages/ui/src/components/fluted-glass.tsx",
                reason:
                  "Decorative backdrop: the glass glides to the next arrangement behind a preview; nothing waits on it.",
                utilities: ["duration-1000"],
              },
              {
                path: "apps/web/src/routes/_protected.workspaces/-components/alphabet-index.tsx",
                reason:
                  "Alphabet rail animates the width it owns between its collapsed and expanded states, and its hovered letter pill the max-width and font-size it owns.",
                utilities: [
                  "transition-[max-width,opacity,font-size]",
                  "transition-[width,height,opacity]",
                  "transition-[width]",
                ],
              },
              {
                path: "packages/ui/src/components/accordion.tsx",
                reason:
                  "Accordion panel is a disclosure: it opens from zero to the height it owns.",
                utilities: ["transition-[height]"],
              },
              {
                path: "packages/ui/src/components/collapsible.tsx",
                reason:
                  "Collapsible panel is a disclosure: it opens from zero to the height it owns, with the accordion's timing.",
                utilities: ["transition-[height]"],
              },
              {
                path: "packages/ui/src/components/outline-rail.tsx",
                reason:
                  "Outline rail marker animates the width and height it owns as the active section changes.",
                utilities: ["transition-[width,height,opacity]"],
              },
              {
                path: "packages/ui/src/components/popover.tsx",
                reason:
                  "Popover popup morphs between the width and height it owns as its content changes size.",
                utilities: ["transition-[width,height,scale,opacity]"],
              },
              {
                path: "packages/ui/src/components/sidebar.tsx",
                reason:
                  "Sidebar rail animates the width and inline inset it owns as it collapses to icon width.",
                utilities: [
                  "transition-[inset-inline-start,inset-inline-end,width]",
                  "transition-[margin,opacity]",
                  "transition-[width,height,padding]",
                  "transition-[width]",
                ],
              },
              {
                path: "packages/ui/src/components/tabs.tsx",
                reason:
                  "Active-tab indicator animates the width and height it owns onto the selected tab.",
                utilities: ["transition-[width,translate]"],
              },
              {
                path: "packages/ui/src/components/tooltip.tsx",
                reason:
                  "Tooltip positioner animates the inset it owns when it repositions on collision, and its popup the width and height it owns.",
                utilities: [
                  "transition-[top,left,right,bottom,transform]",
                  "transition-[width,height,scale,opacity]",
                ],
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        "apps/desktop/src/**/*.{ts,tsx}",
        "apps/landing/src/**/*.{ts,tsx}",
      ],
      rules: {
        "no-layout-motion-classes/no-layout-motion-classes": "error",
      },
    },
    {
      // The desktop shell runs in the system WebView of its minimum macOS
      // version, which predates `Array#toSorted` and `Array#toReversed`; sort
      // or reverse a fresh array there (apps/desktop/tests/webview-baseline).
      files: [
        "apps/desktop/src/**/*.{ts,tsx}",
        "packages/legal-ast/src/decision-docket-list.ts",
        "packages/legal-ast/src/decision-identifier.ts",
        "packages/ui/src/calendar/day-calendar.logic.ts",
        "packages/ui/src/lib/focus-after-dialog.ts",
      ],
      rules: {
        "unicorn/no-array-sort": "off",
        "unicorn/no-array-reverse": "off",
      },
    },
    {
      // Packages that also run where `Array#toSorted` and `Array#toReversed`
      // are missing sort or reverse a fresh array
      // (packages/transcript/src/portability.test.ts). The phone app gets the
      // one its engine lacks from engine-gaps.ts, which sorts its own copy.
      files: [
        "apps/mobile/src/engine-gaps.ts",
        "packages/api-contract/src/comments.ts",
        "packages/api-contract/src/notifications.ts",
        "packages/transcript/src/**/*.ts",
        "packages/auth-model/src/contract.ts",
      ],
      rules: {
        "unicorn/no-array-sort": "off",
        "unicorn/no-array-reverse": "off",
      },
    },
    {
      // Two guards contradict each other in apps/web; this override picks one.
      //
      // React Compiler: bails out of any component or hook containing a logical
      // assignment operator (`??=`, `||=`, `&&=`), and a bailed-out function is
      // memoized not at all. scripts/rc-bailouts.ts baselines every bailout.
      //
      // prefer-nullish-coalescing: wants every `if (x === null) x = ...`
      // rewritten as `??=`, the exact syntax that costs the memoization.
      //
      // Resolution: keep the `if` spelling in the apps the compiler builds with
      // the repo's options (web and desktop); everything else keeps the
      // stricter rule. Options are restated in full because oxlint resolves
      // overrides by replacement, not merge.
      files: ["apps/web/src/**/*.{ts,tsx}", "apps/desktop/src/**/*.{ts,tsx}"],
      rules: {
        "typescript/prefer-nullish-coalescing": [
          "error",
          {
            ignoreIfStatements: true,
            ignorePrimitives: { string: true, boolean: true },
          },
        ],
      },
    },
    {
      // Controller instances can outlive their editor during unmount.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "no-unsafe-controller-editor-access/no-unsafe-controller-editor-access":
          "error",
      },
    },
    {
      // Window-opening primitives are restricted to the isolated navigation
      // boundary and the validated OAuth compatibility path.
      files: [
        ...browserBundleFiles,
        ".oxlint-plugins/__fixtures__/require-safe-window-open.fixture.ts",
      ],
      excludeFiles: [
        "apps/web/src/lib/open-isolated-window.ts",
        // OAuth intentionally preserves opener as a BroadcastChannel fallback;
        // this module owns origin/schema validation for that narrow exception.
        "apps/web/src/lib/mcp-oauth-channel.ts",
        // Standalone publishable package; passes noopener,noreferrer directly
        // on validated chat composer anchors without depending on apps/web.
        "packages/chat/src/link-editor.ts",
      ],
      rules: {
        "require-safe-window-open/require-safe-window-open": "error",
      },
    },
    {
      // Browser-owned resources and credentials require paired object-URL
      // cleanup and server-managed auth cookies. Navigation exceptions above
      // must not weaken these independent boundaries.
      files: [
        ...browserBundleFiles,
        ".oxlint-plugins/__fixtures__/no-object-url-leak.fixture.ts",
        ".oxlint-plugins/__fixtures__/no-auth-token-in-web-storage.fixture.ts",
      ],
      rules: {
        "no-object-url-leak/no-object-url-leak": "error",
        "no-auth-token-in-web-storage/no-auth-token-in-web-storage": "error",
      },
    },
    {
      // Interval timers and self-scheduling frame loops in the web app and
      // the React packages stop when their owner goes away, and frame loops
      // reschedule only while there is work to draw.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "packages/chat/src/**/*.{ts,tsx}",
        "packages/decision-reader/src/**/*.{ts,tsx}",
        "packages/mcp-apps/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/require-frame-loop-cleanup.fixture.ts",
      ],
      rules: {
        "require-frame-loop-cleanup/require-frame-loop-cleanup": "error",
      },
    },
    {
      // Repository-relative strings are portable identifiers, whose separator
      // must not vary with the operating system running the code.
      files: [
        "apps/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        "packages/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        "scripts/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        ".oxlint-plugins/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
      ],
      rules: { "no-raw-path-relative/no-raw-path-relative": "error" },
    },
    {
      // A module URL is a file: URL wherever code runs from a filesystem
      // (tooling, servers, the CLI, Bun tests); its pathname is not a native
      // path. In browser bundles it is an http URL whose pathname is a URL
      // path, so their sources are out of scope.
      files: [
        "apps/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        "packages/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        "scripts/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        ".oxlint-plugins/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
      ],
      excludeFiles: [...browserBundleFiles],
      rules: { "no-module-url-pathname/no-module-url-pathname": "error" },
    },
    {
      files: [
        "apps/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        "packages/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        "scripts/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
        ".oxlint-plugins/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}",
      ],
      rules: { "no-rm-retry-options/no-rm-retry-options": "error" },
    },
    {
      // The API image runs bundles from /app without the source tree or
      // node_modules, so every module the server, collab, the workers and the
      // bundled scripts load resolves runtime paths through the runtime path
      // owner or a file import. Excluded: modules that only ever run from a
      // source checkout (build-time generators, operator tools that are not
      // bundled into the image, test helpers and fixtures).
      files: [
        "apps/api/src/**/*.ts",
        "apps/collab/src/**/*.ts",
        "apps/legal-atlas-runner/src/**/*.ts",
        // The operator scripts outside src that the image's script build takes.
        "apps/api/scripts/backfill-document-citations.ts",
        "apps/api/scripts/classify-citations.ts",
        "apps/api/scripts/replay-provider-events*.ts",
        "apps/api/scripts/seed-usage-policies.ts",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "**/*.test-helpers.ts",
        "**/test-fixtures/**",
        "**/__fixtures__/**",
        "apps/api/src/tests/**",
        // Read by tests and the generators in apps/api/scripts only.
        "apps/api/src/db/entity-feature-gate-migrations.ts",
        "apps/api/src/lib/db/pending-contract-migrations/registry.ts",
        "apps/api/src/lib/db/role-privilege-census.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/replay-parser-fingerprints.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/courtlistener/test-records.ts",
        "apps/api/src/handlers/case-law/ingestion/parsers/courtlistener/test-oracle.ts",
        // Source-checkout tools; none is an entry of the image's script build.
        "apps/api/src/scripts/generate-spa-filled.ts",
        "apps/api/src/scripts/materialize-runtime-worker-native-assets.ts",
        "apps/api/src/scripts/prepare-spa-template.ts",
        "apps/api/src/scripts/subset-stamp-fonts.ts",
        "apps/api/src/scripts/update-qualified-tsa-trust.ts",
      ],
      rules: {
        "no-source-relative-runtime-path/no-source-relative-runtime-path":
          "error",
      },
    },
    {
      // Tests, browser bundle tests included, run in Bun, where
      // import.meta.url is a file: URL; suites that run in a real browser
      // stay out of scope.
      files: ["apps/**/*.test.{ts,tsx}", "packages/**/*.test.{ts,tsx}"],
      excludeFiles: ["**/*.browser.test.{ts,tsx}"],
      rules: { "no-module-url-pathname/no-module-url-pathname": "error" },
    },
    {
      // Pre-install tooling cannot import the workspace path owner before dependencies exist.
      files: [...CI_INSTALL_PREINSTALL_FILES],
      rules: { "no-raw-path-relative/no-raw-path-relative": "off" },
    },
    {
      // published package cannot depend on the private portable-path owner until it is publishable; tracked follow-up
      files: ["packages/start-runtime/src/local-module-loader.ts"],
      rules: { "no-raw-path-relative/no-raw-path-relative": "off" },
    },
    {
      // String normalization belongs to @stll/text-normalize. The owner is
      // excluded because its implementation must call the native primitive.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "scripts/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-direct-unicode-normalize.fixture.ts",
      ],
      excludeFiles: ["packages/text-normalize/**/*.{ts,tsx}"],
      rules: {
        "no-direct-unicode-normalize/no-direct-unicode-normalize": "error",
      },
    },
    {
      // Letter-spaced emphasis is read by one owner,
      // packages/text-normalize/src/letter-spacing.ts, for parsers, search, the
      // role vocabularies and the reader alike. Tests may match spaced text to
      // assert what a parser produced.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-local-letter-spacing.fixture.ts",
      ],
      excludeFiles: [
        "packages/text-normalize/src/letter-spacing.ts",
        "**/*.test.{ts,tsx}",
      ],
      rules: {
        "no-local-letter-spacing/no-local-letter-spacing": "error",
      },
    },
    {
      // Printed paragraph labels (`12.`, `[12]`, `5.5.`, `a)`) are read by one
      // grammar, packages/legal-ast/src/printed-paragraph-labels.ts, which
      // also decides where a label opens a paragraph. Tests may match labels
      // to assert what a parser produced.
      files: [
        "apps/api/src/handlers/case-law/ingestion/parsers/**/*.ts",
        "apps/api/src/lib/legal-search/parsers/**/*.ts",
        "packages/legal-ast/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-local-paragraph-label.fixture.ts",
      ],
      // Austrian, British, EU and Hungarian parsers print labels the grammar
      // does not read (it covers Czech, Slovak and Polish decisions).
      excludeFiles: [
        "packages/legal-ast/src/printed-paragraph-labels.ts",
        "apps/api/src/handlers/case-law/ingestion/parsers/eu-ecj*.ts",
        "**/*.test.ts",
      ],
      rules: {
        "no-local-paragraph-label/no-local-paragraph-label": "error",
      },
    },
    {
      // Case-number keys are compared through
      // apps/api/src/lib/case-law/case-number-match-key.ts, which reads a key
      // printed with a four-digit year and one printed with two as one case.
      // Excepted: the case-law review tables, keyed by the copy a review row
      // keeps of its citation's own key and compared byte for byte with it
      // (polarity/reviews.ts); one-off maintenance scripts, which run once
      // against the keys of their day; and tests, which state expected rows
      // independently of the owner.
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-raw-case-number-key-equality.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/lib/case-law/case-number-match-key.ts",
        "apps/api/src/handlers/case-law/polarity/reviews.ts",
        "apps/api/src/scripts/**",
        "apps/api/src/tests/**",
        "apps/api/src/**/*.test.ts",
      ],
      rules: {
        "no-raw-case-number-key-equality/no-raw-case-number-key-equality":
          "error",
      },
    },
    {
      // Email addresses fold through apps/api/src/lib/email/normalized-email.ts,
      // the form Better Auth stores and looks accounts up by. The API is where
      // identity is decided; the web app lowercases only for local substring
      // search and the API normalizes whatever it receives. Tests compute
      // expected values independently of the owner.
      files: [
        "apps/api/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-adhoc-email-fold.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/lib/email/normalized-email.ts",
        "apps/api/**/*.test.ts",
      ],
      rules: {
        "no-adhoc-email-fold/no-adhoc-email-fold": "error",
      },
    },
    {
      // Path containment is a filesystem concern. The rule traces Node path
      // imports and ignores generic string-prefix checks.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "scripts/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-path-prefix-containment.fixture.ts",
      ],
      rules: {
        "no-path-prefix-containment/no-path-prefix-containment": "error",
      },
    },
    {
      // An exhaustiveness check must fail loudly. Both `const x: never = value`
      // and `return value satisfies never` type-check and then hand the
      // unhandled value back at runtime, so a widened union flows on as if it
      // had been handled. The assertion belongs on its own line, with
      // `panic(...)` after it. Tests are exempt: a fixture may bind the value
      // to prove a helper rejects it.
      // Scope mirrors ALL_SOURCE_GLOBS in scripts/source-globs.ts, plus the
      // `evals` and `e2e` trees it leaves out: a widened union returned from a
      // backfill script or an eval harness is the same defect as one returned
      // from a handler.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "apps/*/scripts/**/*.{ts,tsx}",
        "apps/*/evals/**/*.{ts,tsx}",
        "apps/*/e2e/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        "packages/*/scripts/**/*.{ts,tsx}",
        "scripts/**/*.{ts,tsx}",
        ".oxlint-plugins/**/*.{ts,tsx}",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/*.db.test.ts",
        "**/*.property.test.ts",
        "**/tests/**",
        "**/__tests__/**",
      ],
      rules: {
        "require-exhaustive-panic/require-exhaustive-panic": "error",
      },
    },
    {
      // Web Streams readers own a lock and, on premature termination, the
      // upstream producer. Keep that lifecycle paired across every runtime.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "scripts/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/require-stream-reader-disposal.fixture.ts",
      ],
      rules: {
        "require-stream-reader-disposal/require-stream-reader-disposal":
          "error",
      },
    },
    {
      // Product source: ban the value-level `void` operator so a floating
      // promise is routed through the `detached(promise, context)` helper
      // instead of throwing its rejection away. The `void` TYPE keyword is a
      // different AST node and is untouched. Shared packages are in scope
      // too: they had no guard, and a rejection dropped in a package is as
      // invisible as one dropped in an app.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/web/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-detached-void.fixture.ts",
      ],
      rules: {
        "no-detached-void/no-detached-void": "error",
      },
    },
    {
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-known-value-widening.fixture.ts",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/tests/**",
        "**/__tests__/**",
      ],
      rules: {
        "no-known-value-widening/no-known-value-widening": "error",
      },
    },
    {
      // Product copy only. Tests, fixtures and generated catalogues are not
      // copy a reader sees, and neither is text written for a model, an
      // operator or a parser: the API's prompts, tool descriptions, agent
      // references and ingestion, the CLI and its agent skill, court-text and
      // registry parsers, agent input normalisation, repository scripts and
      // the web app's dev-only diagnostics.
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/tests/**",
        "**/__tests__/**",
        "**/__fixtures__/**",
        "**/fixtures/**",
        "**/*.gen.ts",
        "**/*.generated.ts",
        "**/generated/**",
        "apps/api/**",
        "apps/web/src/routes/dev/**",
        "apps/web/src/runtime.ts",
        "apps/web/src/components/render-storm-canary.tsx",
        "packages/agent-input/**",
        "packages/api-contract/**",
        "packages/business-registries/**",
        "packages/cli/**",
        "packages/decision-reader/**",
        "packages/legal-atlas/**",
        "packages/scripts/**",
      ],
      rules: {
        "no-em-dash-copy/no-em-dash-copy": "error",
      },
    },
    {
      // The other half of the detached-promise guard: `.catch(() => null)`
      // passes every floating-promise check while discarding the rejection,
      // which is what the `void` ban exists to prevent. Product code only;
      // resource teardown and response-body reads are allowlisted in the rule.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/web/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-swallowed-rejection.fixture.ts",
      ],
      rules: {
        "no-swallowed-rejection/no-swallowed-rejection": "error",
        "no-swallowed-rejection/require-rejection-parameter": "error",
      },
    },
    {
      // The third part of the detached-promise guard: the label is the only
      // thing identifying a captured rejection, so it must be a dotted
      // `feature.action` literal rather than the enclosing component or
      // handler name. Scoped to the two apps that can import the helper
      // (`apps/web/src/lib/detached.ts`, `apps/api/src/lib/analytics/capture.ts`);
      // `@stll/errors` ships only the factory. Tests are in scope: a label there is
      // a telemetry tag like any other, and no test detaches today.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/require-detached-label-shape.fixture.ts",
      ],
      rules: {
        "require-detached-label-shape/require-detached-label-shape": "error",
      },
    },
    {
      // The fourth part of the detached-promise guard: a bare
      // `work().catch(report);` statement starts work inside the caller's
      // async context, so its statements land in the caller's query counter
      // at a time the caller does not control. API work that is not awaited
      // starts through `detached(() => work, "feature.action")`, which runs
      // it outside every counter. CLI scripts own their process and no
      // counter, so their top-level `main().catch(...)` stays.
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-floating-promise-chain.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.{test,spec}.ts",
        "apps/api/src/**/tests/**",
        "apps/api/src/**/__tests__/**",
        "apps/api/src/scripts/**",
      ],
      rules: {
        "no-floating-promise-chain/no-floating-promise-chain": "error",
      },
    },
    {
      // Swallowing a rejection in a test is how a test asserts that nothing
      // downstream depends on it. Mirror the detached-promise exclusion.
      files: [
        "apps/api/src/**/*.{test,spec}.{ts,tsx}",
        "apps/api/src/**/tests/**",
        "apps/api/src/**/__tests__/**",
        "apps/web/src/**/*.{test,spec}.{ts,tsx}",
        "packages/*/src/**/*.{test,spec}.{ts,tsx}",
      ],
      rules: {
        "no-swallowed-rejection/no-swallowed-rejection": "off",
        "no-swallowed-rejection/require-rejection-parameter": "off",
      },
    },
    {
      // Tests are outside the detached-promise ratchet's scope: a bare
      // `void trigger()` to fire-and-forget without capture is fine in a
      // test. Mirror that exclusion so the rule matches the ratchet.
      files: [
        "apps/api/src/**/*.{test,spec}.{ts,tsx}",
        "apps/api/src/**/tests/**",
        "apps/api/src/**/__tests__/**",
        "apps/web/src/**/*.{test,spec}.{ts,tsx}",
        "packages/*/src/**/*.{test,spec}.{ts,tsx}",
      ],
      rules: {
        "no-detached-void/no-detached-void": "off",
      },
    },
    {
      // Error toasts: a handler that shows an error toast without binding
      // and capturing the caught error surfaces the failure to one user and
      // to nobody else.
      files: [
        ...productUiFiles,
        ".oxlint-plugins/__fixtures__/require-toast-error-capture.fixture.ts",
      ],
      rules: {
        "require-toast-error-capture/require-toast-error-capture": "error",
      },
    },
    {
      // Deterministic backend logic must receive wall-clock time and entropy
      // from its caller. Start with pure policy, normalization, codec, and
      // classification modules; I/O boundaries continue to own the ambient
      // clock until their APIs expose an injected clock.
      files: [
        "apps/api/src/**/*.logic.ts",
        "apps/api/src/**/*-policy.ts",
        "apps/api/src/**/*-normalizer.ts",
        "apps/api/src/handlers/case-law/ingestion/reconciliation-plan.ts",
        "apps/api/src/handlers/case-law/polarity/classifier.ts",
        "apps/api/src/handlers/case-law/polarity/rule-engine.ts",
        ".oxlint-plugins/__fixtures__/no-ambient-nondeterminism.fixture.ts",
      ],
      rules: {
        "no-ambient-nondeterminism/no-ambient-nondeterminism": "error",
      },
    },
    {
      // A user-facing "today" is the day in the user's or organization's
      // zone, read through `todayFor(zone)`; the UTC day is another day for
      // hours around local midnight. Existing sites are budgeted in
      // scripts/calendar-day-ledger.json, which only shrinks.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/api/src/handlers/**/*.ts",
        "apps/api/src/lib/**/*.ts",
      ],
      rules: {
        "calendar-day/no-utc-user-day": "error",
      },
    },
    {
      // A write reports its failure once, where it is sent.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["apps/web/src/**/*.test.{ts,tsx}"],
      rules: {
        "one-notice-per-write/one-notice-per-write": "error",
      },
    },
    {
      // What is past or due is decided on the calendar of whoever keeps the
      // date, not on the day of the person's device.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["apps/web/src/**/*.test.{ts,tsx}"],
      rules: {
        "calendar-day/no-viewer-day-comparison": "error",
      },
    },
    {
      // A stored day has no time zone and is never shown in the reader's.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/mobile/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
      ],
      excludeFiles: ["apps/*/src/**/*.test.{ts,tsx}"],
      rules: {
        "calendar-day/no-local-day-format": "error",
      },
    },
    {
      // Ingestion adapters and parsers read publisher calendars, whose dates
      // are the source's own days rather than a user's; tests build fixtures
      // on fixed UTC days.
      files: [
        "apps/api/src/handlers/*/ingestion/**",
        "apps/api/src/tests/**",
        "apps/*/src/**/*.test.{ts,tsx}",
      ],
      rules: {
        "calendar-day/no-utc-user-day": "off",
      },
    },
    {
      // Statute reads take today in the country's legal-day zone, so their
      // tests date fixtures through `legalDayFromToday`.
      files: ["apps/api/src/handlers/legislation/**/*.test.ts"],
      rules: {
        "calendar-day/no-utc-user-day": "error",
      },
    },
    {
      // A client refusal names a stable `code`: clients localize refusals by
      // code and drop the English message and hint of a codeless one.
      // Existing sites are budgeted in scripts/refusal-code-ledger.json,
      // which only shrinks.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts", "apps/api/src/tests/**"],
      rules: {
        "refusal-code/require-refusal-code": "error",
      },
    },
    {
      // Scheduler tasks decide on the slot they were due for (`ctx.dueAt`),
      // not on the wall clock when the runner got to them: a late tick would
      // otherwise see the next day and skip or repeat the slot.
      files: ["apps/api/src/lib/scheduler/tasks/**/*.ts"],
      rules: {
        "calendar-day/no-wall-clock-scheduler-decision": "error",
      },
    },
    {
      files: ["apps/api/src/lib/scheduler/tasks/**/*.test.ts"],
      rules: {
        "calendar-day/no-wall-clock-scheduler-decision": "off",
      },
    },
    {
      // An ambient async-context store is per-request state, and `enterWith`
      // is the one way to bind it that outlives the work it was opened for:
      // the frame it mutates stays current for whatever the runtime dispatches
      // next, so a background loop resuming there adopts the store and keeps
      // it. Scoped to every runtime that serves requests alongside long-lived
      // background work.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-async-context-enter-with.fixture.ts",
      ],
      rules: {
        "no-async-context-enter-with/no-async-context-enter-with": "error",
      },
    },
    {
      // A Node stream bridged into a web stream by hand keeps emitting after
      // the web stream has closed; the enqueue then throws from the listener
      // and ends the process. The runtime's toWeb adapters own that lifecycle
      // and backpressure. Scoped to every runtime that serves requests.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-enqueue-from-event-listener.fixture.ts",
      ],
      rules: {
        "no-enqueue-from-event-listener/no-enqueue-from-event-listener":
          "error",
      },
    },
    {
      // Native preferences require this exact Bun execution enrollment.
      files: bunNativeFiles,
      rules: {
        "prefer-bun-native/no-buffer-string-encoding": "error",
        "prefer-bun-native/no-headers-from-entries": "error",
        "no-redundant-base64-copy/no-redundant-base64-copy": "error",
        "no-text-encoder-byte-length/no-text-encoder-byte-length": "error",
        "no-raw-sha256/no-raw-sha256": ["error", { hmacTarget: "bun" }],
      },
    },
    {
      files: [
        "scripts/**/*.ts",
        "packages/scripts/src/**/*.ts",
        "apps/api/scripts/**/*.ts",
        "apps/api/src/**/*.ts",
        "apps/collab/src/**/*.ts",
      ],
      excludeFiles: ["**/*.test.ts", "**/*.spec.ts"],
      rules: {
        "no-repeated-glob-construction/no-repeated-glob-construction": "error",
        "no-redundant-base64-copy/no-redundant-base64-copy": "error",
        "no-text-encoder-byte-length/no-text-encoder-byte-length": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"],
      rules: {
        "no-unfiltered-query-cache-store/no-unfiltered-query-cache-store":
          "error",
      },
    },
    {
      // A library item records who last changed it beside when: every write
      // to one names its editor (`lib/library/last-editor.ts`), seed scripts
      // included.
      files: ["apps/api/src/**/*.ts", "apps/api/scripts/**/*.ts"],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**",
        "apps/api/scripts/**/*.test.ts",
      ],
      rules: {
        "require-library-last-editor/require-library-last-editor": "error",
      },
    },
    {
      // Chat tools write rows through the shared write primitives in
      // `apps/api/src/lib`, which own each write's checks and audit event.
      files: ["apps/api/src/handlers/chat/tools/**/*.ts"],
      excludeFiles: ["apps/api/src/handlers/chat/tools/**/*.test.ts"],
      rules: {
        "no-chat-table-write/no-chat-table-write": "error",
      },
    },
    {
      // A chat turn's run outlives the request that started it (see
      // `chat-turn-run.ts`), so nothing on the send-to-settlement path may
      // read the request except the send's own disconnect probe.
      files: [
        "apps/api/src/handlers/chat/send-message*.ts",
        "apps/api/src/handlers/chat/stream-chat.ts",
        "apps/api/src/handlers/chat/chat-turn-*.ts",
        "apps/api/src/handlers/chat/chat-message-persistence.ts",
        "apps/api/src/handlers/chat/tools/**/*.ts",
      ],
      excludeFiles: ["apps/api/src/handlers/chat/**/*.test.ts"],
      rules: {
        "request-lifetime/confine-request-reads": "error",
      },
    },
    {
      // The other half of the type-cost guard: awaiting a ternary whose
      // branches are two chain states of one query builder instantiates both
      // builder types and their union before `Awaited<>` resolves. Scoped to
      // the backend and shared packages, where the Drizzle handles and other
      // fluent generic builders live; apps/web has no query builder.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-awaited-builder-union.fixture.ts",
      ],
      rules: {
        "no-awaited-builder-union/no-awaited-builder-union": "error",
      },
    },
    {
      // A use-intl translator is an overloaded callable whose signatures span
      // the whole message catalogue. Passing it through a broad helper type can
      // turn one assignability check into minutes of compiler work.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/landing/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-broad-translation-callable.fixture.ts",
      ],
      rules: {
        "no-broad-translation-callable/no-broad-translation-callable": "error",
      },
    },
    {
      // All browser storage consumers use the account storage owners;
      // the rule owns its documented, shrink-only owner allowlist.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-browser-storage.fixture.ts",
      ],
      rules: {
        "no-raw-browser-storage/no-raw-browser-storage": "error",
      },
    },
    {
      // A workspace status is compared through its domain constants or
      // predicates. The four aggregate-lock statements keep their text until
      // they move to the lock owner, since the lock baseline pins it.
      files: [
        "apps/api/src/**/*.ts",
        "apps/api/scripts/**/*.ts",
        "apps/web/src/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "**/*.test.tsx",
        "**/*.spec.ts",
        "**/tests/**",
        "apps/api/src/lib/billing/time-entry-approval.ts",
        "apps/api/src/handlers/document-reviews/parties.ts",
        "apps/api/src/lib/email/inbound/store.ts",
        "apps/api/scripts/seed-email-viewer-demo.ts",
      ],
      rules: { "no-raw-workspace-status/no-raw-workspace-status": "error" },
    },
    {
      // In-app back navigation reads the router's history, never the
      // browser's state or length; the router setup is the one owner.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-history-state.fixture.ts",
      ],
      rules: {
        "no-raw-history-state/no-raw-history-state": "error",
      },
    },
    {
      // The default `$viewId` slug lives in its owner; navigations keep the
      // view on screen or name the owner's constant.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-literal-view-id.fixture.tsx",
      ],
      rules: {
        "no-literal-view-id/no-literal-view-id": "error",
      },
    },
    {
      // These lifecycle columns key partial indexes, which a generic plan
      // matches only from literals: compare them through the owner's literal
      // helpers, never a binding Drizzle comparison or relational filter.
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/partial-index-literal.fixture.ts",
      ],
      excludeFiles: ["apps/api/src/**/*.test.ts"],
      rules: {
        "partial-index-literal/partial-index-literal": [
          "error",
          {
            owner:
              "the literal comparisons in apps/api/src/db/literal-comparison.ts",
            columns: {
              chatTurns: ["status"],
              desktopEditSessions: ["status"],
              timeEntries: ["status"],
              timeTimers: ["state"],
              corpusIndexProjectionIntents: [
                "status",
                "appendDelivery",
                "cleanupAttempts",
              ],
              corpusIndexProjectionStates: [
                "workStatus",
                "desiredAction",
                "appliedAction",
              ],
            },
          },
        ],
      },
    },
    {
      // The matter page on screen is read from the route matches; a path
      // parser or regex restates the route tree and reads sibling pages as
      // views or documents. Tests are out of scope: their fetch stubs route
      // API requests by path, which names no page on screen.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-route-identity-from-path.fixture.ts",
      ],
      excludeFiles: ["apps/web/src/**/*.test.ts", "apps/web/src/**/*.test.tsx"],
      rules: {
        "no-route-identity-from-path/no-route-identity-from-path": "error",
      },
    },
    {
      // Persisted-storage reads: scoped to apps/web, the only surface that
      // reads localStorage/sessionStorage. The helper module itself is the
      // one place a raw JSON.parse on a persisted string is intentional.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-stored-json.fixture.ts",
      ],
      excludeFiles: ["apps/web/src/lib/stored-json.ts"],
      rules: {
        "no-raw-stored-json/no-raw-stored-json": "error",
      },
    },
    {
      // API client calls (api.* from @/lib/api) resolve { data, error }
      // and never throw, so consuming them with .then()/.catch() lets a
      // failed request masquerade as success. Scoped to product code;
      // logic tests exercise mocked responses directly, not live chains.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["apps/web/src/**/*.test.{ts,tsx}"],
      rules: {
        "require-api-error-check/require-api-error-check": "error",
      },
    },
    {
      // The entity detail redirect route was removed. Keep its old public URL
      // out of source so every caller supplies a canonical destination.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "no-legacy-entity-route/no-legacy-entity-route": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "require-schema-form-options/require-schema-form-options": "error",
      },
    },
    {
      // Prefix invalidation uses per-feature key factories; exact cache
      // reads/writes use options-derived keys to retain the data tag.
      // Hand-typed keys and predicates drift when the factory's shape moves.
      // Tests may pin a key's wire shape, so they state literals directly.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: ["apps/web/src/**/*.{test,spec}.{ts,tsx}"],
      rules: {
        "require-query-key-factory/require-query-key-factory": "error",
        "require-query-options-key/require-query-options-key": "error",
      },
    },
    {
      // Resource identity URIs have one encoding owner. Tests may pin their
      // wire representation, while production callers use the serializers.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "scripts/**/*.{ts,tsx}",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**/*.{ts,tsx}",
        "packages/api-contract/src/agent-skills.ts",
        "packages/api-contract/src/resource-link.ts",
        "packages/api-contract/src/resource-ref.ts",
      ],
      rules: {
        "no-raw-resource-uri/no-raw-resource-uri": "error",
      },
    },
    {
      files: [
        "apps/api/src/lib/markdown/chat-message.ts",
        "packages/api-contract/src/resource-link.ts",
        "packages/api-contract/src/resource-ref.ts",
      ],
      rules: {
        "no-raw-resource-uri/require-rfc3986-resource-encoding": "error",
      },
    },
    {
      // A centered, width-capped content column must not own the vertical
      // scroll, or the scrollbar floats at the column edge instead of the pane
      // edge next to the inspector rail. Scoped to apps/web (the app shell with
      // the inspector rail); folio has its own document scroll model.
      files: [
        "apps/web/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-centered-scroll-column.fixture.tsx",
      ],
      rules: {
        "no-centered-scroll-column/no-centered-scroll-column": "error",
      },
    },
    {
      // A touch area's reach is owned by TOUCH_TARGET_CLASS
      // (@stll/ui/touch-target): 2px past the control on every side, so no
      // control's area covers its neighbour's face.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/chat/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/touch-target-owner.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}"],
      rules: {
        "touch-target-owner/touch-target-owner": "error",
      },
    },
    {
      // A grid that sets its columns only from a breakpoint leaves the phone
      // one implicit `auto` column, which content that does not wrap widens
      // past the screen; it names its narrow columns too (`grid-cols-1`).
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/responsive-grid-base-columns.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}"],
      rules: {
        "responsive-grid-base-columns/responsive-grid-base-columns": "error",
      },
    },
    {
      // No text is set in capitals through CSS; a code is written in capitals
      // in its value. Stylelint holds the same line in stylesheets, and
      // apps/landing/scripts/check-template-classes.ts in `.astro` files.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-css-capitals.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}"],
      rules: {
        "no-css-capitals/no-css-capitals": "error",
      },
    },
    {
      // A dotted underline means "more here": DottedDetail draws it, and
      // TextMark for a mark on a document's text.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/dotted-detail-owner.fixture.tsx",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "packages/ui/src/components/dotted-detail.tsx",
        "packages/ui/src/components/dotted-detail.native.tsx",
        "packages/ui/src/review/text-mark.tsx",
      ],
      rules: {
        "dotted-detail-owner/dotted-detail-owner": "error",
      },
    },
    {
      // A heading's size and weight come from Heading (@stll/ui/heading).
      // Documents, legal readers and email set their own text.
      files: [
        ...DESIGN_SYSTEM_CONSUMER_FILES,
        ".oxlint-plugins/__fixtures__/heading-owner.fixture.tsx",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        // The claim beside sign-in, set larger than any screen's title.
        "apps/web/src/routes/-auth-frame.pending.tsx",
        "apps/web/src/components/inspector/email-html-viewer.tsx",
        "apps/web/src/components/legal-reader/**",
        "apps/web/src/features/case-law/**",
        "apps/web/src/features/statutes/**",
        "packages/decision-reader/**",
        "packages/markdown-editor/**",
      ],
      rules: {
        "heading-owner/heading-owner": "error",
      },
    },
    {
      files: [
        "apps/web/src/components/inspector/**/*.tsx",
        "apps/web/src/**/*{inspector,side-panel}*.tsx",
        ".oxlint-plugins/__fixtures__/inspector-header-title.fixture.tsx",
      ],
      rules: {
        "inspector-header-title/inspector-header-title": "error",
      },
    },
    {
      // Icon-only actions need visible hover/focus affordance for sighted users;
      // aria-label alone is not discoverable. Decorative icons are ignored.
      files: [
        ...productUiComponentFiles.filter(
          (glob) => !glob.startsWith("packages/ui/"),
        ),
        ".oxlint-plugins/__fixtures__/icon-button-requires-tooltip.fixture.tsx",
      ],
      rules: {
        "icon-button-requires-tooltip/icon-button-requires-tooltip": "error",
      },
    },
    {
      // Tooltip content is not an accessible name: an icon-only control in a
      // Tooltip still needs its own aria-label.
      files: [
        ...productUiComponentFiles,
        ".oxlint-plugins/__fixtures__/icon-button-requires-tooltip.fixture.tsx",
      ],
      rules: {
        "icon-button-requires-tooltip/tooltip-is-not-a-name": "error",
      },
    },
    {
      files: [
        "apps/web/src/**/*.tsx",
        "packages/workspace-ui/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/semantic-controls.fixture.tsx",
      ],
      rules: {
        "semantic-controls/require-menu-anchor": "error",
        "semantic-controls/require-context-menu-target": "error",
        "semantic-controls/require-specific-icon-label": "error",
      },
    },
    {
      // Base UI positions and collision-tests the Positioner, and a Viewport
      // takes the popup out of normal flow for side top/left, so a
      // Viewport-bearing positioner must use the sizing pair owned by
      // packages/ui/src/lib/positioner-sizing.ts.
      files: [
        "packages/ui/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/require-in-flow-viewport-popup.fixture.tsx",
      ],
      rules: {
        "require-in-flow-viewport-popup/require-in-flow-viewport-popup":
          "error",
      },
    },
    {
      // The companion to the rule above: a tooltip wrapped around a disabled
      // Button never opens, because the button receives no hover or focus.
      // Button's own `tooltip` prop keeps it reachable while blocking
      // activation; an outer wrapper cannot.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-disabled-tooltip-trigger.fixture.tsx",
      ],
      rules: {
        "no-disabled-tooltip-trigger/no-disabled-tooltip-trigger": "error",
      },
    },
    {
      // A disabled Button must say why it cannot act (`disabledReason`).
      // Shared web Buttons show the reason on hover and focus.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/disabled-control-needs-reason.fixture.tsx",
      ],
      // Mirrors isExcludedSource for handwritten web TSX. Mobile and
      // platform-native files can use Buttons without this prop.
      excludeFiles: [
        "apps/mobile/**",
        "**/*.native.tsx",
        "**/e2e/**",
        "**/tests/**",
        "**/__tests__/**",
        "**/*.{gen,test,type-test,spec}.*",
        "**/*.{gen,test,type-test,spec}.*/**",
      ],
      rules: {
        "disabled-control-needs-reason/disabled-control-needs-reason": "error",
      },
    },
    {
      // A gap between overlapping shapes is cut (a mask, a line that stops
      // short), never painted in the page colour, which shows as a frame on
      // any other surface.
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      rules: {
        "no-painted-cutout/no-painted-cutout": "error",
      },
    },
    {
      // Button's size variants set fixed heights; wrapped labels can overflow
      // the row and overlap the next one. The wrap layout owns its height.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-button-whitespace-normal.fixture.tsx",
      ],
      rules: {
        "no-button-whitespace-normal/no-button-whitespace-normal": "error",
      },
    },
    {
      // A flex column or grid stretches a button across the card; a button
      // sizes to its label unless its author states the full width.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-stretched-button.fixture.tsx",
      ],
      rules: {
        "no-stretched-button/no-stretched-button": "error",
      },
    },
    {
      // Primitives that set a leading for their own type size keep it under a
      // caller's size (tailwind-merge 3.7.1); a caller that sets a size says
      // the line height with it.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/primitive-size-needs-leading.fixture.tsx",
      ],
      rules: {
        "primitive-size-needs-leading/primitive-size-needs-leading": "error",
      },
    },
    {
      // A dialog trigger mounted inside a menu item needs
      // `closeOnClick={false}` to survive the click, which means the menu
      // cannot close under the dialog it opens. Lift the dialog beside the
      // menu with its own `open` state instead.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-dialog-trigger-menu-item.fixture.tsx",
      ],
      rules: {
        "no-dialog-trigger-menu-item/no-dialog-trigger-menu-item": "error",
      },
    },
    {
      // Only a semantic ordered list may own a procedure, timeline, or
      // ranking number. Decorative labels imply an order that is not there.
      files: [
        "apps/landing/src/**/*.{ts,tsx}",
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-hand-built-step-marker.fixture.tsx",
      ],
      rules: {
        "no-hand-built-step-marker/no-hand-built-step-marker": "error",
      },
    },
    {
      files: [
        "apps/**/*.{jsx,tsx}",
        "packages/**/*.{jsx,tsx}",
        ".oxlint-plugins/__fixtures__/no-placeholder-stella-mark.fixture.tsx",
      ],
      rules: {
        "no-placeholder-stella-mark/no-placeholder-stella-mark": "error",
      },
    },
    {
      // Glyphs this design system never draws: scales of justice and gavels
      // (legal cliché; a court is a Landmark, a decision a FileText) and
      // robots (the AI is not a character; its actions use AiActionIcon).
      // Scoped to the surfaces a reader sees, so a script or a fixture
      // elsewhere is unaffected.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        "apps/landing/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-banned-glyph.fixture.tsx",
      ],
      rules: {
        "no-banned-glyph/no-banned-glyph": "error",
      },
    },
    {
      // One modal asks a reader for an account: `SignInDialog`, opened by the
      // account gate or the public shell's sign-in request. A module that
      // draws a modal and also reaches account entry is building a second.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "no-custom-account-modal/no-custom-account-modal": "error",
      },
    },
    {
      // A rendered file input paints untranslatable browser chrome, and each
      // hidden one re-implements the same ref, click and value-reset wiring.
      // `@stll/ui` owns the chooser (`openFilePicker`) and the labelled field
      // (`FileInput`). Landing keeps its own editor demo out of scope.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-file-input.fixture.tsx",
      ],
      rules: {
        "no-raw-file-input/no-raw-file-input": "error",
      },
    },
    {
      // A person is chosen through MemberCombobox, which searches members by
      // name and email as people type. A Select over members cannot be
      // searched, so a long list turns into scrolling.
      files: [
        "apps/web/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-person-select.fixture.tsx",
      ],
      rules: {
        "no-person-select/no-person-select": "error",
      },
    },
    {
      // Long option lists need typing-based search through the shared combobox.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/searchable-long-select.fixture.tsx",
      ],
      rules: {
        "searchable-long-select/searchable-long-select": "error",
      },
    },
    {
      // Words in running text are marked through `@stll/ui/text-mark`, so a
      // search hit, a reader's highlight and a verdict underline share one
      // shape and differ only in hue and line.
      files: [...productUiFiles],
      rules: {
        "no-ad-hoc-text-mark/no-ad-hoc-text-mark": "error",
      },
    },
    {
      // The owner and its test spell the mark out; the review badge's
      // `highlight` tone is a status colour, not a text mark.
      files: [
        "packages/ui/src/review/text-mark.tsx",
        "packages/ui/src/review/text-mark.test.ts",
        "packages/ui/src/review/review-status-badge.tsx",
      ],
      rules: {
        "no-ad-hoc-text-mark/no-ad-hoc-text-mark": "off",
      },
    },
    {
      // A run state (a chat waiting on the reader, a chat working) is drawn
      // by `RunStateMark` from `@stll/ui/run-state-mark`, on the web and the
      // phone alike; its shared table is the one place a state gets a look.
      files: [...productUiFiles, "apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "packages/ui/src/components/run-state-mark.tsx",
        "packages/ui/src/components/run-state-mark.native.tsx",
        "packages/ui/src/components/run-state-mark.shared.ts",
      ],
      rules: {
        "no-hand-drawn-run-state/no-hand-drawn-run-state": "error",
      },
    },
    {
      files: [
        "apps/web/src/components/chat/**/*.tsx",
        "apps/web/src/components/ai-elements/message-response.tsx",
        "apps/web/src/features/chat/components/proxy-chat-link.tsx",
        "apps/web/src/components/legal-reader/*chat*.tsx",
        "apps/web/src/components/ai-suggestions/file-chat-overlay*.tsx",
        "apps/web/src/components/ai-suggestions/file-viewer-with-ai*.tsx",
        "packages/chat/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-ad-hoc-chat-link.fixture.tsx",
      ],
      excludeFiles: [
        "**/*.test.tsx",
        // These are settings/navigation chrome, outside message content.
        "apps/web/src/components/chat/chat-model-options-menu.tsx",
        "apps/web/src/components/chat/chat-matter-picker.tsx",
      ],
      rules: {
        "no-ad-hoc-chat-link/no-ad-hoc-chat-link": "error",
      },
    },
    {
      // Keys on the chat stream and message paths are read off the wire
      // (event types, part types, tool names); `key in table` also matches
      // inherited names, so membership goes through the own-key helpers.
      files: [
        "packages/chat/src/**/*.{ts,tsx}",
        "apps/web/src/features/chat/**/*.{ts,tsx}",
        "apps/web/src/components/chat/**/*.{ts,tsx}",
        "apps/api/src/handlers/chat/**/*.{ts,tsx}",
        "apps/api/src/lib/chat/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-dynamic-key-in-operator.fixture.ts",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}"],
      rules: {
        "no-dynamic-key-in-operator/no-dynamic-key-in-operator": "error",
      },
    },
    {
      // Reader prose must choose manual word breaks; automated hyphenation
      // varies by browser and language. Model rationale keeps its own contract.
      files: [
        "packages/decision-reader/src/**/*.{ts,tsx}",
        "packages/ui/src/components/prose.tsx",
        "apps/web/src/components/references/decision-citation-chip.tsx",
        "apps/web/src/components/legal-reader/**/*.{ts,tsx}",
        "apps/web/src/features/statutes/**/*.{ts,tsx}",
        "apps/web/src/features/case-law/**/*.{ts,tsx}",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/ai-cell-source-card.tsx",
        ".oxlint-plugins/__fixtures__/no-auto-hyphenation-in-reader.fixture.tsx",
      ],
      excludeFiles: [
        "apps/web/src/features/case-law/research/question-cell.tsx",
      ],
      rules: {
        "no-auto-hyphenation-in-reader/no-auto-hyphenation-in-reader": "error",
      },
    },
    {
      // The reader's face is inherited from the reader root, which reader.css
      // sets from `--reader-body-font`. A font utility on one element inside
      // it mixes two faces in one document; chrome that is sans on purpose
      // says so with `reader-chrome`, quoted text outside the root with
      // `reader-body`.
      files: [
        "packages/decision-reader/src/**/*.tsx",
        "apps/web/src/components/legal-reader/**/*.tsx",
        "apps/web/src/features/case-law/components/case-viewer/**/*.tsx",
        "apps/web/src/features/statutes/components/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-font-utility-in-reader.fixture.tsx",
      ],
      rules: {
        "no-font-utility-in-reader/no-font-utility-in-reader": "error",
      },
    },
    {
      // Reader text is start-aligned by `reader-prose` in reader.css;
      // justification stretches word spaces around long unbreakable tokens.
      files: [
        "packages/decision-reader/src/**/*.tsx",
        "apps/web/src/components/legal-reader/**/*.tsx",
        "apps/web/src/features/case-law/**/*.tsx",
        "apps/web/src/features/statutes/**/*.tsx",
        "apps/landing/src/components/react/previews/CaseLawReaderPreview.tsx",
        ".oxlint-plugins/__fixtures__/no-justified-reader-text.fixture.tsx",
      ],
      excludeFiles: ["**/*.test.tsx"],
      rules: {
        "no-justified-reader-text/no-justified-reader-text": "error",
      },
    },
    {
      // A reader's controls bar floats over the top of its text: a jump lands
      // below it through `scrollReaderToBlock`, the rule's one owner.
      files: [
        "packages/decision-reader/src/**/*.{ts,tsx}",
        "apps/web/src/components/legal-reader/**/*.{ts,tsx}",
        "apps/web/src/features/case-law/**/*.{ts,tsx}",
        "apps/web/src/features/statutes/**/*.{ts,tsx}",
        "apps/web/src/routes/law/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-reader-scroll.fixture.ts",
      ],
      excludeFiles: [
        "**/*.test.{ts,tsx}",
        "packages/decision-reader/src/reader-landing.ts",
      ],
      rules: {
        "no-raw-reader-scroll/no-raw-reader-scroll": "error",
      },
    },
    {
      // Desktop windows start `sm` at zero so the design system's pointer
      // sizes apply in every window; a layout that follows the window's
      // width names that width instead (apps/desktop/src/mainview/index.css).
      files: ["apps/desktop/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}"],
      rules: {
        "no-sm-breakpoint-in-desktop/no-sm-breakpoint-in-desktop": "error",
      },
    },
    {
      // Setup screens offer a choice through the shared `ChoiceGroup` and
      // `ChoiceCard`; only their owner draws radios and choice cards.
      files: [
        "apps/desktop/src/onboarding/**/*.tsx",
        "apps/web/src/routes/onboarding/**/*.tsx",
      ],
      excludeFiles: ["**/*.test.tsx"],
      rules: {
        "no-hand-rolled-setup-choice/no-hand-rolled-setup-choice": "error",
      },
    },
    {
      // Every window that shows a voice draws the same dots; only their
      // owner draws them.
      files: ["apps/desktop/src/**/*.tsx"],
      excludeFiles: [
        "apps/desktop/src/dictation/DotScope.tsx",
        "**/*.test.tsx",
      ],
      rules: {
        "no-hand-drawn-voice/no-hand-drawn-voice": "error",
      },
    },
    {
      // Work a module leaves behind a committed write names what makes up for
      // its loss. Other detached work there has no write that owes it.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "detached-work-durable-source/detached-work-durable-source": [
          "error",
          { calls: "after-commit" },
        ],
      },
    },
    {
      // In a request handler that holds for all detached work, also
      // where the module that owns the repair starts it for the handlers.
      files: [
        "apps/api/src/handlers/**/*.ts",
        "apps/api/src/lib/document-processing-handoff.ts",
        "apps/api/src/lib/file-derivative-queue.ts",
        "apps/api/src/lib/search/index-chat.ts",
        "apps/api/src/lib/search/projection-repair-flush.ts",
        "apps/api/src/mcp/tool-freshness.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "detached-work-durable-source/detached-work-durable-source": [
          "error",
          { calls: "all" },
        ],
      },
    },
    {
      // A job gets past the rows that stay due.
      files: [
        "apps/api/src/lib/scheduler/tasks/**/*.ts",
        "apps/api/src/lib/**/*{sweep,reconcile,reconciliation,recovery,retention,cleanup,expiry,reaper,repair}*.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "due-rows-in-laps/due-rows-in-laps": "error",
      },
    },
    {
      // A job reads the cursor it stored through one owner.
      files: ["apps/api/src/lib/scheduler/**/*.ts"],
      excludeFiles: [
        "apps/api/src/lib/scheduler/due-row-walk.ts",
        "**/*.test.ts",
      ],
      rules: {
        "stored-cursor-owner/stored-cursor-owner": "error",
      },
    },
    {
      // `FlutedGlass` is the one coloured backdrop on every surface. Colour
      // pickers draw the spectrum they pick from.
      files: [
        "apps/desktop/src/**/*.{ts,tsx}",
        "apps/landing/src/**/*.{ts,tsx}",
        "apps/mobile/src/**/*.{ts,tsx}",
        "apps/outlook/src/**/*.{ts,tsx}",
        "apps/web/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
      ],
      excludeFiles: [
        // The sign-in sky, whose colours the web's `data-sky` rules own.
        "apps/mobile/src/components/auth-backdrop-view.tsx",
        // The product pages' scenes still stand on a faint wash of their own.
        "apps/landing/src/components/react/previews/CliMcpPreview.tsx",
        // Third-party logos keep their owners' colours.
        "packages/ui/src/components/brand-icons.tsx",
        "packages/ui/src/components/fluted-glass.shared.ts",
        "packages/ui/src/components/fluted-glass.tsx",
        "packages/ui/src/components/color-picker.tsx",
        "**/*.test.{ts,tsx}",
      ],
      rules: {
        "no-coloured-gradient/no-coloured-gradient": "error",
      },
    },
    {
      // `type="search"` is the whole contract: the @stll/ui Input draws the
      // search icon and reserves its inline-start space. A caller that adds a
      // second icon or its own leading padding doubles the glyph and shifts
      // the placeholder.
      files: [
        "apps/web/src/**/*.tsx",
        "packages/workspace-ui/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-decorated-search-input.fixture.tsx",
      ],
      rules: {
        "no-decorated-search-input/no-decorated-search-input": "error",
      },
    },
    {
      // A heading is one typographic statement. A differently styled fragment
      // must communicate interaction or independently documented meaning.
      files: [
        "apps/landing/src/**/*.tsx",
        "apps/web/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-decorative-heading-accent.fixture.tsx",
      ],
      rules: {
        "no-decorative-heading-accent/no-decorative-heading-accent": "error",
      },
    },
    {
      // @stll/ui renders in every shipped language: the text a primitive
      // announces comes from a required label prop the consumer translates.
      // Fixtures and tests stand in for that consumer.
      files: [
        "packages/ui/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-literal-aria-label.fixture.tsx",
      ],
      excludeFiles: [
        "packages/ui/src/**/fixtures/**",
        "packages/ui/src/**/*.{test,spec}.{ts,tsx}",
        "packages/ui/src/testing/**",
      ],
      rules: {
        "no-literal-aria-label/no-literal-aria-label": "error",
      },
    },
    {
      // A dialog's action row is a full-bleed band the footer primitive owns.
      // A hand-rolled div sits inside the panel padding and renders inset,
      // without the border or the narrow-viewport stacking.
      files: [
        "apps/web/src/**/*.tsx",
        "packages/workspace-ui/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/dialog-footer-owns-actions.fixture.tsx",
      ],
      rules: {
        "dialog-footer-owns-actions/dialog-footer-owns-actions": "error",
      },
    },
    {
      // Base UI's Field parts read a context only `Field` provides. A part
      // mounted without that root throws while rendering, so the route goes
      // down with the control.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/field-parts-inside-field.fixture.tsx",
      ],
      rules: {
        "field-parts-inside-field/field-parts-inside-field": "error",
      },
    },
    {
      // A failing polled assertion on a DOM node formats the whole happy-dom
      // graph and blocks the event loop for seconds on every poll.
      files: [
        "apps/*/src/**/*.test.{ts,tsx}",
        "packages/*/src/**/*.test.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-dom-node-poll-assertion.fixture.tsx",
      ],
      rules: {
        "no-dom-node-poll-assertion/no-dom-node-poll-assertion": "error",
      },
    },
    {
      // A page shows a state before its passive effects have run, so what an
      // effect writes is read in a wait.
      files: [
        "apps/*/src/**/*.test.{ts,tsx}",
        "packages/*/src/**/*.test.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-early-effect-read.fixture.tsx",
      ],
      rules: {
        "no-early-effect-read/no-early-effect-read": "error",
      },
    },
    {
      // Whether a control is off has two forms on the page and one owner in
      // tests, apps/web/src/__fixtures__/disabled-control.ts.
      files: [
        "apps/web/src/**/*.test.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/control-state-owner.fixture.ts",
      ],
      rules: {
        "control-state-owner/control-state-owner": "error",
      },
    },
    {
      // What a review status means as the shared decision has one owner,
      // REVIEW_STATUS_DECISION in @stll/api-contract/review-decision.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/review-decision-map-owner.fixture.ts",
      ],
      rules: {
        "review-decision-map-owner/review-decision-map-owner": "error",
      },
    },
    {
      // A text mark is prose; a Button is one atomic box that would lift a
      // mark crossing a line out of the paragraph's reading order. Clickable
      // prose is ButtonTextRun.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/text-mark-not-in-button.fixture.tsx",
      ],
      rules: {
        "text-mark-not-in-button/text-mark-not-in-button": "error",
      },
    },
    {
      // `react/jsx-key` owns missing and array-produced keys, but does not
      // compare explicit keys on static siblings. Equal sibling identities
      // make React reconciliation ambiguous across navigation and refreshes.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-duplicate-jsx-sibling-key.fixture.tsx",
      ],
      rules: {
        "no-duplicate-jsx-sibling-key/no-duplicate-jsx-sibling-key": "error",
      },
    },
    {
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/require-lazy-part.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: { "require-lazy-part/require-lazy-part": "error" },
    },
    {
      // React mounts a Suspense boundary's content in place of its fallback,
      // so a lazy chunk mounted around content already on screen (a reader,
      // a viewer) replaces it, DOM node, scroll position and focus included.
      // Lazy chunks mount beside the content they add to.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-lazy-wrapped-content.fixture.tsx",
      ],
      rules: {
        "no-lazy-wrapped-content/no-lazy-wrapped-content": "error",
      },
    },
    {
      // `Omit<Props, "k">` narrows what a caller may write, not what a value
      // can carry: a wider props object stays assignable and the rest object
      // keeps every runtime key, so `{...props}` re-applies the omitted key
      // unless the component pins it after the last spread.
      files: [
        "apps/*/src/**/*.tsx",
        "packages/*/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-omitted-prop-respread.fixture.tsx",
      ],
      rules: {
        "no-omitted-prop-respread/no-omitted-prop-respread": "error",
      },
    },
    {
      // A nested callback naming its parameter `props` is the accepted case
      // this fixture pins: the shadowed binding must not be charged to the
      // enclosing component's omission. The shadowing is the test.
      files: [
        ".oxlint-plugins/__fixtures__/no-omitted-prop-respread.fixture.tsx",
      ],
      rules: {
        "no-shadow": "off",
      },
    },
    {
      files: [...productUiFiles],
      rules: {
        "no-ambient-hotkey-format/no-ambient-hotkey-format": "error",
      },
    },
    {
      // The find shortcut has one listener, in `@/lib/find-owner`. A surface
      // that recognises the press itself races that listener and lets Folio's
      // unscoped document handler open a second find bar on top.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "no-ad-hoc-find-shortcut/no-ad-hoc-find-shortcut": "error",
      },
    },
    {
      // Which character a keystroke typed is decided by `typedCharacter` in
      // `@stll/ui/typed-character`; hand-rolled Alt checks drop text typed
      // with Option on macOS layouts or AltGr on Windows.
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      rules: {
        "no-hand-rolled-typed-character/no-hand-rolled-typed-character":
          "error",
      },
    },
    {
      // Locale-aware number/date formatting. Folio is excluded: its
      // document surface stays LTR-based and formats with its own
      // resolved locales rather than the UI numbering preference.
      files: [
        ...productUiFiles,
        ".oxlint-plugins/__fixtures__/no-raw-locale-format.fixture.ts",
      ],
      rules: {
        "no-raw-locale-format/no-raw-locale-format": "error",
      },
    },
    {
      // Temporal owns application clock and calendar logic. Legacy Date stays
      // available as a single-value adapter for database, protocol, and vendor
      // APIs; the syntax rule cannot prove arbitrary object properties are
      // Dates, so it follows only globals, stable aliases, typed parameters,
      // local constructor aliases, and immediately constructed Dates.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/prefer-temporal.fixture.ts",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "apps/api/src/tests/**",
      ],
      rules: {
        "prefer-temporal/prefer-temporal": "error",
      },
    },
    {
      // Date/timezone footguns: date-only `new Date("...")` (UTC-midnight
      // shift) and raw day-length ms arithmetic (DST-unsafe). Use
      // parsePlainDate/addDays and DAY_IN_MS from `@stll/time`.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/web/src/**/*.{ts,tsx}",
        "apps/legal-atlas-runner/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-date-parsing.fixture.ts",
      ],
      rules: {
        "no-raw-date-parsing/no-raw-date-parsing": "error",
      },
    },
    {
      // Tests construct fixture instants from literals deterministically and
      // deliberately demonstrate the footguns (e.g. the dates.test.ts DST
      // assertions), so the date-parsing rule stays out of them.
      files: [
        "apps/api/src/**/*.{test,spec}.{ts,tsx}",
        "apps/web/src/**/*.{test,spec}.{ts,tsx}",
        "apps/legal-atlas-runner/src/**/*.{test,spec}.{ts,tsx}",
        "packages/*/src/**/*.{test,spec}.{ts,tsx}",
        "apps/api/src/**/__tests__/**",
        "apps/api/src/tests/**",
      ],
      rules: {
        "no-raw-date-parsing/no-raw-date-parsing": "off",
      },
    },
    {
      // Bidirectional: the shared <Input>/<Textarea> own field direction, so a
      // literal dir="auto" is forbidden (it strands the caret left when empty);
      // numeric inputs must be explicitly dir="ltr".
      files: [
        ...productUiComponentFiles,
        ".oxlint-plugins/__fixtures__/no-input-dir-auto.fixture.tsx",
      ],
      rules: {
        "no-input-dir-auto/no-input-dir-auto": "error",
      },
    },
    {
      // Bidirectional: rendering a user-provided name needs `dir` so it
      // isn't reordered under RTL. packages/chat stays out: its one named
      // value is a catalogue model name inside a native `<option>`, whose
      // text-only content cannot take the wrapper.
      files: [
        ...productUiComponentFiles.filter(
          (glob) => !glob.startsWith("packages/chat/"),
        ),
        ".oxlint-plugins/__fixtures__/require-dir-on-rendered-name.fixture.tsx",
      ],
      rules: {
        "require-dir-on-rendered-name/require-dir-on-rendered-name": "error",
      },
    },
    {
      files: productUiComponentFiles,
      rules: {
        "form-control-name/form-control-name": "error",
      },
    },
    {
      files: [
        ...productUiComponentFiles,
        ".oxlint-plugins/__fixtures__/ui-accessibility.fixture.tsx",
      ],
      rules: {
        "ui-accessibility/reveal-on-focus": "error",
        "ui-accessibility/visible-focus": "error",
        "ui-accessibility/aria-label-needs-role": "error",
      },
    },
    {
      // Numbers must go through the locale formatter so digits localize.
      files: [
        ...productUiComponentFiles,
        ".oxlint-plugins/__fixtures__/no-unformatted-number.fixture.tsx",
      ],
      rules: {
        "no-unformatted-number/no-unformatted-number": "error",
      },
    },
    {
      // How many minor units make a major one is a property of the currency,
      // so a literal 100 is only right for the currencies that happen to have
      // two. Every app and package that touches an amount goes through the
      // conversion helpers in `@stll/money` instead.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-literal-minor-unit-scale.fixture.ts",
      ],
      rules: {
        "no-literal-minor-unit-scale/no-literal-minor-unit-scale": "error",
      },
    },
    {
      // The document limit is declared once in the API contract. A byte count
      // equal to it anywhere else is a hand copy that stops agreeing when the
      // limit moves; every app and package imports the constant instead.
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      rules: {
        "no-literal-document-byte-limit/no-literal-document-byte-limit":
          "error",
      },
    },
    {
      // A MIME type has one name, its `*_MIME_TYPE` constant in
      // `@stll/api-contract/mime-types`; a `*_MIME` name is the competing
      // form. Changed lines only until its rollout in scripts/guard-rollouts
      // ends.
      files: MIME_TYPE_GUARD_FILES,
      rules: {
        "mime-type-owner/mime-type-suffix": "error",
      },
    },
    {
      // A local copy of an owner value is the other competing form. Published
      // packages (no `private: true`) cannot depend on the private contract,
      // so they are exempt here and from the `raw-mime-type-literals` ratchet
      // alike (scripts/published-packages.ts). Changed lines only until its
      // rollout in scripts/guard-rollouts ends.
      files: MIME_TYPE_GUARD_FILES,
      excludeFiles: PUBLISHED_PACKAGE_DIRS.map((dir) => `${dir}/**`),
      rules: {
        "mime-type-owner/no-local-mime-type": "error",
      },
    },
    {
      files: [
        "packages/ui/src/components/separator.tsx",
        "packages/ui/src/inspector/dock.tsx",
      ],
      rules: {
        // These window splitters handle arrow keys and must be focusable.
        "jsx-a11y/no-noninteractive-tabindex": [
          "error",
          { roles: ["tabpanel", "separator"] },
        ],
      },
    },
    {
      files: ["packages/ui/src/**/*.{ts,tsx}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              uiPragmaticDragAdapterImport,
            ],
            patterns: [
              ...uiStandaloneImports,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: UI_TEST_FILES,
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              uiPragmaticDragAdapterImport,
            ],
            patterns: [
              ...uiTestStandaloneImports,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      // The kanban package's drag-and-drop owner: the one module that may
      // call the adapter's `draggable`/`dropTargetForElements` directly. The
      // rest of the package's import restrictions still apply.
      files: ["packages/ui/src/kanban/drag-interactions.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
            ],
            patterns: [
              ...uiStandaloneImports,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      // The package's convenience entry, and the one file that has to be a
      // barrel: `exports["."]` needs a module, and a published package with no
      // root export is one nobody can import by name. The per-module subpaths
      // are the tree-shakeable path and are what in-repo code uses;
      // `sideEffects: false` plus one output module per source module keeps a
      // bundler from paying for re-exports it does not touch.
      files: ["packages/ui/src/index.ts"],
      rules: { "oxc/no-barrel-file": "off" },
    },
    {
      files: ["packages/workspace-ui/src/**/*.{ts,tsx}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              workspaceUiUseIntlFormattingImport,
            ],
          },
        ],
      },
    },
    {
      files: ["packages/ui/src/effects/**"],
      rules: {
        // These generic wrappers intentionally accept opaque callbacks and
        // dependency arrays. Their call sites own dependency correctness, so
        // the compiler cannot analyze them as ordinary component hooks.
        ...reactCompilerRulesOff,
        // They forward the caller's dependency array verbatim; exhaustive-deps
        // checks every call site instead (`additionalHooks`).
        "react/exhaustive-deps": "off",
      },
    },
    {
      // The React Compiler memoizes every function it compiles. A file holding
      // a function it skips keeps its manual memoization until the bailout is
      // fixed; `scripts/rc-bailouts.ts --check` guards those functions.
      files: ["apps/web/src/**/*.{ts,tsx}", "apps/desktop/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "apps/web/src/**/*.{test,spec}.{ts,tsx}",
        ...new Set(
          Object.keys(reactCompilerBailouts).map((key) =>
            key.slice(0, key.indexOf("::")),
          ),
        ),
      ],
      rules: { "no-manual-memo/no-manual-memo": "error" },
    },
    // A function the compiler bails out of memoizes nothing, so a context
    // value built in it is new on every render. Each file with a bailout gets
    // the check inside the functions the baseline lists.
    ...[...reactCompilerBailoutFunctions].map(
      ([file, functions]): LintScope => ({
        files: [file],
        rules: {
          "no-constructed-context-value/no-constructed-context-value": [
            "error",
            { functions },
          ],
        },
      }),
    ),
    {
      // Sources that render uncompiled somewhere they ship: the landing,
      // Outlook and playground apps, and the shared packages, which also
      // render there and in their own tests. Their context values must keep
      // their identity by hand.
      files: [
        "packages/*/src/**/*.tsx",
        "apps/landing/src/**/*.tsx",
        "apps/outlook/src/**/*.tsx",
        "apps/playground/src/**/*.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.tsx", "**/__tests__/**"],
      rules: {
        "no-constructed-context-value/no-constructed-context-value": "error",
      },
    },
    {
      files: [...PRODUCT_FRONTEND_FILES],
      rules: {
        "require-cn-for-classname-composition/require-cn-for-classname-composition":
          "error",
        // Direct useEffect is banned; route external-system sync through
        // useMountEffect / useExternalSyncEffect. See /conventions-use-effect.
        // The wrapper module is the owner row in restricted-import.ts.
        "no-raw-use-effect/no-raw-use-effect": "error",
        // Unsaved-work guards go through useUnsavedWork so the stale-client
        // refresh can see them.
        "no-direct-unsaved-work-guard/no-direct-unsaved-work-guard": [
          "error",
          {
            allowedFiles: [
              "apps/web/src/hooks/use-unsaved-work.ts",
              // The owner's part on the boot path.
              "apps/web/src/hooks/asked-on-close.ts",
              // Guards nothing: it hears whether the browser asked, on the
              // boot path, which leaves the guard itself out.
              "apps/web/src/lib/account/document-load.ts",
            ],
          },
        ],
        // A `PermissionGrant` proves the caller may read; it does not change
        // what the read returns, so it is no part of a query's key.
        "@tanstack/query/exhaustive-deps": [
          "error",
          {
            allowlist: {
              types: [
                "PermissionGrant",
                "BillingReadGrant",
                "InvoicePrefillGrant",
                "RateCardReadGrant",
              ],
            },
          },
        ],
        "@tanstack/query/infinite-query-property-order": "error",
        "@tanstack/query/mutation-property-order": "error",
        "@tanstack/query/no-rest-destructuring": "error",
        "@tanstack/query/no-unstable-deps": "error",
        "@tanstack/query/stable-query-client": "error",
        "require-query-signal/require-query-signal": "error",
        "no-ref-mirror/no-ref-mirror": [
          "error",
          {
            // Existing render-body ref mirrors. Keep the rule as a ratchet:
            // new files cannot add this pattern, while these legacy files are
            // kept only when the mutable ref is not an effect-callback shim.
            allowedFiles: [
              {
                path: "apps/web/src/components/inspector/versions-facet.tsx",
                reason:
                  "Older-version paging updates the seeded query identity during render so in-flight page responses can be discarded before the passive-effect window; useEffectEvent would not protect this async race.",
              },
              {
                path: "apps/web/src/features/chat/hooks/use-chat-session.ts",
                reason:
                  "Older-message paging updates the seeded Chat identity during render so stale in-flight page responses are discarded across thread switches and same-thread refetches.",
              },
              {
                path: "apps/web/src/components/templates/template-form.tsx",
                reason:
                  "Form refs bridge synchronous onChange/onBlur ordering before React commits, so validation reads the latest field values and touched state inside ordinary event handlers.",
              },
            ],
          },
        ],
        // A Zustand selector returning a fresh object/array literal fails
        // Object.is every render; under Zustand v5 that can loop into
        // "Maximum update depth exceeded". Wrap the selector in useShallow.
        "require-use-shallow/require-use-shallow": "error",
        // A useSyncExternalStore snapshot that never stabilizes trips
        // React's getSnapshot-cache warning and can loop the same way.
        "require-stable-snapshot/require-stable-snapshot": "error",
        // `useEditor` options rebuilt per render make the react binding
        // re-apply editor view props on every render; on per-keystroke
        // re-render surfaces that churn can interleave with ProseMirror's
        // DOMObserver and loop into "Maximum update depth exceeded".
        "require-stable-editor-options/require-stable-editor-options": "error",
        // `drawColumnPart` calls a column's cell and header; a component
        // given by name would run its hooks inside the row.
        "no-component-as-column-part/no-component-as-column-part": "error",
        "no-raw-api-url/no-direct-api-env": "error",
        "no-raw-api-url/no-raw-api-url": "error",
        "no-raw-api-url/no-api-media-url": "error",
        // Catch raw JSX copy across product UI. Use narrow disables only for
        // non-user-facing literals such as technical fixtures or brand marks.
        "no-untranslated-jsx-literal/no-untranslated-jsx-literal": [
          "error",
          { allowedText: ["Anthropic", "Google AI", "OpenAI"] },
        ],
        "require-router-select/require-router-select": "error",
        "no-optional-mutation-command/no-optional-mutation-command": "error",
        "no-discarded-toast-error/no-discarded-toast-error": "error",
        "no-direct-error-toast/no-direct-error-toast": "error",
        "no-rendered-error-translation/no-rendered-error-translation": "error",
        "no-raw-router-invalidation/no-raw-router-invalidation": "error",
        "require-identity-visual/require-identity-visual": "error",
        "require-matter-affordance/require-matter-affordance": "error",
        "require-matter-option-label/require-matter-option-label": "error",
        "security-guards/no-unsanitized-href": "error",
        "stella-toast/stella-toast": "error",
      },
    },
    {
      // Raw useEffect, banned in the product frontend, is banned on every
      // other React surface too: effects go through the sanctioned wrappers in
      // @stll/ui/effects. Tests drive React directly and stay outside it.
      files: [...REACT_SURFACE_FILES_BEYOND_PRODUCT],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/fixtures/**",
        "**/*.fixture.{ts,tsx}",
      ],
      rules: {
        "no-raw-use-effect/no-raw-use-effect": "error",
      },
    },
    {
      // The render-loop rules the product frontend holds, on every other React
      // surface: a fresh Zustand selector result, an unstable external-store
      // snapshot and a ref mirrored during render loop the same way there.
      files: [...REACT_SURFACE_FILES_BEYOND_PRODUCT],
      rules: {
        "no-ref-mirror/no-ref-mirror": "error",
        "require-use-shallow/require-use-shallow": "error",
        "require-stable-snapshot/require-stable-snapshot": "error",
      },
    },
    {
      // Layout and insertion effects go through the wrappers in
      // packages/ui/src/effects (the owner row in restricted-import.ts) on
      // every React surface. Tests drive React directly and stay out.
      files: [...PRODUCT_FRONTEND_FILES, ...REACT_SURFACE_FILES_BEYOND_PRODUCT],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/fixtures/**",
      ],
      rules: {
        "no-raw-use-layout-effect/no-raw-use-layout-effect": "error",
      },
    },
    {
      files: [...PRODUCT_FRONTEND_FILES, "apps/desktop/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "tooltip-provider-owner/tooltip-provider-owner": "error",
      },
    },
    {
      // Every Copy goes through @/components/copy-control, which writes the
      // clipboard, holds the one native copy listener and confirms a Copy
      // when the clipboard holds what it copies. The sanctioned owners are
      // listed in the rule; a test fires synthetic events.
      files: [
        ...PRODUCT_FRONTEND_FILES,
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/chat/src/**/*.{ts,tsx}",
        "packages/decision-reader/src/**/*.{ts,tsx}",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "copy-feedback-owner/copy-feedback-owner": "error",
        "copy-feedback-owner/no-raw-copy-listener": "error",
        "copy-feedback-owner/no-raw-clipboard-write": "error",
      },
    },
    {
      // Sources the React Compiler compiles: the web, desktop and MCP app
      // bundles with the workspace packages they import, and the Expo app.
      // The compiler skips a `use*` function that calls no hook.
      files: [
        ...PRODUCT_FRONTEND_FILES,
        "packages/*/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        "apps/mobile/src/**/*.{ts,tsx}",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        // The compiler's own exclusion (REACT_COMPILER_EXCLUDE).
        "packages/ui/src/effects/**",
      ],
      rules: {
        "no-hookless-use-function/no-hookless-use-function": "error",
      },
    },
    {
      // Product sources are clean; tests and scripts follow the dated
      // changed-lines rollout in scripts/guard-rollouts.
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/test-support/**",
        "**/tests/**",
        "**/e2e/**",
      ],
      rules: {
        "one-statement-time-per-row-write/one-statement-time-per-row-write":
          "error",
        "no-optional-chain-null-compare/no-optional-chain-null-compare":
          "error",
        "no-optional-chain-null-compare/no-optional-chain-absent-match":
          "error",
      },
    },
    {
      // On React Native the global Response and Request are the whatwg-fetch
      // polyfill, which reads a stream body as "[object ReadableStream]".
      // Tests stub fetch with real responses and stay out of scope.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec,tear}.{ts,tsx}",
        "**/__tests__/**",
        "**/test-support/**",
      ],
      rules: {
        "no-constructed-fetch-object/no-constructed-fetch-object": "error",
      },
    },
    {
      // Only WindowOverlay reaches the window layer above the native stack;
      // the owner row is in restricted-import.ts.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      rules: {
        "mobile-window-overlay-owner/mobile-window-overlay-owner": "error",
      },
    },
    {
      // A failed load is never a dead end.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-load-failure-needs-retry/mobile-load-failure-needs-retry":
          "error",
      },
    },
    {
      // Only useBarInsets reads the header's height.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-bar-insets-owner/mobile-bar-insets-owner": "error",
      },
    },
    {
      // FileName alone draws a file's name, so it never breaks in its extension.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-file-name-owner/mobile-file-name-owner": "error",
      },
    },
    {
      // EmptyCard takes a page's room, so a section with nothing uses EmptySection.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-empty-section/mobile-empty-section": "error",
      },
    },
    {
      // Only linked-screen-header sets the buttons that iOS alone draws.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-header-items-owner/mobile-header-items-owner": "error",
      },
    },
    {
      // Text sized to fit a shape does not scale with the reader's text size
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-sized-text-fixed/mobile-sized-text-fixed": "error",
      },
    },
    {
      // A chevron's meaning is named once, in direction-icons
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/test-support/**"],
      rules: {
        "mobile-chevron-owner/mobile-chevron-owner": "error",
      },
    },
    {
      // The navigator alone says which screens have a header.
      files: ["apps/mobile/src/**/*.{ts,tsx}"],
      rules: {
        "mobile-header-shown-owner/mobile-header-shown-owner": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      // The UI-language owner: the one web module that reads use-intl's
      // useLocale. Every other apps/web import restriction still applies.
      files: ["apps/web/src/i18n/message-locale.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      // The modules that read the member's standing and issue its grants. Every
      // other apps/web import restriction still applies.
      files: [
        "apps/web/src/hooks/use-permission-grant.ts",
        "apps/web/src/lib/auth-queries.ts",
        "apps/web/src/lib/organization/permissions/permission-grant.test-fixtures.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: ["packages/mcp-apps/src/**/*.tsx"],
      excludeFiles: ["**/*.test.tsx"],
      rules: {
        "no-untranslated-jsx-literal/no-untranslated-jsx-literal": [
          "error",
          { allowedText: ["stella"] },
        ],
      },
    },
    {
      // Web element registrations share one owner and conflict registry.
      files: ["apps/web/src/lib/drag-and-drop/element-registration.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: [
        "apps/web/src/routes/dev/**/*.{ts,tsx}",
        "apps/web/src/components/dev/**/*.{ts,tsx}",
        "apps/web/src/components/dev-sidebar-group.tsx",
        // Dev-only onboarding stays English and out of the production catalog.
        "apps/web/src/routes/auth/-components/dev-quick-start-button.tsx",
      ],
      rules: {
        "no-untranslated-jsx-literal/no-untranslated-jsx-literal": "off",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-matter-affordance.fixture.tsx",
      ],
      rules: {
        "require-matter-affordance/require-matter-affordance": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-identity-visual.fixture.tsx",
      ],
      rules: {
        "require-identity-visual/require-identity-visual": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-matter-option-label.fixture.tsx",
      ],
      rules: {
        "require-matter-option-label/require-matter-option-label": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-workspace-field-value-drift.fixture.tsx",
      ],
      rules: {
        "no-workspace-field-value-drift/no-workspace-field-value-drift":
          "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/require-query-limit.fixture.ts"],
      rules: {
        "require-query-limit/require-query-limit": "error",
      },
    },
    {
      files: [".oxlint-plugins/__fixtures__/require-search-scope.fixture.ts"],
      rules: {
        "require-search-scope/require-search-scope": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-unguarded-case-law-replay-write.fixture.ts",
      ],
      rules: {
        "no-unguarded-case-law-replay-write/no-unguarded-case-law-replay-write":
          "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-api-env-in-public-reader.fixture.ts",
      ],
      rules: {
        "no-api-env-in-public-reader/no-api-env-in-public-reader": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/public-law-document-window.fixture.ts",
      ],
      rules: {
        "public-law-document-window/public-law-document-window": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-direct-ingestion-checkpoint-write.fixture.ts",
      ],
      rules: {
        "no-direct-ingestion-checkpoint-write/no-direct-ingestion-checkpoint-write":
          "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-bare-case-law-source-ingestion-lease.fixture.ts",
      ],
      rules: {
        "no-bare-case-law-source-ingestion-lease/no-bare-case-law-source-ingestion-lease":
          "error",
      },
    },
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/adapters/**/*.ts",
        "packages/case-law-adapters/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-swallowed-item-error.fixture*.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: { "no-swallowed-item-error/no-swallowed-item-error": "error" },
    },
    {
      // A failed read must not come back as an empty value.
      files: ["apps/api/src/**/*.ts", "packages/*/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/{test,tests,__tests__,__fixtures__}/**",
      ],
      rules: { "no-failure-as-empty/no-failure-as-empty": "error" },
    },
    {
      files: [
        "{apps,packages,scripts}/**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
        "{apps,packages,scripts}/**/{tests,__tests__}/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
        ".oxlint-plugins/__fixtures__/no-swallowed-item-error.fixture.test.ts",
      ],
      rules: { "no-swallowed-item-error/no-test-swallowed-error": "error" },
    },
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/parsers/**/*.ts",
        "apps/api/src/handlers/case-law/ingestion/adapters/**/*.ts",
        "packages/case-law-adapters/src/**/*.ts",
        "packages/case-law-parsers/src/**/*.ts",
        "apps/api/src/lib/legal-search/parsers/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-raw-parser-html.fixture.ts",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "**/__fixtures__/**",
        // This test support oracle checks retention independently of the
        // production HTML helpers; sharing their reads would make it vacuous.
        "apps/api/src/handlers/case-law/ingestion/parsers/courtlistener/test-oracle.ts",
      ],
      rules: { "no-raw-parser-html/no-raw-parser-html": "error" },
    },
    {
      // Word's hyphen codes and the non-breaking hyphen they read as are
      // spelled once, in @stll/legal-ast/word-hyphens, for every reader.
      files: [
        "packages/legal-ast/src/**/*.ts",
        "packages/case-law-parsers/src/**/*.ts",
        "packages/case-law-adapters/src/**/*.ts",
        "packages/case-law-ingestion-core/src/**/*.ts",
        "apps/api/src/handlers/case-law/**/*.ts",
        "apps/api/src/lib/legal-search/**/*.ts",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "**/*.fixtures.ts",
        "**/{__fixtures__,fixtures,__goldens__,__tests__}/**",
        // The owner.
        "packages/legal-ast/src/word-hyphens.ts",
        // The C0 range these strip or refuse, and the cell and row
        // separators of a table's anchor hash: the codes as controls, not
        // as hyphens.
        "packages/legal-ast/src/text-sanitize.ts",
        "packages/legal-ast/src/stable-block-anchors.ts",
        // Retention projections read the stored raw without any parser or
        // AST module (retention-source-independence), so they spell what
        // Word's forms print on their own.
        "apps/api/src/handlers/case-law/ingestion/retention/sources/**",
      ],
      rules: { "no-local-word-hyphens/no-local-word-hyphens": "error" },
    },
    {
      files: [".oxlint-plugins/__fixtures__/no-raw-parser-html.fixture.ts"],
      rules: { "no-raw-parser-html/no-raw-parser-html": "error" },
    },
    {
      files: [".oxlint-plugins/__fixtures__/no-identity-page-abort.fixture.ts"],
      rules: { "no-identity-page-abort/no-identity-page-abort": "error" },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-literal-decision-court.fixture.ts",
      ],
      rules: {
        "no-literal-decision-court/no-literal-decision-court": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-literal-derived-attribute.fixture.ts",
      ],
      rules: {
        "no-literal-derived-attribute/no-literal-derived-attribute": [
          "error",
          {
            attributes: [
              {
                name: "encrypted",
                detector: "apps/api/src/lib/files/detect-file-encryption.ts",
                within: [".oxlint-plugins/__fixtures__/"],
              },
            ],
          },
        ],
      },
    },
    {
      // A derived attribute (scripts/derived-attributes.ts) comes from its
      // detector: a literal written to it elsewhere records a guess.
      files: [
        ...new Set(DERIVED_ATTRIBUTES.flatMap(({ within }) => within)),
      ].map((tree) => `${tree}**/*.ts`),
      excludeFiles: [
        "**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "**/__tests__/**",
      ],
      rules: {
        "no-literal-derived-attribute/no-literal-derived-attribute": [
          "error",
          derivedAttributeRuleOptions,
        ],
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-raw-decision-text-fields.fixture.ts",
      ],
      rules: {
        "no-raw-decision-text-fields/no-raw-decision-text-fields": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-unowned-file-version-write.fixture.ts",
      ],
      rules: {
        "no-unowned-file-version-write/no-unowned-file-version-write": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-network-await-in-loop.fixture.ts",
      ],
      rules: {
        "no-network-await-in-loop/no-network-await-in-loop": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/no-network-in-transaction.fixture.ts",
      ],
      rules: {
        "no-network-in-transaction/no-network-in-transaction": "error",
      },
    },
    {
      // The locale-injecting wrapper around the UI date picker: the one web
      // module that has to import the primitive it wraps. Every other
      // apps/web import restriction still applies, so they are restated here.
      files: ["apps/web/src/components/date-picker-popover.tsx"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      // The citation chip owner, and the tests that render the decision chip
      // itself: the modules that import the chips it dispatches to. Every
      // other apps/web import restriction still applies, so they are restated
      // here.
      files: [
        "apps/web/src/components/references/citation-chip.tsx",
        "apps/web/src/components/references/decision-citation-chip.dom.test.tsx",
        "apps/web/src/components/legal-reader/annotations/selection-anchor-contract.dom.test.tsx",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      // AI suggestion surfaces are shared lazy components. They can render
      // while the router is activating a match, so user data must come from
      // AuthenticatedUserProvider rather than a route-match store.
      files: ["apps/web/src/components/ai-suggestions/**/*.{ts,tsx}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
              {
                name: "@tanstack/react-router",
                importNames: ["getRouteApi", "useRouteContext"],
                message:
                  "Shared AI suggestion components must read authenticated user data from '@/lib/authenticated-user-context', not an active route match.",
              },
            ],
            patterns: [
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: [
        "apps/web/src/routes/law/**/*.{ts,tsx}",
        "apps/web/src/features/case-law/**/*.{ts,tsx}",
      ],
      rules: {
        ...publicSsrAmbientStateRules,
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
            ],
            patterns: [
              {
                group: webProtectedRouteImportGroup,
                message:
                  "Public law routes and shared case-law modules must not import protected route code. Move public-safe code to '@/features/case-law' instead.",
              },
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: [
        "apps/web/src/app-providers.tsx",
        "apps/web/src/components/public-workspace-shell.tsx",
        "apps/web/src/components/sidebar.tsx",
        "apps/web/src/routes/__root.tsx",
        "apps/web/src/routes/knowledge/-public/**/*.{ts,tsx}",
        "apps/web/src/features/knowledge/public/tools/**/*.{ts,tsx}",
        "apps/web/src/routes/knowledge/tools_.*.{ts,tsx}",
      ],
      rules: {
        ...publicSsrAmbientStateRules,
      },
    },
    {
      files: ["apps/web/src/routes/law/**/*.{ts,tsx}"],
      rules: {
        "no-raw-public-law-seo/no-raw-public-law-seo": "error",
      },
    },
    {
      files: [
        "apps/web/src/routes/law/**/*.{ts,tsx}",
        "apps/web/src/features/case-law/components/case-viewer/decision-workspace.tsx",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
              ...[
                "@/lib/auth",
                "@/lib/auth-queries",
                "@/routes/-auth-context",
              ].map((name) => ({
                name,
                message:
                  "Keep session reads in member components so the public reader can render without an account.",
              })),
              {
                name: "@/lib/api",
                importNames: ["api"],
                message:
                  "Public law route files must use approved public case-law query modules instead of importing the API client directly.",
              },
            ],
            patterns: [
              {
                group: webProtectedRouteImportGroup,
                message:
                  "Public law routes and shared case-law modules must not import protected route code. Move public-safe code to '@/features/case-law' instead.",
              },
              {
                group: webLocalApiImportGroup,
                message: "Use '@/lib/api-contract' instead of '@/api/'.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: [
        // TanStack's literal-dot filenames: escape the brackets, which a glob
        // otherwise reads as a character class.
        "apps/web/src/routes/robots\\[.\\]txt.ts",
        "apps/web/src/routes/sitemap\\[.\\]xml.ts",
        "apps/web/src/routes/sitemaps/**/*.{ts,tsx}",
        "apps/web/src/lib/public-law-sitemap.ts",
        "apps/web/src/features/statutes/statute-sitemap.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              webPragmaticDragAdapterImport,
              ...webFolioAllLocalesImports,
              webPermissionGrantIssuerImport,
              webUseIntlFormatterImport,
              webFlexRenderImport,
              webUseIntlLocaleImport,
              {
                name: "@/routes/-auth-context",
                message:
                  "Public SEO endpoints must not load auth/session context.",
              },
              {
                name: "@/routes/-queries",
                importNames: ["sessionOptions", "roleOptions"],
                message:
                  "Public SEO endpoints must not import authenticated query options.",
              },
              {
                name: "@/lib/auth-client",
                message: "Public SEO endpoints must not import auth clients.",
              },
            ],
            patterns: [
              {
                group: webProtectedRouteImportGroup,
                message:
                  "Public SEO endpoints must not import protected route code.",
              },
              {
                group: webLocalApiImportGroup,
                message:
                  "Public SEO endpoints must use the public case-law API response, not web-local API internals.",
              },
              ...webCrossWorkspaceImports,
              webDatePickerImport,
              webCitationChipImport,
              pragmaticDragAdapterDeepImportBan,
            ],
          },
        ],
      },
    },
    {
      files: ["packages/ui/src/**/button.tsx"],
      rules: {
        "no-raw-colors/no-raw-colors": "off",
        "no-inline-style-colors/no-inline-style-colors": "off",
      },
    },
    {
      // Color picker presets and gradients are color data, not theme-dependent chrome.
      files: ["packages/ui/src/**/color-picker.tsx"],
      rules: {
        "no-inline-style-colors/no-inline-style-colors": "off",
        "no-raw-colors/no-raw-colors": "off",
      },
    },
    {
      files: [
        "apps/web/src/**/conversation.tsx",
        "packages/ui/src/**/toast.tsx",
        "packages/ui/src/**/tabs.tsx",
        "apps/web/src/**/kanban-column.tsx",
        "apps/web/src/**/workspace-table.tsx",
        "apps/web/src/**/workspace-table/**/*.tsx",
        "apps/web/src/**/template-preview.tsx",
        "apps/web/src/**/template-preview-view.tsx",
        "apps/web/src/**/page-citation.tsx",
      ],
      rules: { "no-physical-properties/no-physical-properties": "off" },
    },
    {
      files: ["apps/web/src/components/pdf/**"],
      rules: {
        "unicorn/prefer-dom-node-remove": "off",
        "unicorn/prefer-dom-node-append": "off",
        "unicorn/prefer-modern-dom-apis": "off",
      },
    },
    {
      files: [
        "apps/web/src/routes/_protected.settings/route.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/view/view-switcher.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar.tsx",
      ],
      rules: {
        "no-shared-suspense-query/no-shared-suspense-query": "error",
      },
    },
    {
      files: ["apps/web/src/**"],
      rules: {
        "no-raw-query-error-capture/no-raw-query-error-capture": "error",
        "query-data-requires-state/query-data-requires-state": "error",
      },
    },
    {
      // Persistent chrome that mounts on every route: defer cold-cache fetches
      // past mount via useChromeQuery so they cannot warn on a not-yet-mounted
      // fiber. See apps/web/src/hooks/use-chrome-query.ts.
      files: [
        "apps/web/src/routes/_protected.tsx",
        "apps/web/src/routes/-protected-app.tsx",
        "apps/web/src/components/app-sidebar.tsx",
        "apps/web/src/components/sidebar-user-menu.tsx",
        "apps/web/src/components/require-ai-key.tsx",
        "apps/web/src/components/chat-mention-providers.tsx",
        "apps/web/src/components/chat-editor-provider.tsx",
        "apps/web/src/components/api-version-mismatch-refresh.tsx",
        "apps/web/src/components/selfhost-update-banner.tsx",
        "apps/web/src/components/workspaces/create-matter-dialog.tsx",
      ],
      rules: {
        "no-bare-chrome-query/no-bare-chrome-query": "error",
      },
    },
    {
      // Chrome that outlives the route tree it reads from: the inspector keeps
      // the document editor mounted across navigation, and `/law/*` is a
      // top-level tree, so a strict `from: "/_protected"` read throws there.
      // See apps/web/src/lib/authenticated-user-context.tsx for the identity
      // read that survives navigation.
      //
      // The authenticated sidebar and user menu render in both `_protected`
      // and the top-level `/law` tree. Their create-matter flow does too, so
      // those modules must remain route-neutral. Add another component here
      // when it can be mounted while a different top-level tree is active.
      files: [
        "apps/web/src/components/docx/**/*.tsx",
        "apps/web/src/components/docx/**/*.ts",
        "apps/web/src/components/inspector/**/*.tsx",
        "apps/web/src/components/inspector/**/*.ts",
        "apps/web/src/components/ai-suggestions/**/*.tsx",
        "apps/web/src/components/ai-suggestions/**/*.ts",
        "apps/web/src/components/app-sidebar.tsx",
        "apps/web/src/components/contact-picker.tsx",
        "apps/web/src/components/sidebar-user-menu.tsx",
        "apps/web/src/components/workspaces/create-matter-dialog.tsx",
      ],
      rules: {
        "no-strict-route-read-in-chrome/no-strict-route-read-in-chrome":
          "error",
      },
    },
    {
      // Tabs can remain open while another route family is active. Context
      // belongs to shared providers, including for tabs owned outside inspector.
      files: [
        ".oxlint-plugins/__fixtures__/no-route-context-in-panel-tabs.fixture.tsx",
        ...GLOBALLY_MOUNTED_UI,
      ],
      rules: {
        "no-route-context-in-panel-tabs/no-route-context-in-panel-tabs":
          "error",
      },
    },
    {
      // Field value display must stay centralized in FieldValue /
      // EditableField. These surfaces own table/kanban/inspector shell
      // behavior, but must not reimplement per-field display branches.
      files: [
        "apps/web/src/components/inspector/entity-metadata-panel.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/table-column.tsx",
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-card.tsx",
      ],
      rules: {
        "no-workspace-field-value-drift/no-workspace-field-value-drift":
          "error",
      },
    },
    {
      files: [
        "apps/web/src/components/workspaces/field-value.tsx",
        ".oxlint-plugins/__fixtures__/no-workspace-field-value-drift.fixture.tsx",
      ],
      rules: {
        "no-workspace-field-value-drift/no-raw-field-value-bidi-text": "error",
      },
    },
    {
      files: ["apps/web/src/routes/**/*.{ts,tsx}"],
      rules: {
        "@tanstack/router/create-route-property-order": "error",
        "no-beforeload-redirect/no-beforeload-redirect": "error",
        "no-raw-route-query-client/no-raw-route-query-client": "error",
        "require-loader-prefetch/require-loader-prefetch": "error",
        "route-pending-component/route-pending-component": "error",
      },
    },
    {
      // A route's pending half ships in the entry chunk and renders before
      // any provider: its imports are closed (see the rule's policy file).
      files: ["apps/web/src/**/*.pending.tsx"],
      rules: {
        "route-pending-component/pending-module-imports": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.page.tsx"],
      rules: {
        "route-pending-component/page-module-shell": "error",
      },
    },
    {
      // Public, server-rendered law routes (isPublicSsrPath) must redirect
      // from beforeLoad so the server emits a real HTTP redirect for crawlers
      // and no-JS clients. The client-only blank-page race the rule guards
      // against does not apply to SSR routes.
      files: ["apps/web/src/routes/law/**/*.{ts,tsx}"],
      rules: {
        "no-beforeload-redirect/no-beforeload-redirect": "off",
      },
    },
    {
      files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
      rules: {
        "require-fetch-timeout/require-fetch-timeout": "error",
        "no-fetch-response-body-replacement/no-fetch-response-body-replacement":
          "error",
        "require-escape-like/require-escape-like": "error",
      },
    },
    {
      // The baseline counter reads the same scope.
      files: SQL_PERF_LINT_FILES,
      excludeFiles: SQL_PERF_LINT_EXCLUDES,
      rules: { "sql-perf/sql-perf": "error" },
    },
    {
      files: [".oxlint-plugins/__fixtures__/sql-perf.fixture.ts"],
      rules: { "sql-perf/sql-perf": "error" },
    },
    {
      files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
      rules: {
        "forbid-process-env-outside-env-ts/forbid-process-env-outside-env-ts": [
          "error",
          {
            // Operational tooling that runs as its own process, outside any
            // app env module: API maintenance scripts, the API test harness,
            // and the repository's dev tooling package.
            allowedDirectories: [
              "apps/api/src/scripts/",
              "apps/api/src/tests/",
              "packages/scripts/src/",
            ],
            allowedFiles: [
              // Side-effect-free schema modules are the API's environment
              // boundary. Runtime wrappers import them and instantiate env.
              "apps/api/src/env-base-schema.ts",
              // Content encryption validates only its key, so online repair
              // does not pull in unrelated worker S3 and Redis settings.
              "apps/api/src/env-aws.ts",
              "apps/api/src/env-content-encryption.ts",
              "apps/api/src/env-db-load-gate.ts",
              "apps/api/src/env-online-index.ts",
              "apps/api/src/env-db-timeouts.ts",
              // Log export and analytics settings only, so planners that
              // log stay importable without database or storage settings.
              "apps/api/src/env-telemetry.ts",
              "apps/api/src/env-public-corpus.ts",
              "apps/api/src/env-replay.ts",
              "apps/api/src/env-eu-completion.ts",
              "apps/api/src/env-parsed-input-state-backfill.ts",
              "apps/api/src/env-ingestion.ts",
              "apps/api/src/env-soft-law.ts",
              "apps/api/src/env-schema.ts",
              "apps/api/src/env-document-processing-worker.ts",
              "apps/api/src/env-file-derivative-worker.ts",
              "apps/api/src/env-converter.ts",
              "apps/api/src/db-url.ts",
              "packages/case-law-adapters/src/utils.ts",
              // Publisher pacing must distinguish deployed runtimes without
              // importing the eager Redis environment schema at module load.
              "apps/api/src/handlers/case-law/ingestion/adapters/publisher-request-gate.ts",
              "apps/api/src/handlers/health/routes.ts",
              "apps/api/src/server.ts",
              // The one reader of NODE_ENV and the local development opt-in.
              "packages/runtime-mode/src/index.ts",
              // The web server entrypoint reads its listen address from Bun's
              // environment before any app module loads; the web app's env
              // contract is the Vite build, not this process.
              "apps/web/src/runtime.ts",
              // The server entry's render bound is an operational setting of
              // the server process, read once when the entry loads.
              "apps/web/src/ssr-admission.server.ts",
              // dispatch.ts is imported transitively by the chat tool
              // catalogue from contexts that do not run full env
              // validation (workers, scripts, tests). Reading
              // EDGAR_USER_AGENT and COMPANIES_HOUSE_API_KEY directly
              // from process.env keeps the module side-effect-free at
              // import time; the env schema in apps/api/src/env.ts
              // still declares the variables so the API server
              // validates them on boot.
              "apps/api/src/lib/business-registries/dispatch.ts",
              "apps/api/src/lib/db/assert-migrations-applied.ts",
              // The extraction worker's one input besides its arguments: the
              // code page the API hands each run (its child env is PATH plus
              // the variables `subprocess.ts` declares).
              "apps/api/src/lib/files/zip-name-code-page.ts",
              "apps/api/src/lib/runtime-worker-path.ts",
              "apps/api/src/lib/s3.ts",
              "apps/api/src/lib/scheduler/runner.ts",
              "apps/api/src/lib/subprocess.ts",
              // Shared APP_VERSION resolution for routes.ts and posthog.ts
              // above; reads STELLA_VERSION/RAILWAY_GIT_COMMIT_SHA directly
              // rather than through env.ts so it stays side-effect-free at
              // import time, matching the two call sites it replaces.
              "apps/api/src/lib/version.ts",
              // Reads the stack URLs and credentials agent:drive hands it;
              // e2e infra has no app env module to route through.
              "apps/web/e2e/agent/drive.ts",
              "apps/web/e2e/helpers/api.ts",
              // Passes its own environment on to a program of the API, adding
              // the local development opt-in those programs require.
              "apps/web/e2e/helpers/api-script.ts",
              // Reads E2E_API_URL (same contract as helpers/api.ts) and the
              // E2E_NETWORK_BASELINE write/rewrite mode switch; e2e infra has
              // no app env module to route through.
              "apps/web/e2e/helpers/network.ts",
              // Reads the E2E_EXPECT_DEV_ROUTES dev/production runtime
              // switch so specs share one definition; e2e infra has no app
              // env module to route through.
              "apps/web/e2e/helpers/runtime-mode.ts",
              // Reads E2E_WEB_URL/E2E_API_URL (same contract as
              // helpers/api.ts) plus the MARKETING_CAPTURE and
              // MARKETING_THEME scene/theme switches; e2e infra has no app
              // env module to route through.
              "apps/web/e2e/marketing/record-product-story.ts",
              "apps/web/e2e/staging/global-setup.ts",
              // Test-only helper: reads PROPERTY_TEST_NUM_RUNS_FACTOR and CI
              // to tune fast-check at assert time. Never imported by runtime
              // code, so there is no app env module to route through.
              "packages/property-testing/src/index.ts",
              // Test-only fixture that records and restores the environment
              // keys a test writes; it owns those writes by design.
              "packages/test-state/src/test-state.ts",
            ],
          },
        ],
      },
    },
    {
      // NODE_ENV and the local development opt-in are read by the runtime
      // mode owner alone; everything else consumes the resolved mode.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "scripts/**/*.ts",
      ],
      rules: {
        "forbid-process-env-outside-env-ts/runtime-mode-keys": [
          "error",
          {
            allowedFiles: [
              // The API test and tooling harness opts its processes in.
              "apps/api/src/tests/setup-env.ts",
              // The environment doctor picks which mode's env files to layer.
              "scripts/env-tool.ts",
            ],
          },
        ],
      },
    },
    {
      // Configuration must be parsed before dev-runner starts any side effect.
      // The parser adapter is the only owner of process.argv and runner offset
      // environment reads; the orchestration module is guarded here.
      files: ["packages/scripts/src/dev-runner.ts"],
      rules: {
        "forbid-dev-runner-config-reads/forbid-dev-runner-config-reads":
          "error",
      },
    },
    {
      // Page content between the member's Chrome and a local coding agent
      // never leaves the computer: the transport has no network client.
      files: [
        "apps/extension/src/lib/desktop-link.ts",
        "packages/agent-engine/src/sidecar/browser/**/*.ts",
        "packages/browser-page/src/**/*.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "local-browser-no-network/local-browser-no-network": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "require-caller-feature-access/require-caller-feature-access": "error",
      },
    },
    {
      // Outside the API, apps and packages read their own env modules; a
      // deployment flag is never read off the raw process environment.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "apps/*/scripts/**/*.ts",
        "packages/*/src/**/*.{ts,tsx}",
        "packages/*/scripts/**/*.ts",
      ],
      rules: {
        "no-raw-deployment-feature-read/no-raw-deployment-feature-read": [
          "error",
          { processEnvOnly: true },
        ],
      },
    },
    {
      // Deployment feature flags are read through `isDeploymentFeatureEnabled`
      // so every surface shares one local-development policy per flag.
      files: ["apps/api/src/**/*.ts", "apps/api/scripts/**/*.ts"],
      rules: {
        "no-raw-deployment-feature-read/no-raw-deployment-feature-read": [
          "error",
          {
            allowedReads: [
              // Scheduled governed-workflow work follows the raw flag: local
              // development opens the work-obligation routes, not background
              // jobs that write obligations on a timer.
              {
                file: "apps/api/src/lib/scheduler/jobs.ts",
                flags: ["FEATURE_GOVERNED_WORKFLOW"],
              },
              {
                file: "apps/api/src/lib/scheduler/tasks/work-attention-scout.ts",
                flags: ["FEATURE_GOVERNED_WORKFLOW"],
              },
              {
                file: "apps/api/src/lib/scheduler/tasks/work-obligation-backfill.ts",
                flags: ["FEATURE_GOVERNED_WORKFLOW"],
              },
              // Unresolved: agent billing tools open FEATURE_USAGE in local
              // development while the usage routes and the hosted usage
              // provider follow the raw flag. Kept raw until one policy is
              // chosen; production reads the flag either way.
              {
                file: "apps/api/src/handlers/usage/routes.ts",
                flags: ["FEATURE_USAGE"],
              },
              {
                file: "apps/api/src/lib/hosted-usage-provider/config.ts",
                flags: ["FEATURE_USAGE"],
              },
            ],
          },
        ],
      },
    },
    {
      // fetch() without a timeout is allowed in throwaway / non-runtime
      // surfaces: sandbox playground, load tests, tooling scripts, build
      // configs, unit tests. Product runtime code (apps/api including its
      // src/scripts workers, apps/web, apps/collab, apps/desktop, packages/*)
      // keeps the guard on.
      files: [
        "apps/playground/**/*.{ts,tsx}",
        "apps/api/src/tests/**/*.ts",
        ...toolingScriptFiles,
        "**/*.test.{ts,tsx}",
        "**/*.config.{ts,tsx}",
      ],
      rules: { "require-fetch-timeout/require-fetch-timeout": "off" },
    },
    {
      // Every workspace mutation must leave an audit trail (SOC 2 /
      // ISO 27001). Handlers are held to the full rule; the block below
      // extends it to MCP and library code with a reasoned ledger. A handler
      // module registered in SYSTEM_AUDIT_MODULES is audited by its actor's
      // run, as in library code.
      files: ["apps/api/src/handlers/**/*.ts"],
      excludeFiles: ["apps/api/src/handlers/**/*.test.ts"],
      rules: {
        "require-audit-on-mutation/require-audit-on-mutation": [
          "error",
          { systemModules: SYSTEM_AUDIT_MODULES },
        ],
      },
    },
    {
      // The same rule over MCP tools and shared library code. Writes that
      // predate this scope are budgeted per owning function by the reasoned
      // ledger (scripts/audit-mutation-ledger.ts), which only shrinks; any
      // other unaudited write fails like it does in a handler. System
      // modules (SYSTEM_AUDIT_MODULES) are audited by their actor's run.
      files: [...AUDIT_MUTATION_LEDGER_SCOPE],
      excludeFiles: [
        "apps/api/src/mcp/**/*.test.ts",
        "apps/api/src/lib/**/*.test.ts",
      ],
      rules: {
        "require-audit-on-mutation/require-audit-on-mutation": [
          "error",
          {
            budgets: auditMutationBudgets(auditMutationLedger),
            systemModules: SYSTEM_AUDIT_MODULES,
          },
        ],
      },
    },
    {
      files: ["apps/api/src/**/*.ts"],
      rules: {
        "require-worker-database-login-posture/require-worker-database-login-posture":
          "error",
      },
    },
    {
      files: ["apps/api/src/handlers/**/*.ts"],
      excludeFiles: [
        "apps/api/src/handlers/**/*.test.ts",
        // The authenticated local fixture reset clears the whole seeded organization.
        "apps/api/src/handlers/dev/routes.ts",
      ],
      rules: {
        "require-running-entry-guard/require-running-entry-guard": "error",
      },
    },
    {
      files: [
        "apps/api/src/handlers/time-entries/**/*.ts",
        "apps/api/src/lib/billing/time-entry-approval.ts",
        "apps/api/src/lib/time-entry-offboarding.ts",
      ],
      excludeFiles: ["**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "require-billing-cap-crossings/require-billing-cap-crossings": "error",
      },
    },
    {
      // A row lock decides on the rows it returned; a later write to the same
      // table must name those rows, not repeat the lock's filter.
      files: ["apps/api/src/**/*.ts", "apps/api/scripts/**/*.ts"],
      excludeFiles: ["**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "require-locked-rows-write/require-locked-rows-write": "error",
      },
    },
    {
      // Returning a failure value from a transaction callback commits the
      // partial write it was meant to reject. Scoped to the API source, where
      // `safeDb` / `.transaction(...)` open real transactions; the two session
      // openers that must commit alongside their error are named inside the
      // rule.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "require-transaction-abort/require-transaction-abort": "error",
      },
    },
    {
      // require-query-limit flags unbounded Drizzle reads (a `findMany`
      // with no `limit`, or an ordered `select` chain with no `.limit()`)
      // per conventions-db / conventions-scale. Genuine list reads carry a
      // `.limit(LIMITS.*)`; reads that are bounded by a single-parent FK
      // filter (a fixed-cardinality relation) carry an inline disable with a
      // `// SAFETY:` note explaining the bound. Test files run unbounded
      // fixtures intentionally and are excluded.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "require-query-limit/require-query-limit": "error",
      },
    },
    {
      // Global search reads through rootDb and therefore must reconstruct
      // workspace/contact/chat authorization inside every private projection
      // query. Public case-law search is intentionally outside this rule.
      files: ["apps/api/src/lib/search/**/*.ts"],
      excludeFiles: ["apps/api/src/lib/search/**/*.test.ts"],
      rules: {
        "require-search-scope/require-search-scope": "error",
      },
    },
    {
      files: ["**/*.{ts,tsx,mts,cts}"],
      excludeFiles: ["**/*.test.{ts,tsx,mts,cts}"],
      rules: {
        "no-unguarded-case-law-replay-write/no-unguarded-case-law-replay-write":
          "error",
      },
    },
    {
      // A public law page renders on the server; its routes read documents
      // through the windowed page reads, never a whole act.
      files: ["apps/web/src/routes/law/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}"],
      rules: {
        "public-law-document-window/public-law-document-window": "error",
      },
    },
    {
      // The public case-law reader loads without tenant content settings:
      // nothing its value imports reach may import the full API environment.
      files: ["apps/api/src/**/*.ts", "packages/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}"],
      rules: {
        "no-api-env-in-public-reader/no-api-env-in-public-reader": "error",
      },
    },
    {
      // A document run queue has one owner,
      // apps/api/src/lib/queue/document-run-queue.ts; a module that reads a
      // document run table does not build its own BullMQ queue or worker.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "no-hand-built-document-run-queue/no-hand-built-document-run-queue":
          "error",
      },
    },
    {
      // A cursor write is the irreversible boundary of a replay-safe
      // ingestion page. Keep it inside the canonical helper so the ordering
      // is visible and reviewable; schema constraints and fixed-point tests
      // cover the properties static analysis cannot prove.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "no-direct-ingestion-checkpoint-write/no-direct-ingestion-checkpoint-write":
          "error",
      },
    },
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/**/*.ts",
        "apps/api/src/lib/legal-search/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-source-raw-projection.fixture.ts",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: { "no-source-raw-projection/no-source-raw-projection": "error" },
    },
    {
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts"],
      rules: {
        "no-bare-case-law-source-ingestion-lease/no-bare-case-law-source-ingestion-lease":
          "error",
      },
    },
    {
      // A publisher is not a court: every decision portal these adapters read
      // carries decisions of courts other than its own, and the court name is
      // what authority weighting is read off. The deciding court therefore
      // comes from the record, through the shared resolver, never from a
      // constant in the adapter.
      files: [
        "apps/api/src/handlers/case-law/ingestion/adapters/**/*.ts",
        "packages/case-law-adapters/src/**/*.ts",
      ],
      excludeFiles: [
        "apps/api/src/handlers/case-law/ingestion/adapters/**/*.test.ts",
        "packages/case-law-adapters/src/**/*.test.ts",
      ],
      rules: {
        "no-identity-page-abort/no-identity-page-abort": "error",
        "no-literal-decision-court/no-literal-decision-court": "error",
      },
    },
    {
      // Publisher decision text carries an explicit present/absent state.
      // Keep its known keys out of open metadata and require raw literals to
      // cross the TextField construction boundary before adapters emit them.
      files: [
        "apps/api/src/handlers/case-law/ingestion/adapters/**/*.ts",
        "packages/case-law-adapters/src/**/*.ts",
      ],
      excludeFiles: [
        "apps/api/src/handlers/case-law/ingestion/adapters/**/*.test.ts",
        "packages/case-law-adapters/src/**/*.test.ts",
      ],
      rules: {
        "no-raw-decision-text-fields/no-raw-decision-text-fields": "error",
      },
    },
    {
      // Drizzle enum columns derive their values from a const; the paired
      // check constraint must too, or a new member typechecks, passes the
      // column, and fails the constraint at runtime.
      files: ["apps/api/src/db/schema/**/*.ts"],
      rules: {
        "require-derived-check-enum/require-derived-check-enum": "error",
      },
    },
    {
      // Ordinary and automatic document replacements share one locked,
      // audited transaction. Specialized session finalizers and restore are
      // explicit rule-owned exceptions with separate lifecycle semantics.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: ["apps/api/src/**/*.test.ts", "apps/api/src/tests/**/*.ts"],
      rules: {
        "no-unowned-file-version-write/no-unowned-file-version-write": "error",
      },
    },
    {
      // no-network-await-in-loop flags an awaited HTTP request, AWS SDK
      // command dispatch, or API-client method lexically inside a loop body:
      // one round-trip per iteration, growing with the input. Scoped to
      // product source and the repo scripts; tests drive upstreams by hand
      // and their sequencing is the assertion.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        "apps/*/scripts/**/*.ts",
        "packages/*/scripts/**/*.ts",
        "scripts/**/*.ts",
      ],
      excludeFiles: [
        "**/*.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "**/tests/**/*.{ts,tsx}",
      ],
      rules: {
        "no-network-await-in-loop/no-network-await-in-loop": "error",
        "no-network-in-transaction/no-network-in-transaction": "error",
      },
    },
    {
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/api/scripts/**/*.ts",
        "apps/legal-atlas-runner/src/**/*.ts",
      ],
      rules: {
        "drizzle/enforce-delete-with-where": [
          "error",
          {
            drizzleObjectName: [
              "db",
              "tx",
              "rootDb",
              "scopedDb",
              "innerTx",
              "trx",
            ],
          },
        ],
        "drizzle/enforce-update-with-where": [
          "error",
          {
            drizzleObjectName: [
              "db",
              "tx",
              "rootDb",
              "scopedDb",
              "innerTx",
              "trx",
            ],
          },
        ],
        "security-guards/no-raw-filename-write": "error",
      },
    },
    {
      files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
      rules: {
        "no-direct-pdf-save/no-direct-pdf-save": "error",
      },
    },
    {
      files: ["apps/api/src/**/*.{ts,tsx}"],
      rules: { "drizzle/no-direct-entity-reparent": "error" },
    },
    {
      files: ["apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "apps/api/src/**/*.test.{ts,tsx}",
        "apps/api/src/tests/**/*.{ts,tsx}",
      ],
      rules: {
        "security-guards/no-unscoped-user-query": [
          "error",
          {
            allowedFiles: [
              {
                file: "apps/api/src/lib/db/operator-activity/read.ts",
                reason:
                  "deployment-credential authorized aggregate counts, bounded by time windows and statement timeout, with transactional access auditing",
              },
              {
                file: "apps/api/src/lib/db/operator-registrations/read.ts",
                reason:
                  "deployment-credential authorized operator directory, bounded by registration time and page size, with transactional access auditing",
              },
              {
                file: "apps/api/src/lib/db/account-access-predicate.ts",
                reason:
                  "correlated existence check keyed by the acting session or membership userId, including sessions before organization selection; returns no user data",
              },
              {
                file: "apps/api/src/lib/db/account-row.ts",
                reason:
                  "single-account reads and writes keyed by the caller's own user id, or by the email a sign-in or OTP request names before any organization exists",
              },
              {
                file: "apps/api/src/lib/workspaces/author-identities.ts",
                reason:
                  "author ids come only from rows already scoped to the authorized matter, and the row policy of `user` decides whose identity the scoped connection reads",
              },
              {
                file: "apps/api/src/handlers/workspaces/read-overview-activity-actors.query.ts",
                reason:
                  "actor ids come only from audit rows already scoped to the authorized organization and workspace, and the row policy of `user` decides whose identity the scoped connection reads",
              },
            ],
          },
        ],
      },
    },
    {
      // Server runtimes whose logs, traces and errors leave the process.
      // Browser and UI packages are excluded; tests write placeholder
      // secrets into sinks on purpose.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/collab/src/**/*.ts",
        "apps/legal-atlas-runner/src/**/*.ts",
        "packages/{agent-engine,auth-model,boe,business-registries,cli,fetch,infosoud,legal-atlas,scripts,skills,start-runtime}/src/**/*.{ts,tsx}",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "no-secret-in-log-sink/no-secret-in-log-sink": "error",
      },
    },
    {
      files: [
        "apps/web/src/components/chat/request-secret-card.tsx",
        "apps/web/src/features/chat/hooks/use-chat-session.ts",
      ],
      rules: { "no-secret-in-log-sink/no-secret-in-log-sink": "error" },
    },
    {
      files: ["apps/api/src/handlers/**/*.ts"],
      excludeFiles: ["apps/api/src/handlers/**/*.test.ts"],
      rules: {
        "security-guards/require-secure-document-response": "error",
      },
    },
    {
      // A failure sink handle is a reviewed module-level declaration. Tests
      // build handles as fixtures, so they are excluded.
      files: ["apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "apps/api/src/**/*.test.{ts,tsx}",
        "apps/api/src/tests/**/*.{ts,tsx}",
      ],
      rules: {
        "failure-sink-handle/failure-sink-handle": "error",
        "require-fingerprint-fields/require-fingerprint-fields": "error",
      },
    },
    {
      files: ["apps/api/src/handlers/invoice-links/**/*.{ts,tsx}"],
      excludeFiles: ["apps/api/src/handlers/invoice-links/**/*.test.{ts,tsx}"],
      rules: {
        "require-invoice-link-delivery-gate/require-invoice-link-delivery-gate":
          "error",
      },
    },
    {
      // A log attribute key the sanitizer would drop is an error where it is
      // written. Tests are excluded: the logger's own suites and the
      // recording-sink smoke test write such keys on purpose to prove the
      // redaction.
      files: ["apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "apps/api/src/**/*.test.{ts,tsx}",
        "apps/api/src/tests/**/*.{ts,tsx}",
      ],
      rules: {
        "no-redacted-log-attribute-key/no-redacted-log-attribute-key": "error",
      },
    },
    {
      files: ["apps/api/src/**/*.{ts,tsx}"],
      rules: {
        "auth-lifecycle/member-removal-revokes-artifacts": "error",
        "auth-lifecycle/no-direct-auth-artifact-delete": "error",
        "mcp-security/no-direct-oauth-client-join": "error",
        "no-raw-error-logging/no-raw-error-logging": "error",
      },
    },
    {
      files: ["apps/api/scripts/**/*.ts", "apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "apps/api/src/tests/**/*.{ts,tsx}",
      ],
      rules: {
        "no-raw-error-output/no-raw-error-output": "error",
      },
    },
    {
      files: ["apps/api/src/mcp/**/*.{ts,tsx}"],
      rules: {
        "no-raw-mcp-error-result/no-raw-mcp-error-result": "error",
      },
    },
    {
      // This sink contract deliberately injects unsafe records and verifies redaction.
      files: ["apps/api/src/lib/errors/query-error-output.test.ts"],
      rules: {
        "no-raw-error-logging/no-raw-error-logging": "off",
      },
    },
    {
      // Server-side outbound requests. A target that is constant, validated
      // configuration, or a Stella-owned producer carries a suppression at
      // the call naming that boundary; arbitrary URLs belong behind
      // safeOutboundFetch*. The MCP app bundles under `mcp/apps` run in the
      // host's browser frame (their own DOM tsconfig), not on the server.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "packages/{boe,business-registries,case-law-adapters,infosoud,legal-atlas}/src/**/*.ts",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/src/**/test-utils.ts",
        "packages/mcp-apps/src/**",
      ],
      rules: {
        "require-safe-outbound-target/require-safe-outbound-target": "error",
      },
    },
    {
      // The other server runtimes: the collaboration server and the
      // legal-atlas runner daemons log and reach the network like the API.
      files: ["apps/collab/src/**/*.ts", "apps/legal-atlas-runner/src/**/*.ts"],
      excludeFiles: ["**/*.test.ts", "apps/collab/src/server-test-process.ts"],
      rules: {
        "no-raw-error-logging/no-raw-error-logging": "error",
        "no-secret-in-log-sink/no-secret-in-log-sink": "error",
        "require-safe-outbound-target/require-safe-outbound-target": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/require-polite-publisher-fetch.fixture.ts",
        "apps/api/src/handlers/case-law/ingestion/**/*.{ts,tsx}",
        "apps/api/src/handlers/soft-law/**/*.{ts,tsx}",
        "scripts/**/*.{ts,tsx}",
      ],
      excludeFiles: ["**/*.test.ts"],
      rules: {
        "require-polite-publisher-fetch/require-polite-publisher-fetch":
          "error",
      },
    },
    {
      // Every write of an OAuth registration response, wherever it is built.
      // The table schema declares the column and tests assert raw shapes.
      files: ["apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "apps/api/src/db/schema/**",
        "apps/api/src/**/*.test.{ts,tsx}",
        "apps/api/src/tests/**",
      ],
      rules: {
        "mcp-security/redact-oauth-registration-response": "error",
      },
    },
    {
      files: ["apps/api/src/**"],
      rules: {
        // `require()` would reach a restricted module past
        // `no-restricted-imports`, which reads only import declarations.
        "typescript/no-require-imports": "error",
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              apiSafeIdBrandingImport,
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
              ...apiProviderAdapterImports,
            ],
          },
        ],
      },
    },
    {
      // The shared detached helper's owner builds it from the factory.
      files: ["apps/api/src/lib/analytics/capture.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              apiSafeIdBrandingImport,
              apiPortableSafeIdBrandingImport,
              ...apiProviderAdapterImports,
            ],
          },
        ],
      },
    },
    {
      // The legal-atlas-runner daemons are long-lived: an un-timed-out DB
      // await on a connection the server reaped silently hangs forever and
      // wedges the worker until external supervision restarts it.
      // All DB access must go through the timeout-wrapped handles in
      // apps/legal-atlas-runner/src/db.ts so no caller can build an unbounded
      // handle. That module is the only sanctioned importer of the raw pools.
      files: ["apps/legal-atlas-runner/**/*.ts"],
      excludeFiles: [
        "apps/legal-atlas-runner/src/db.ts",
        "apps/legal-atlas-runner/**/*.test.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              {
                name: "@/api/db/root",
                message:
                  "Import timeout-wrapped DB handles from '../db' instead of the raw Bun SQL pools.",
              },
              {
                name: "@/api/db",
                importNames: ["createIngestionDb", "createScopedDb"],
                message:
                  "Import the timeout-wrapped `ingestionDb` from '../db' instead of building a raw handle.",
              },
            ],
          },
        ],
      },
    },
    {
      // The sanctioned branding boundaries: each validates a raw id and hands
      // back a SafeId, so these are the modules `toSafeId` exists for. Only
      // that restriction is lifted; the rest of the base set still applies.
      files: [
        "apps/api/src/lib/auth.ts",
        "apps/api/src/lib/search/**",
        "apps/api/src/lib/safe-id-boundaries.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
              ...apiProviderAdapterImports,
            ],
          },
        ],
      },
    },
    {
      // The converter's one owner: it wraps `toJsonSchema` so every caller gets
      // internal metadata stripped. Only that restriction is lifted.
      files: ["apps/api/src/lib/json-schema/valibot-to-json-schema.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiSafeIdBrandingImport,
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
              ...apiProviderAdapterImports,
            ],
          },
        ],
      },
    },
    {
      // The model factory and the adapter subclass it builds are the provider
      // adapters' owners. Only that restriction is lifted.
      files: [
        "apps/api/src/lib/tanstack-ai-models.ts",
        "apps/api/src/lib/stella-openrouter-text-adapter.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              apiSafeIdBrandingImport,
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
            ],
          },
        ],
      },
    },
    {
      // The OpenAI-compatible transport builds that one client, bound to safe
      // outbound fetch, for the model factory: only its adapter package is
      // open to it.
      files: ["apps/api/src/lib/openai-compatible/transport.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              apiSafeIdBrandingImport,
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
              ...apiProviderAdapterImports.filter(
                ({ name }) => name !== "@tanstack/ai-openai/compatible",
              ),
            ],
          },
        ],
      },
    },
    {
      files: ["apps/web/**/*.{ts,tsx}"],
      excludeFiles: [
        // E2E runs in Node and uses UUIDv4 prefixes as parallel-worker suffixes;
        // UUIDv7 timestamp prefixes would collide across concurrent tests.
        "apps/web/e2e/**",
        // This is the browser UUID owner and therefore the sole direct uuid v7 importer.
        "apps/web/src/lib/uuid.ts",
      ],
      rules: {
        "no-crypto-random-uuid/no-crypto-random-uuid": "error",
      },
    },
    {
      files: ["apps/api/**/*.ts"],
      excludeFiles: [
        // These are the only low-level documents-bucket writers: they own
        // abort signals and tenant-scoped signing, which the retry helper
        // intentionally cannot provide.
        "apps/api/src/lib/s3.ts",
        "apps/api/src/lib/s3-presign.ts",
      ],
      rules: {
        "no-crypto-random-uuid/no-crypto-random-uuid": "error",
        "s3-object-boundary/no-native-s3-object-read": "error",
        "s3-object-boundary/no-native-s3-object-write": "error",
      },
    },
    {
      // The view runtime is a browser bundle, where Bun's APIs do not exist.
      files: ["apps/api/src/handlers/visual-sandbox/browser/**/*.ts"],
      rules: {
        "no-crypto-random-uuid/no-crypto-random-uuid": "off",
      },
    },
    {
      // Size bounds at the API's input and upstream boundaries. A route's
      // request schema is where a length is enforced for every entry point,
      // and a buffered upstream body is memory spent before any code can
      // refuse it. Existing debt is carried per file in
      // scripts/design-lint-baseline.json and switched off there by
      // `designLintBacklogOverrides` below.
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/**/test-utils.ts",
        "apps/api/src/tests/**",
      ],
      rules: {
        "require-bounded-request-schema/require-bounded-request-schema":
          "error",
      },
    },
    {
      files: ["apps/api/src/**/*.ts"],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/**/test-utils.ts",
        "apps/api/src/tests/**",
        // Operator scripts, not request-serving code; the same carve-out
        // require-fetch-timeout makes.
        "apps/api/src/scripts/**",
        // The owners of the bounded readers the rule points to. s3.ts also
        // defines the unbounded storage readers whose callers are reported.
        "apps/api/src/lib/s3.ts",
        "apps/api/src/lib/safe-outbound-fetch.ts",
      ],
      rules: {
        "no-unbounded-response-body/no-unbounded-response-body": "error",
      },
    },
    {
      // Dynamic record writes use own-property builders; open module tables
      // require an own-key check. Existing sites covered by these syntax checks
      // carry count ceilings in scripts/design-lint-baseline.json and are
      // switched off here by `designLintBacklogOverrides` below.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "apps/*/scripts/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        "packages/*/scripts/**/*.{ts,tsx}",
        "scripts/*.ts",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/tests/**",
        "**/__tests__/**",
      ],
      rules: {
        "no-computed-key-record-assignment/no-computed-key-record-assignment":
          "error",
      },
    },
    {
      // A lookup table over a fixed set of keys is keyed by the union it
      // covers, so a new member fails to compile at the map. The rule reads
      // only the web and API apps; existing sites carry count ceilings in
      // scripts/design-lint-baseline.json and are switched off here by
      // `designLintBacklogOverrides` below.
      files: ["apps/web/src/**/*.{ts,tsx}", "apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/tests/**",
        "**/__tests__/**",
      ],
      rules: {
        "exhaustive-union-map/exhaustive-union-map": "error",
      },
    },
    {
      files: [
        "apps/**/*.{ts,tsx,js,jsx}",
        "packages/**/*.{ts,tsx,js,jsx}",
        "scripts/**/*.{ts,tsx,js,jsx}",
      ],
      rules: { "no-suspended-shared-write/no-suspended-shared-write": "error" },
    },
    {
      // A flag raised around work that throws stays raised. Tests switch their
      // fakes on and off with the same shape, so they are out of scope.
      files: [
        "apps/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        "scripts/**/*.ts",
      ],
      excludeFiles: [
        "**/*.{test,spec,tear}.{ts,tsx}",
        "**/tests/**",
        "**/__tests__/**",
      ],
      rules: {
        "require-finally-flag-reset/require-finally-flag-reset": "error",
      },
    },
    {
      // Pass-through identity wrappers and exported mutable Map/Set singletons
      // belong out of product source.
      files: ["apps/web/src/**/*.{ts,tsx}", "apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/tests/**",
        "**/__tests__/**",
      ],
      rules: {
        "no-identity-wrapper/no-identity-wrapper": "error",
        "require-readonly-exported-collection/require-readonly-exported-collection":
          "error",
      },
    },
    {
      // `execute` answers in the driver's shape (rows, or PGlite's `{ rows }`),
      // so rows are read through the one reader that handles both and panics
      // on a third. Tests read PGlite results directly, knowing the driver.
      files: ["apps/api/src/**/*.ts", "apps/api/scripts/**/*.ts"],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/scripts/**/*.test.ts",
        "apps/api/src/**/test-utils.ts",
        "apps/api/src/tests/**",
        "apps/api/src/lib/db/executed-rows.ts",
      ],
      rules: {
        "no-hand-rolled-execute-rows/no-hand-rolled-execute-rows": "error",
      },
    },
    {
      // Drizzle reads a nested selection object over a left, right or full
      // join back as null when its first column is NULL, whatever follows,
      // so a matched row with a NULL first value looks like no row. The join
      // key goes first, or the columns are selected flat with the join key
      // and the object is built after the read.
      files: ["apps/**/*.ts", "packages/**/*.ts", "scripts/**/*.ts"],
      rules: {
        "no-nullable-join-nested-selection/no-nullable-join-nested-selection":
          "error",
      },
    },
    {
      // A queue worker's `error` event fires once per failed poll, so an
      // unthrottled sink turns a Valkey disruption into an unbounded run of
      // identical lines. `createQueueWorkerErrorLogger` bounds it, and the
      // bound holds only while every handler goes through it: the call sites
      // are plain callbacks, so nothing but a rule can enforce that.
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/queue-worker-error-sink.fixture.ts",
      ],
      rules: {
        "queue-worker-error-sink/queue-worker-error-sink": "error",
      },
    },
    {
      // Every workspace file, tests included: a later ownership scope
      // replaces this one only with entries that still hold both Git owners.
      files: [
        "apps/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
        "packages/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
        "scripts/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      ],
      rules: {
        "confine-owner/confine-owner": [
          "error",
          { entries: [gitPathOwnership, gitObjectOwnership] },
        ],
      },
    },
    {
      // Ownership as data: `scripts/ownership.ts` names the module that owns
      // each capability, and this rule confines the enforced rows to it. The
      // same table renders `docs/module-ownership.md`, so the enforced
      // boundary and the documented one cannot drift apart. A bypass is an
      // `allowed` entry with a reason in that file, which is also the review
      // record for what may now reach the capability.
      files: [
        "apps/api/src/**/*.ts",
        // The api's runnable evals and operational scripts reach the same
        // capabilities as `src` and ship the same defects when they bypass an
        // owner: an eval that read a moved chunk key scored every Anthropic
        // tool call as absent.
        "apps/api/evals/**/*.ts",
        "apps/api/scripts/**/*.ts",
        // The runner daemons import the api's database schema and write the
        // same canonical rows, so an owned write there must go through the
        // owner too.
        "apps/legal-atlas-runner/src/**/*.ts",
        "apps/web/src/**/*.{ts,tsx}",
        // An owner that lives in a package (`@stll/clipboard`) confines
        // nothing if the rule stops at the apps: a second package could reach
        // the capability directly and no guard would say so.
        "packages/*/src/**/*.{ts,tsx}",
        // The landing's TypeScript: its `.astro` inline scripts stay outside
        // oxlint's reach (the `landing-inline-clipboard-writes` ratchet covers
        // those), but every module they import is linted here.
        "apps/landing/src/**/*.{ts,tsx}",
        // The web app's browser suites and their helpers drive the same
        // pickers, so the owned capabilities stay confined there too.
        "apps/web/e2e/**/*.{ts,tsx}",
        // The native and add-in interfaces render the same pickers, labels
        // and documents as the web app, so an owner they bypassed would
        // confine nothing on the surfaces a person uses away from a browser.
        // Every script form, so a plain JavaScript module (the desktop's
        // pre-paint theme, the mobile widget bundler) is held as well.
        "apps/mobile/src/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/mobile/scripts/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/mobile/modules/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/desktop/src/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/desktop/scripts/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/outlook/src/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/outlook/scripts/**/*.{ts,tsx,js,jsx,mjs,cjs}",
        ".oxlint-plugins/__fixtures__/confine-owner.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/evals/**/*.test.ts",
        "apps/api/scripts/**/*.test.ts",
        "apps/web/src/**/*.test.{ts,tsx}",
        "packages/*/src/**/*.test.{ts,tsx}",
        "apps/landing/src/**/*.test.{ts,tsx}",
        "apps/mobile/{src,scripts,modules}/**/*.test.{ts,tsx,js,jsx,mjs,cjs}",
        "apps/outlook/{src,scripts}/**/*.test.{ts,tsx,js,jsx,mjs,cjs}",
      ],
      rules: {
        "confine-owner/confine-owner": [
          "error",
          { entries: enforcedOwnershipEntries },
        ],
      },
    },
    {
      // The rows above name app paths, so this fixture brings its own.
      files: [".oxlint-plugins/__fixtures__/confine-owner-receiver.fixture.ts"],
      rules: {
        "confine-owner/confine-owner": [
          "error",
          {
            entries: [
              {
                ...activeOrganizationOwnership,
                enforcement: {
                  ...activeOrganizationOwnership.enforcement,
                  within: [".oxlint-plugins/__fixtures__/"],
                },
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/parsers/**/*.ts",
        "apps/api/src/lib/legal-search/parsers/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-parser-inline-flatten.fixture.ts",
      ],
      excludeFiles: ["apps/api/src/**/*.test.ts"],
      rules: {
        "no-parser-inline-flatten/no-parser-inline-flatten": "error",
      },
    },
    {
      files: [
        "apps/api/src/mcp/{statute-*,legislation-*,decision-*,case-law-*}.ts",
        "apps/api/src/lib/legal-search/{statute-*,legislation-provision-preview}.ts",
        "apps/api/src/handlers/legislation/provision-text.ts",
        "apps/api/src/handlers/chat/active-statute-selection.logic.ts",
      ],
      excludeFiles: ["apps/api/src/**/*.test.ts"],
      rules: {
        "no-parser-inline-flatten/no-parser-inline-flatten": [
          "error",
          { delivery: true },
        ],
      },
    },
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/parsers/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-unanchored-footnotes.fixture.ts",
      ],
      excludeFiles: ["apps/api/src/**/*.test.ts"],
      rules: {
        "no-unanchored-footnotes/no-unanchored-footnotes": "error",
      },
    },
    {
      files: [
        "apps/api/src/handlers/case-law/ingestion/**/*.ts",
        "apps/api/src/lib/legal-search/parsers/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-template-block-anchor.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/**/__fixtures__/**",
      ],
      rules: {
        "no-template-block-anchor/no-template-block-anchor": "error",
      },
    },
    {
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-raw-cache-control.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/src/**/__tests__/**",
      ],
      rules: {
        "no-raw-cache-control/no-raw-cache-control": "error",
      },
    },
    {
      // CloudFront viewer headers are read only behind the origin proof, by
      // the modules the rule names as owners.
      files: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-cloudfront-viewer-header.fixture.ts",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "**/*.test.tsx",
        "apps/api/src/tests/**/*.ts",
        "**/__tests__/**",
      ],
      rules: {
        "no-raw-cloudfront-viewer-header/no-raw-cloudfront-viewer-header":
          "error",
      },
    },
    {
      // Bytes of a stored source payload are compared with the digest their
      // key names before anything reads them, so every transport is wrapped
      // by `checkedPayloadReader`. No file is exempt: a reader that compares
      // the bytes with its row's own digest or whole key says so inline.
      files: [
        "apps/api/src/**/*.ts",
        "apps/api/scripts/**/*.ts",
        ".oxlint-plugins/__fixtures__/checked-stored-payload-read.fixture.ts",
      ],
      excludeFiles: [
        "**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "**/__tests__/**",
      ],
      rules: {
        "checked-stored-payload-read/checked-stored-payload-read": "error",
      },
    },
    {
      // A case-law adapter's rawHash decides whether a re-fetched decision is
      // written, so it comes from `sourceFingerprint` over the stored source.
      // Files that predate the owner are listed, shrink-only, in
      // scripts/source-fingerprint-baseline.json.
      files: [
        ...RAW_HASH_ADAPTER_FILES,
        ".oxlint-plugins/__fixtures__/raw-hash-from-source-fingerprint.fixture.ts",
      ],
      excludeFiles: RAW_HASH_ADAPTER_EXCLUDES,
      rules: {
        "raw-hash-from-source-fingerprint/raw-hash-from-source-fingerprint": [
          "error",
          { allowedFiles: Object.keys(sourceFingerprintBaseline.files) },
        ],
      },
    },
    {
      // A template fill's completion comes from one decision over one record
      // (`lib/templates/template-fill-completion.ts`): fills read the
      // decision, diagnostic kinds are not decided on one by one, and status
      // literals come from the owner. Existing sites are budgeted in
      // scripts/fill-diagnostics-ledger.json.
      files: [
        "apps/api/src/**/*.ts",
        "apps/web/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/fill-diagnostics.fixture.ts",
        ".oxlint-plugins/__fixtures__/fill-diagnostics-owner-reading.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/src/**/__tests__/**",
        "apps/web/src/**/*.test.{ts,tsx}",
        "packages/*/src/**/*.test.{ts,tsx}",
      ],
      rules: {
        "fill-diagnostics/fill-consumer-reads-decision": "error",
        "fill-diagnostics/no-raw-diagnostic-decision": "error",
        "fill-diagnostics/fill-status-literal-in-owner": "error",
      },
    },
    {
      // The fill pipeline: a new diagnostic channel joins the record.
      files: [
        "apps/api/src/lib/docx/**/*.ts",
        "packages/docx-engine/src/**/*.ts",
        "apps/api/src/lib/templates/**/*.ts",
        "apps/api/src/lib/clauses/**/*.ts",
        "apps/api/src/handlers/templates/**/*.ts",
        "apps/api/src/handlers/chat/tools/template-*.ts",
        "apps/api/src/handlers/reports/report-export-queue.ts",
        "apps/api/src/mcp/template-*.ts",
        ".oxlint-plugins/__fixtures__/fill-diagnostics.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/**/*.test-fixture.ts",
        "apps/api/src/**/__tests__/**",
      ],
      rules: {
        "fill-diagnostics/no-diagnostic-channel-outside-record": "error",
      },
    },
    {
      // `template_fills` rows carry the recorded status: one recorder.
      files: [
        "apps/api/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/fill-diagnostics.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/api/src/**/__tests__/**",
      ],
      rules: {
        "fill-diagnostics/fill-row-through-recorder": "error",
      },
    },
    {
      // Valkey key positions belong to `@stll/redis-config/keys`, which owns
      // the hashtag placement, the per-scope expiry policy and the identities
      // granted each scope; channel positions belong to
      // `@stll/redis-config/channels`. Tests are exempt so a fixture can pin a
      // produced key shape as a literal.
      files: [
        "apps/api/src/**/*.ts",
        "apps/collab/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/require-coordination-key.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/collab/src/**/*.test.ts",
      ],
      rules: {
        "require-coordination-key/require-coordination-key": "error",
      },
    },
    {
      // A consolidation's `document_ast` and `fulltext` hold a whole act
      // (megabytes for a large code). A statute read projects them only
      // through `legislation-version-blocks.ts`, which carries them for the
      // rows object storage does not serve; a direct projection detoasts and
      // ships the act on every read and then discards it. The indexer reads
      // the Postgres text by design.
      files: [
        "apps/api/src/handlers/legislation/**/*.ts",
        "apps/api/src/mcp/legislation-tools.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/handlers/legislation/search-index.ts",
      ],
      rules: {
        "no-restricted-properties": [
          "error",
          ...["documentAst", "fulltext"].map((property) => ({
            object: "legislationDocuments",
            property,
            message:
              "Project the whole-act payload through versionAstColumns / versionTextColumns and read it with readVersionAst / readVersionText.",
          })),
          regExpEscapeRestriction,
        ],
      },
    },
    {
      // Module Side Effects (AGENTS.md): known side-effecting singleton
      // constructors (DB pools, auth, Redis/queue connections, S3 clients)
      // must not run at module top level. Scoped to the backend and shared
      // packages, where these constructors are actually imported.
      files: [
        "apps/api/src/**/*.{ts,tsx}",
        "apps/legal-atlas-runner/src/**/*.{ts,tsx}",
        "packages/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-eager-singleton.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/**/*.test.ts",
        "apps/api/src/tests/**/*.ts",
        "apps/legal-atlas-runner/src/**/*.test.ts",
        "packages/**/*.test.{ts,tsx}",
      ],
      rules: {
        "no-eager-singleton/no-eager-singleton": "error",
      },
    },
    {
      // DOM teardown goes through its one owner, which drains React's
      // scheduler before removing the happy-dom globals.
      files: [
        "apps/web/**/*.{ts,tsx}",
        "packages/ui/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-direct-dom-unregister.fixture.ts",
      ],
      excludeFiles: ["packages/property-testing/src/dom-environment.ts"],
      rules: {
        "no-direct-dom-unregister/no-direct-dom-unregister": "error",
      },
    },
    {
      // The packages whose tests render React in happy-dom, where component
      // libraries keep module state behind their timeouts.
      files: [
        "apps/desktop/**/*.{ts,tsx}",
        "apps/web/**/*.{ts,tsx}",
        "packages/decision-reader/**/*.{ts,tsx}",
        "packages/mcp-apps/**/*.{ts,tsx}",
        "packages/render-probe/**/*.{ts,tsx}",
        "packages/ui/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-dropped-fake-timers.fixture.ts",
      ],
      rules: {
        "no-dropped-fake-timers/no-dropped-fake-timers": "error",
      },
    },
    {
      // Rule tests only: the shared runner (lint-single-rule.ts) owns the
      // one-oxlint-process slot and runs its lone fallbacks in turn.
      files: [
        ".oxlint-plugins/__tests__/*.test.ts",
        ".oxlint-plugins/__fixtures__/no-serial-lint-case.fixture.ts",
      ],
      rules: {
        "no-serial-lint-case/no-serial-lint-case": "error",
      },
    },
    {
      files: [
        "apps/api/**/*.test.ts",
        "apps/api/src/tests/helpers/**/*.ts",
        ".oxlint-plugins/__fixtures__/parser-fixture-reader-guard.fixture.ts",
      ],
      rules: {
        "parser-fixture-reader-guard/parser-fixture-reader-guard": "error",
      },
    },
    {
      // Throw assertions must name the error they expect. Scoped to test
      // files (and the module-named fixture, which is not one) because
      // `expect(...).toThrow()` only appears there.
      files: [
        "**/*.test.{ts,tsx}",
        "**/*.property.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "**/__tests__/**/*.{ts,tsx}",
        "apps/api/src/tests/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-vacuous-throw-assertion.fixture.ts",
      ],
      rules: {
        "no-vacuous-throw-assertion/no-vacuous-throw-assertion": "error",
      },
    },
    {
      // A test runs the code it guards instead of searching the text of one
      // source file. The rules' own fixtures are source text by design.
      files: [
        "**/*.test.{ts,tsx}",
        "**/*.property.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "**/__tests__/**/*.{ts,tsx}",
        "apps/api/src/tests/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-source-text-assertion.fixture.ts",
      ],
      rules: {
        "no-source-text-assertion/no-source-text-assertion": "error",
      },
    },
    {
      // A test reaches a transaction through the shared helpers, never by
      // asserting a database or a double into a transaction type.
      files: [
        "**/*.test.{ts,tsx}",
        "**/*.property.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "**/__tests__/**/*.{ts,tsx}",
        "apps/api/src/tests/**/*.ts",
        ".oxlint-plugins/__fixtures__/no-asserted-transaction.fixture.ts",
      ],
      rules: {
        "no-asserted-transaction/no-asserted-transaction": "error",
      },
    },
    {
      files: [
        "**/*.test.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
        "**/*.spec.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
        ".oxlint-plugins/__fixtures__/no-shared-checkout-mutation.fixture.ts",
      ],
      rules: {
        "no-ambient-time-in-tests/no-ambient-time-in-tests": "error",
        "no-real-timers-in-tests/no-real-timers-in-tests": "error",
        "no-wallclock-assertions-in-tests/no-wallclock-assertions-in-tests":
          "error",
        "no-shared-checkout-mutation/no-shared-checkout-mutation": "error",
        "no-unmigrated-test-grant/no-unmigrated-test-grant": "error",
      },
    },
    {
      files: ["apps/api/src/tests/**/*.{ts,tsx}"],
      rules: {
        "no-unmigrated-test-grant/no-unmigrated-test-grant": "error",
      },
    },
    {
      files: [
        "apps/api/**/*.{test,spec}.{ts,tsx,js,jsx}",
        "apps/api/**/__tests__/**/*.{ts,tsx,js,jsx}",
        "apps/api/src/tests/**/*.ts",
        "apps/api/src/mcp/__fixtures__/external-source/replay.ts",
        ".oxlint-plugins/__fixtures__/no-global-fetch-replacement.fixture.ts",
      ],
      excludeFiles: [
        "apps/api/src/tests/helpers/test-fetch.ts",
        // The process-wide guard that restores fetch after every test.
        "apps/api/src/tests/fetch-global-guard.ts",
        // The process-wide guard that keeps requests on this machine.
        "apps/api/src/tests/network-guard.ts",
      ],
      rules: {
        "no-global-fetch-replacement/no-global-fetch-replacement": "error",
      },
    },
    {
      // Module mocks of workspace modules test a fabricated dependency graph.
      // Scoped to test files and test helpers, where `mock.module` lives.
      files: [
        "**/*.test.{ts,tsx}",
        "**/*.property.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "**/__tests__/**/*.{ts,tsx}",
        "apps/*/src/tests/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-internal-module-mock.fixture.ts",
      ],
      rules: {
        "no-internal-module-mock/no-internal-module-mock": "error",
      },
    },
    {
      // Canonical root DB module: constructs the process-wide root/RLS
      // connection pools and drizzle handles at import time by design —
      // it is the one designated singleton module every other DB access
      // path imports from, so there is no non-deterministic import-order
      // hazard to defer against. New singleton modules must use the lazy
      // `getX()` pattern instead of adding to this exemption.
      files: ["apps/api/src/db/root.ts"],
      rules: { "no-eager-singleton/no-eager-singleton": "off" },
    },
    {
      // Standalone CLI entrypoint (`bun run src/db/migrate.ts`), never
      // imported by other application modules, so eager construction here
      // carries no shared-import-order TDZ risk.
      files: ["apps/api/src/db/migrate.ts"],
      rules: { "no-eager-singleton/no-eager-singleton": "off" },
    },
    {
      files: ["apps/api/src/handlers/**/*.ts", "apps/api/src/lib/**/*.ts"],
      rules: {
        "no-unbranded-ownership-id-param/no-unbranded-ownership-id-param":
          "error",
      },
    },
    {
      // Brand-minting boundary: these files must accept raw strings
      // and produce SafeId values; the rule cannot help here.
      files: [
        "apps/api/src/lib/branded-types.ts",
        "apps/api/src/lib/safe-id-boundaries.ts",
      ],
      rules: {
        "no-unbranded-ownership-id-param/no-unbranded-ownership-id-param":
          "off",
      },
    },
    {
      files: ["apps/api/src/handlers/**/*.ts"],
      rules: {
        "no-body-ownership-ids/no-body-ownership-ids": "error",
        // Case-law result lists are addressed by page number as well as by
        // cursor: `offset + limit` is bounded by `LIMITS.caseLawResultDepthMax`
        // and refused past it before any read, so a numbered pager reaches
        // any page within the bound in one request. The BOE tool passes the
        // upstream API's own offset through: BOE pages that way and has no
        // cursor to hand on.
        "no-offset-pagination/no-offset-pagination": [
          "error",
          {
            allowedFiles: [
              "apps/api/src/handlers/case-law/decisions/list.ts",
              "apps/api/src/handlers/case-law/decisions/search-schema.ts",
              "apps/api/src/handlers/chat/tools/boe-tools.ts",
            ],
          },
        ],
        "no-raw-user-id-schema/no-raw-user-id-schema": "error",
        "no-untyped-updates/no-untyped-updates": "error",
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              {
                name: "@/api/lib/branded-types",
                importNames: ["toSafeId"],
                message:
                  "Handlers must receive SafeId from request authorization (authorizeWorkspace, authenticateSession) or actor session validation, not construct it from raw strings.",
              },
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
              ...apiProviderAdapterImports,
              {
                name: "@/api/db",
                importNames: ["createScopedDb"],
                message:
                  "Handlers must not construct scoped DB instances from the root db module. Use ctx.scopedDb or createRootScopedDb from lib/root-scoped-db.ts.",
              },
              {
                name: "@/api/db",
                importNames: ["createSafeDb"],
                message:
                  "Handlers must not construct safe DB instances from the root db module. Use ctx.safeDb instead.",
              },
              {
                name: "@/api/db",
                importNames: ["db"],
                message:
                  "Handlers must not import the root db. Use ctx.scopedDb, or move owner-level DB access into a narrow lib helper.",
              },
              {
                name: "@/api/db/root",
                importNames: ["rootDb", "rlsDb"],
                message:
                  "Handlers must not import owner-level DB values. Use ctx.scopedDb, or move owner-level DB access into a narrow lib helper.",
              },
            ],
          },
        ],
      },
    },
    {
      // Tests build handler context and owner-level DB handles directly: that
      // fixture surface is exactly what the handler restrictions keep out of
      // production code, so it is lifted here. The base set still applies.
      files: [
        "apps/api/src/tests/**",
        "apps/api/**/*.{test,spec}.{ts,tsx,js,jsx}",
        "apps/api/**/__tests__/**/*.{ts,tsx,js,jsx}",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
            ],
          },
        ],
      },
    },
    {
      // Every route module, including the `public-routes.ts`,
      // `corpus-routes.ts` and `ui-routes.ts` variants.
      files: [
        "apps/api/src/handlers/**/*routes.ts",
        "apps/api/src/handlers/**/*route.ts",
      ],
      rules: {
        "require-safe-route-handlers/no-direct-handler-config": "error",
        "require-safe-route-handlers/require-safe-route-handlers": "error",
        "no-inline-endpoint-in-routes/no-inline-endpoint-in-routes": "error",
      },
    },
    {
      // Handler endpoint modules: a file-shaped schema must carry a transport
      // disposition on its config. Scoped to the handler tree because that is
      // where `satisfies HandlerConfig` lives; the capability exporter is the
      // total guard, including the schemas defined in a sibling module.
      files: ["apps/api/src/handlers/**/*.ts"],
      rules: {
        "require-file-transport-disposition/require-file-transport-disposition":
          "error",
      },
    },
    {
      files: ["apps/api/src/**/*.ts"],
      rules: { "require-write-contract/require-write-contract": "error" },
    },
    {
      // A workspace-scoped config must name the type that requires its params
      // schema to declare workspaceId. `satisfies` does not widen, so
      // `satisfies HandlerConfig` on one still typechecks and defers the error
      // to the `createSafeHandler(...)` call; scoped to the handler tree,
      // where every such config is written.
      files: ["apps/api/src/handlers/**/*.ts"],
      rules: {
        "require-workspace-handler-config/require-workspace-handler-config":
          "error",
      },
    },
    {
      // Grandfathered inline endpoint definitions (plan 046 Wave 0). These
      // route files define endpoints inline via createSafe*Handler; the rule is
      // enabled for new route files but these are not migrated in this pass.
      files: [
        "apps/api/src/handlers/case-law/public-routes.ts",
        "apps/api/src/handlers/case-law/routes.ts",
        "apps/api/src/handlers/files/routes.ts",
        "apps/api/src/handlers/legislation/public-routes.ts",
        "apps/api/src/handlers/search/routes.ts",
        "apps/api/src/handlers/time-entries/routes.ts",
        "apps/api/src/handlers/workspaces/routes.ts",
      ],
      rules: {
        "no-inline-endpoint-in-routes/no-inline-endpoint-in-routes": "off",
      },
    },
    {
      files: ["apps/api/src/handlers/**/public-routes.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              noZodImport,
              noFastXmlParserImport,
              noCheerioImport,
              noClassicTypeScriptImport,
              ...noRetiredHttpFrameworkImports,
              ...noRetiredZipImports,
              ...noReactEmailImports,
              apiValibotJsonSchemaImport,
              apiSafeIdBrandingImport,
              apiPortableSafeIdBrandingImport,
              apiDetachedFactoryImport,
              ...apiProviderAdapterImports,
              {
                name: "@/api/lib/api-handlers",
                importNames: nonAnonymousHandlerFactories,
                message: `Public route files may use only the anonymous handler factories (${anonymousHandlerFactories.join(", ")}) and must not receive authenticated handler context.`,
              },
              {
                name: "@/api/lib/auth",
                message:
                  "Public route files must not import auth macros or permission helpers.",
              },
              {
                name: "@/api/db",
                message:
                  "Public route files must not import DB primitives. Use a narrow public-read helper.",
              },
              {
                name: "@/api/db/root",
                message:
                  "Public route files must not import root DB. Use a narrow public-read helper.",
              },
            ],
          },
        ],
      },
    },
    {
      // The rule applies itself to every file that imports an owner of a
      // public-law read (the case-law and legislation handles, the connection,
      // the shared-query registry) and to those modules. The excluded modules
      // read the public connection and tenant data side by side, so they sit
      // outside the public-only boundary; this list may only shrink.
      files: ["apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "apps/api/src/**/*.test.{ts,tsx}",
        "apps/api/src/tests/**",
        ...PUBLIC_LAW_MIXED_MODULES,
      ],
      rules: {
        "public-case-law-db-boundary/public-case-law-db-boundary": "error",
      },
    },
    {
      files: [...PUBLIC_LAW_MIXED_MODULES],
      rules: {
        "public-case-law-db-boundary/public-case-law-db-boundary": [
          "error",
          { scope: "decision-surface" },
        ],
      },
    },
    {
      files: ["apps/api/src/handlers/case-law/decisions/search.ts"],
      rules: {
        "public-law-read-boundary/require-language-alternate-counts": "error",
      },
    },
    {
      files: ["apps/api/src/**/*.{ts,tsx}"],
      excludeFiles: ["**/*.test.{ts,tsx}", "**/tests/**"],
      rules: {
        "public-law-read-boundary/require-owned-public-read-transport": "error",
      },
    },
    {
      files: ["apps/api/src/lib/public-law-read-db.ts"],
      rules: {
        "public-law-read-boundary/require-configured-read-transaction": "error",
      },
    },
    {
      // Explicit route-boundary exceptions: public/protocol/auth/dev/SSE
      // surfaces do not fit the normal safe-handler endpoint shape.
      files: [
        "apps/api/src/handlers/agent-auth/routes.ts",
        "apps/api/src/handlers/ai-config/routes.ts",
        "apps/api/src/handlers/auth/routes.ts",
        "apps/api/src/handlers/auth/ui-routes.ts",
        "apps/api/src/handlers/dev/routes.ts",
        "apps/api/src/handlers/entities/desktop-edit-sessions-route.ts",
        "apps/api/src/handlers/entities/pdf-signing-sessions-route.ts",
        "apps/api/src/handlers/feedback/routes.ts",
        "apps/api/src/handlers/folio-collab/routes.ts",
        "apps/api/src/handlers/health/routes.ts",
        "apps/api/src/handlers/mcp/routes.ts",
        "apps/api/src/handlers/mcp-app-sandbox/routes.ts",
        "apps/api/src/handlers/visual-sandbox/routes.ts",
        "apps/api/src/handlers/mcp-connectors/oauth-client-metadata-route.ts",
        "apps/api/src/handlers/hosted-usage-webhook/routes.ts",
        "apps/api/src/handlers/notifications/routes.ts",
        "apps/api/src/handlers/smoke/routes.ts",
        "apps/api/src/handlers/synthetic/routes.ts",
        "apps/api/src/handlers/verify/routes.ts",
        "apps/api/src/handlers/well-known/routes.ts",
      ],
      rules: {
        "require-safe-route-handlers/require-safe-route-handlers": "off",
      },
    },
    {
      // Agent-auth control-plane handlers write through rootDb (which bypasses
      // RLS), so their safe-handler generators have no safeDb Result to
      // `yield*`. They stay `async function*` to satisfy the
      // createSafeRootHandler contract, so require-yield does not apply.
      files: ["apps/api/src/handlers/agent-auth/**/*.ts"],
      rules: {
        "require-yield": "off",
      },
    },
    {
      files: [
        "apps/api/src/lib/docx/**/*.ts",
        "packages/docx-engine/src/**/*.ts",
      ],
      rules: {
        "unicorn/prefer-modern-dom-apis": "off",
        "unicorn/prefer-dom-node-remove": "off",
        "unicorn/prefer-dom-node-append": "off",
      },
    },
    {
      // The fixture deliberately asserts open inputs into closed contracts to
      // exercise the justification rule. Native assertion diagnostics would
      // duplicate those expected violations rather than test this detector.
      files: [
        ".oxlint-plugins/__fixtures__/no-unjustified-double-assertion.fixture.ts",
      ],
      rules: {
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/no-unnecessary-type-assertion": "off",
      },
    },
    {
      // In-memory test doubles keep production Promise contracts without
      // artificial awaits. no-test-support-import isolates this helper tree.
      files: ["apps/api/src/tests/helpers/**/*.{ts,tsx}"],
      rules: {
        "typescript/require-await": "off",
      },
    },
    {
      files: [
        "**/*.{test,spec}.{ts,tsx,js,jsx}",
        "**/__tests__/**/*.{ts,tsx,js,jsx}",
        // A suite helper holds the tests its shard files register.
        "apps/api/src/tests/helpers/*-suite.ts",
      ],
      plugins: ["jest", "vitest"],
      rules: {
        "jest/no-conditional-expect": "off",
        "jest/valid-title": "off",
        "typescript/require-await": "off",
        "require-yield": "off",
        "typescript/unbound-method": "off",
        "no-bare-error/no-bare-error": "off",
        "no-body-ownership-ids/no-body-ownership-ids": "off",
        "no-raw-user-id-schema/no-raw-user-id-schema": "off",
        "no-untyped-updates/no-untyped-updates": "off",
        "no-unbranded-ownership-id-param/no-unbranded-ownership-id-param":
          "off",
        "no-unjustified-double-assertion/no-unjustified-double-assertion":
          "off",
        "no-raw-colors/no-raw-colors": "off",
        "no-physical-properties/no-physical-properties": "off",
        "security-guards/no-raw-filename-write": "off",
        "security-guards/no-unsanitized-href": "off",
        "vitest/no-focused-tests": "error",
        // Asymmetric matchers such as `expect.stringContaining()` and
        // `expect.any()` are typed `any`, so passing them to `toEqual` or
        // storing them in an expected-value object is allowed. Calling,
        // member access and returning `any` are still reported, matching
        // `unsafeAnyOverrides` in @stll/oxlint-config 4.0.0.
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/strict-boolean-expressions": "off",
      },
    },
    {
      // better-result boundary lint, part 1: enable on directories already
      // at zero violations.
      //
      // AGENTS.md mandates better-result Result types over throw/try-catch
      // outside explicit boundary modules. The non-boundary scope is
      // apps/api/src/lib/**, apps/api/src/handlers/**, apps/api/src/mcp/**,
      // apps/web/src/**, and packages/*/src/** minus the boundary list in the
      // next override.
      //
      // That scope holds far more throw sites and try/catch blocks than one
      // change can convert, so enabling both rules across the whole scope
      // would break CI outright. The list lives in
      // scripts/result-boundary-globs.ts and names the exact directories that
      // already have zero violations of both rules; every other in-scope
      // directory stays unlisted (rules default to off) until the
      // `throw-outside-boundary` and `try-catch-outside-boundary` ratchet
      // counters in scripts/ratchet.ts walk it to zero, at which point it
      // moves into the list. scripts/check-result-boundary-enrolment.ts makes
      // that move the default: an unlisted directory has to carry a written
      // opt-out reason.
      files: [...RESULT_CONVENTION_ENABLED_GLOBS],
      rules: {
        "result-boundary/no-throw-outside-boundary": "error",
        "result-boundary/no-try-catch-outside-boundary": "error",
      },
    },
    {
      // better-result boundary lint, part 1b: `Promise.reject(result.error)`
      // is a throw by another name. The web app has no other site, so the ban
      // covers all of it rather than only the zero-violation directories; a
      // TanStack query or mutation function unwraps with `readQueryResult`.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "result-boundary/no-rejected-result-error": "error",
      },
    },
    {
      // better-result boundary lint, part 1c: `Result.try(fn)` and
      // `Result.tryPromise(fn)` without a `catch` mapper wrap every failure
      // in `UnhandledException`, so a type test on that error never matches
      // what the callback threw. Test the cause instead, or map the failure.
      // Every file in scope, tests and scripts included: none is a boundary
      // for this.
      files: ["apps/api/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
      rules: {
        "result-boundary/no-wrapped-rejection-type-test": "error",
      },
    },
    {
      // better-result boundary lint, part 2: the boundary carve-out.
      //
      // These modules legitimately throw or catch: framework route mounts,
      // queue/worker entry points that must convert an uncaught exception
      // into a job failure, scripts run outside the request lifecycle, and
      // generated/test/fixture files. Scoped narrower than the enable list
      // above so it wins even for a boundary file that lives inside an
      // otherwise-enabled directory (e.g. a `routes.ts` under a clean
      // handler directory).
      files: RESULT_CONVENTION_EXCLUDE_GLOBS.filter(
        (glob) => glob !== DECLARATION_FILE_GLOB,
      ),
      rules: {
        "result-boundary/no-throw-outside-boundary": "off",
        "result-boundary/no-try-catch-outside-boundary": "off",
        "result-boundary/no-rejected-result-error": "off",
      },
    },
    {
      // @stll/cli is published to npm and must run under plain Node: the `Bun`
      // global is undefined there, so any `Bun.*` use in shipped source is a
      // runtime crash (Bun itself runs `node:*` natively, so the dev workflow
      // is unaffected). Ban the global in source that lands in `dist`; test
      // files run only under `bun test` and may use it.
      files: ["packages/cli/src/**/*.{ts,tsx}"],
      excludeFiles: ["packages/cli/src/**/*.test.ts"],
      rules: {
        "no-restricted-globals": [
          "error",
          {
            name: "Bun",
            message:
              "@stll/cli is published to npm and must run under plain Node; use node:* APIs (node:fs/promises, node:crypto, node:http, node:child_process) instead of the Bun global.",
          },
        ],
      },
    },
    {
      files: ["packages/business-registries/src/**/*.ts"],
      excludeFiles: [
        "packages/business-registries/src/**/*.test.ts",
        "packages/business-registries/src/shared/encode-registry-component.ts",
      ],
      rules: {
        "no-restricted-globals": [
          "error",
          {
            globals: [
              {
                name: "encodeURIComponent",
                message:
                  "Use encodeRegistryComponent from shared/encode-registry-component.js for registry URL components.",
              },
            ],
            checkGlobalObject: true,
          },
        ],
      },
    },
    {
      // Bare localeCompare is locale-nondeterministic (runtime default) and
      // rebuilds ICU tailoring per call; route through the cached collation
      // helper. Scoped to apps/web, apps/api, the repository and API scripts
      // (whose sorted output feeds committed baselines and CI reports, so it
      // must not depend on the runner's locale) and the helper's own package,
      // where the one legitimate bare call lives.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/api/src/**/*.ts",
        "apps/api/scripts/**/*.ts",
        "scripts/**/*.ts",
        "packages/collation/src/**/*.ts",
        ".oxlint-plugins/__fixtures__/require-cached-collator.fixture.ts",
      ],
      rules: {
        "require-cached-collator/require-cached-collator": [
          "error",
          {
            allowedFiles: ["packages/collation/src/collation.ts"],
          },
        ],
      },
    },
    {
      // Client-side "does this text match what the user typed" goes through
      // createSearchQueryMatcher / filterBySearchQuery in @stll/text-normalize/search-query-matcher,
      // which fold case, accents and ß/ł/ø alike in every UI locale; a
      // lowercase-only compare misses "Dvořák" for "dvorak". The decision
      // reader's find and query marks fold through the same key. The contact
      // import derives custom field ids from labels with stripDiacritics, an
      // id rather than a match, and ids already minted must not change. Tests
      // compute expected values independently of the owner, and the design
      // system's browser fixtures render primitives bare.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/mobile/src/**/*.{ts,tsx}",
        "packages/decision-reader/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-case-folded-search-match.fixture.tsx",
      ],
      excludeFiles: [
        "**/*.test.{ts,tsx}",
        "apps/web/src/routes/_protected.contacts/-import-candidate.ts",
        "packages/ui/src/components/fixtures/**",
      ],
      rules: {
        "no-case-folded-search-match/no-case-folded-search-match": "error",
      },
    },
    {
      // App chrome scrolls through ScrollArea, which owns the scrollbar's
      // width, states, and overlay behaviour; a raw overflow utility hands
      // that to the platform and two panes in the same shell then disagree.
      // The primitive itself has to use the native scroller it wraps, and a
      // test asserts on class strings rather than rendering chrome.
      files: [
        "apps/web/src/**/*.tsx",
        "apps/desktop/src/**/*.tsx",
        "packages/ui/src/**/*.tsx",
        "packages/workspace-ui/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-raw-overflow-scroll.fixture.tsx",
      ],
      excludeFiles: [
        "**/*.{test,spec}.tsx",
        "**/__tests__/**",
        "packages/ui/src/components/scroll-area.tsx",
        "packages/ui/src/components/horizontal-scroller.tsx",
      ],
      rules: {
        "no-raw-overflow-scroll/no-raw-overflow-scroll": "error",
      },
    },
    {
      // A multi-line textbox never shares a row with its controls, nor sits
      // under a control positioned over it: `ComposerFrame` lays a composer
      // out, the text over a control row once it needs a second line.
      files: [
        "apps/web/src/**/*.tsx",
        "apps/desktop/src/**/*.tsx",
        "apps/outlook/src/**/*.tsx",
        "packages/ui/src/**/*.tsx",
        "packages/workspace-ui/src/**/*.tsx",
        "packages/markdown-editor/src/**/*.tsx",
        "packages/mcp-apps/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-control-beside-textbox.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.tsx", "**/__tests__/**"],
      rules: {
        "no-control-beside-textbox/no-control-beside-textbox": "error",
      },
    },
    {
      // The same rule over React Native markup, read by React Native's
      // layout: a `View` is a column unless it says `flex-row`, so `flex`
      // alone is not a row there. The native `ComposerFrame` lays a phone
      // composer out.
      files: [
        "apps/mobile/src/**/*.tsx",
        "packages/ui/src/**/*.native.tsx",
        ".oxlint-plugins/__fixtures__/no-control-beside-textbox-native.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.tsx", "**/__tests__/**"],
      rules: {
        "no-control-beside-textbox/no-control-beside-textbox": [
          "error",
          { layout: "native" },
        ],
      },
    },
    {
      // A composer's draft attachments sit in `ComposerFrame`'s `attachments`
      // slot: inside the box, above the text, outside its scroll region, the
      // same on every composer. Tests mount the chips bare to drive them.
      files: [
        "apps/web/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/composer-attachments-in-frame.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.tsx", "**/__tests__/**"],
      rules: {
        "composer-attachments-in-frame/composer-attachments-in-frame": "error",
      },
    },
    {
      // A textbox's growth and scroll cap come from its primitive:
      // `ComposerFrame` caps a composer's text in its own scroll region and
      // `Textarea` grows a field to `maxRows`; on a phone the native
      // `ComposerFrame` caps the composer. Tests assert on class strings
      // rather than rendering a textbox.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        "apps/outlook/src/**/*.{ts,tsx}",
        "apps/extension/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        "packages/markdown-editor/src/**/*.{ts,tsx}",
        "packages/mcp-apps/src/**/*.{ts,tsx}",
        "apps/mobile/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-adhoc-textbox-growth.fixture.tsx",
      ],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        // The owner: `fieldSizing` and `maxRows` are its props, and it sets
        // the field-sizing and the row cap they name.
        "packages/ui/src/components/textarea.tsx",
      ],
      rules: {
        "no-adhoc-textbox-growth/no-adhoc-textbox-growth": "error",
      },
    },
    {
      // Corner radii name a step of one scale (DESIGN.md, Border Radius). The
      // design-system components are in scope: `shadcn/no-arbitrary-values`
      // is off there, so nothing else holds their radii to the scale.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/workspace-ui/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/radius-scale.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "radius-scale/radius-scale": "error",
      },
    },
    {
      // Right-click opens an object's own actions through EntityActions
      // (@stll/ui/entity-actions), which renders the object's actions button
      // and its right-click menu from one list and keeps the native menu for
      // Shift + right-click, editable text, links and selected text. The
      // sanctioned listeners are listed in the rule itself; a test fires
      // synthetic events rather than listening.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "apps/desktop/src/**/*.{ts,tsx}",
        ".oxlint-plugins/__fixtures__/no-raw-context-menu.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**"],
      rules: {
        "no-raw-context-menu/no-raw-context-menu": "error",
      },
    },
    {
      // Public-site addresses come from @stll/api-contract/public-site, whose
      // paths apps/landing/src/lib/public-site-links.test.ts proves against
      // the pages the site builds.
      files: PUBLIC_SITE_LINK_FILES,
      excludeFiles: PUBLIC_SITE_LINK_EXCLUDES,
      rules: {
        "public-site-links/no-public-site-literal": "error",
      },
    },
    {
      // An in-app path goes through the router's Link, typed against the
      // route tree; a raw anchor path is never checked.
      files: ["apps/web/src/**/*.tsx"],
      excludeFiles: ["**/*.{test,spec}.tsx", "**/__tests__/**"],
      rules: {
        "public-site-links/no-raw-in-app-href": "error",
      },
    },
    {
      // Touch screens have no hover, so a control that is transparent until
      // hovered never appears on a phone or tablet. Whatever hides until
      // hover says what coarse pointers see instead.
      files: [
        "apps/web/src/**/*.tsx",
        "apps/desktop/src/**/*.tsx",
        "packages/ui/src/**/*.tsx",
        "packages/workspace-ui/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-hover-only-reveal.fixture.tsx",
      ],
      excludeFiles: ["**/*.{test,spec}.tsx", "**/__tests__/**"],
      rules: {
        "no-hover-only-reveal/no-hover-only-reveal": "error",
      },
    },
    {
      // Surfaces that render through @stll/ui never hand-roll the native
      // markup one of its components wraps (a role="switch" button, a raw
      // <select>, a title tooltip); each rule names the import to use. The
      // design system renders that markup itself and is not in this scope;
      // tests render bare harness markup.
      files: [...DESIGN_SYSTEM_CONSUMER_FILES],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
      ],
      rules: Object.fromEntries(
        NO_NATIVE_UI_RULE_IDS.map((rule) => [rule, "error"] as const),
      ),
    },
    // The files a registry row names as owners of the markup, with its reason.
    ...nativeOwnerScopes(),
    {
      // A control never contains another control, and neither that rule nor
      // no-native-button can be waived (UNWAIVABLE_RULES in
      // .oxlint-plugins/suppression-hygiene.ts). The design system is in
      // scope for nesting: it composes controls too.
      files: [...DESIGN_SYSTEM_CONSUMER_FILES, "packages/ui/src/**/*.tsx"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
      ],
      rules: {
        "no-nested-interactive/no-nested-interactive": "error",
      },
    },
    {
      files: [...DESIGN_SYSTEM_CONSUMER_FILES, "packages/ui/src/**/*.tsx"],
      excludeFiles: ["**/__fixtures__/**"],
      rules: {
        "suppression-hygiene/no-unwaivable-suppression": "error",
      },
    },
    {
      // The React Native app renders through @stll/ui's native renderers
      // (`<component>.native.tsx`) and never the React Native component one
      // of them replaces (a raw Pressable, ActivityIndicator, Modal or Text).
      // Only components with a native renderer have a rule here. Tests render
      // bare harness markup.
      files: [...REACT_NATIVE_CONSUMER_FILES],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
      ],
      rules: Object.fromEntries(
        NO_NATIVE_UI_REACT_NATIVE_RULE_IDS.map(
          (rule) => [rule, "error"] as const,
        ),
      ),
    },
    {
      // A plain Button draws no box, so its className only places it; the
      // look belongs to its content or to a variant. Its own scope: the
      // design pass (oxlint.design.config.ts) copies the scope above, and
      // this rule carries no backlog to measure there.
      files: [...DESIGN_SYSTEM_CONSUMER_FILES],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
      ],
      rules: {
        "plain-button-placement-only/plain-button-placement-only": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
      ],
      rules: {
        "disabled-switch-needs-reason/disabled-switch-needs-reason": "error",
        "require-entity-actions-row/require-entity-actions-row": "error",
        "require-panel-query-activation/require-panel-query-activation":
          "error",
        "require-timestamp-tooltip/require-timestamp-tooltip": "error",
      },
    },
    {
      files: [
        ".oxlint-plugins/__fixtures__/decision-bar-owns-choices.fixture.tsx",
      ],
      rules: {
        "decision-bar-owns-choices/decision-bar-owns-choices": "error",
      },
    },
    {
      // Fixture pages draw a popup to measure it, not to offer a choice.
      files: ["apps/**/*.tsx", "packages/**/*.tsx"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
        "packages/ui/src/components/fixtures/**",
      ],
      rules: {
        "decision-bar-owns-choices/decision-bar-owns-choices": "error",
        "no-single-item-menu/no-single-item-menu": "error",
      },
    },
    {
      // Every surface that renders a SettingsRow: web, desktop and the
      // shared packages, so an on/off setting reads the same everywhere.
      files: ["apps/**/*.tsx", "packages/**/*.tsx"],
      excludeFiles: [
        "**/*.{test,spec}.{ts,tsx}",
        "**/__tests__/**",
        "**/__fixtures__/**",
      ],
      rules: {
        "no-checkbox-in-settings-row/no-checkbox-in-settings-row": "error",
      },
    },
    {
      // `shadcn/no-restyle` judges a className by reading its classes. An
      // identifier imported from another module is opaque to it, so the
      // restyle it exists to catch ships unreported. Scoped to apps/web:
      // packages/ui composes its own class constants by design.
      files: [
        "apps/web/src/**/*.tsx",
        ".oxlint-plugins/__fixtures__/no-imported-class-constant.fixture.tsx",
      ],
      rules: {
        "no-imported-class-constant/no-imported-class-constant": "error",
      },
    },
    {
      files: ["apps/web/src/**/*.{ts,tsx}", "apps/api/src/mcp/**/*.{ts,tsx}"],
      rules: { "require-contract-domains/require-contract-domains": "error" },
    },
    {
      files: [
        "apps/web/src/lib/schema.ts",
        "apps/web/src/lib/organization/role-assignment.logic.ts",
        "apps/web/src/components/auth/password-sign-in-form.tsx",
        "apps/web/src/components/auth/sign-in-panel.tsx",
        "apps/web/src/components/organization/invite-member-dialog.tsx",
        "apps/web/src/routes/auth/-error.page.tsx",
      ],
      rules: {
        "require-valibot-message/require-valibot-message": "error",
      },
    },
    ...colourExemptionOverrides,
    ...fixtureRuleOverrides,
    // Last: oxlint resolves overrides by replacement, so a scope that enables
    // a tracked rule after this point would hand it back to a backlog file.
    ...designLintBacklogOverrides(designLintBaseline),
  ],
} satisfies LintConfig;

export default withCanonicalDisableRuleIds(config);
