// Design-system lint policy: the `@shadcn/lint` rules loaded through the
// Ultracite `shadcn` preset, plus the local rules whose debt is ratcheted
// beside them. Both `oxlint.config.ts` (the repository lint) and
// `lint/design/oxlint.config.ts` (the rule-only pass the backlog guard runs) spread
// these exports, so the policy cannot drift between the two.
//
// Three of the six upstream rules overlap guards this repository already
// enforces. Each overlap is resolved to one owner rather than blended:
//   no-unknown-classes → `tailwindcss/no-unknown-classes`. That rule resolves
//     the Tailwind entry point per workspace (`settings.tailwindcss`), while
//     the shadcn rule reads each package's `components.json` theme; the
//     `packages/ui` theme file declares tokens only, so every core utility
//     there reads as unknown.
//   no-inline-styles → `no-inline-style-colors`. Colour in `style` is the
//     defect; width, height, and transform values there are the dynamic
//     sizing path (virtualised lists, resizable panes) and stay allowed.
//   no-raw-colors (classes) → `no-raw-colors/no-raw-colors` from
//     `@stll/oxlint-config`. The shadcn rule keeps the SVG attribute surface
//     (`fill`, `stroke`, `stopColor`) that the class rule does not read.

import type { LintPlugin, LintRules, LintScope } from "./lint-config.ts";

const SHADCN_PLUGIN = "shadcn";

/**
 * The preset registers the plugin too; both configs declare it themselves so
 * dependency analysis reads the package off the config it inspects.
 */
export const SHADCN_LINT_JS_PLUGINS = [
  { name: SHADCN_PLUGIN, specifier: "@shadcn/lint" },
] satisfies LintPlugin[];

/**
 * Shared UI style ownership plugins from `@stll/oxlint-plugin`, loaded via
 * local `.mjs` re-exports for the reason `stella-lowercase-plugin.mjs` gives.
 */
export const UI_STYLE_OWNERSHIP_BACKLOG_JS_PLUGINS = [
  "./scripts/oxlint-presets/no-raw-backdrop-filter-plugin.mjs",
  "./scripts/oxlint-presets/no-raw-shadow-plugin.mjs",
  "./scripts/oxlint-presets/text-scale-plugin.mjs",
] as const;

export const UI_STYLE_OWNERSHIP_JS_PLUGINS = [
  ...UI_STYLE_OWNERSHIP_BACKLOG_JS_PLUGINS,
  "./scripts/oxlint-presets/no-raw-easing-plugin.mjs",
  "./scripts/oxlint-presets/no-adhoc-loader-plugin.mjs",
  "./scripts/oxlint-presets/no-thinned-neutral-plugin.mjs",
] as const;

export const UI_STYLE_OWNERSHIP_BACKLOG_RULES = {
  "no-raw-backdrop-filter/no-raw-backdrop-filter": "error",
  "no-raw-shadow/no-raw-shadow": "error",
  "text-scale/text-scale": "error",
} satisfies LintRules;

export const UI_STYLE_OWNERSHIP_CLEAN_RULES = {
  "no-raw-easing/no-raw-easing": "error",
  "no-adhoc-loader/no-adhoc-loader": [
    "error",
    {
      ownerFiles: [
        {
          path: "packages/ui/src/components/loader.tsx",
          reason:
            "Shared Loader primitive owns the spinner markup and animation.",
        },
      ],
    },
  ],
  "no-thinned-neutral/no-thinned-neutral": [
    "error",
    {
      ownerFiles: [
        {
          path: "packages/ui/src/components/button-classes.ts",
          reason:
            "Secondary button hover and press fills stay distinct from the rest fill.",
        },
        {
          path: "packages/ui/src/components/button.native-classes.ts",
          reason:
            "Native secondary button press fill stays distinct from the rest fill.",
        },
        {
          path: "packages/ui/src/components/control-face.tsx",
          reason:
            "Split button uses a three-step active state (muted, hover accent, active accent/80).",
        },
        {
          path: "packages/ui/src/components/list.tsx",
          reason:
            "List items use three distinct states (chosen, hover, current).",
        },
        {
          path: "packages/ui/src/components/table-shell.tsx",
          reason:
            "Sticky frosted table header band combines soft-surface with bg-muted/80.",
        },
        {
          path: "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/calendar/calendar-day-cell.tsx",
          reason:
            "Calendar grid uses three ground shading tiers (out-of-month, muted month, weekend).",
        },
      ],
    },
  ],
} satisfies LintRules;

export const UI_STYLE_OWNERSHIP_RULES = {
  ...UI_STYLE_OWNERSHIP_BACKLOG_RULES,
  ...UI_STYLE_OWNERSHIP_CLEAN_RULES,
} satisfies LintRules;

const UI_STYLE_OWNERSHIP_FILES = [
  "apps/**/*.{ts,tsx}",
  "packages/**/*.{ts,tsx}",
];

export const UI_STYLE_OWNERSHIP_SCOPES = [
  {
    files: UI_STYLE_OWNERSHIP_FILES,
    rules: UI_STYLE_OWNERSHIP_BACKLOG_RULES,
  },
  {
    files: UI_STYLE_OWNERSHIP_FILES,
    rules: UI_STYLE_OWNERSHIP_CLEAN_RULES,
  },
] satisfies readonly LintScope[];

/**
 * Function shape limits: how many independent branches, lines, and positional
 * parameters one function may carry before it has to be split. They ride the
 * same backlog as the rules below for the same reason the API size bounds do:
 * a finding is a property of one function, which only the rule can measure.
 *
 * `complexity` counts a `switch` once (the `modified` variant): an exhaustive
 * switch over a union is one decision, and splitting it by case only scatters
 * the dispatch. Components get a longer body than other functions because
 * their markup is part of the function.
 */
const SIZE_LINT_FUNCTION_LINES = 200;
const SIZE_LINT_COMPONENT_LINES = 300;

const SIZE_LINT_BACKLOG_RULES = [
  "eslint/complexity",
  "eslint/max-lines-per-function",
] as const;

type SizeLintBacklogRule = (typeof SIZE_LINT_BACKLOG_RULES)[number];

type SizeLintRule = SizeLintBacklogRule | "eslint/max-params";

type SizeLintRuleMap = Record<SizeLintRule, LintRules[string]>;

const sizeLintFunctionLines = (max: number) =>
  [
    "error",
    { max, skipBlankLines: true, skipComments: true },
  ] satisfies LintRules[string];

export const SIZE_LINT_RULES = {
  "eslint/complexity": ["error", { max: 30, variant: "modified" }],
  "eslint/max-lines-per-function": sizeLintFunctionLines(
    SIZE_LINT_FUNCTION_LINES,
  ),
  "eslint/max-params": ["error", 4],
} satisfies SizeLintRuleMap;

/**
 * What a file outside the limits still gets: the backlog files and tests. The
 * complexity ceiling is the cap that held before the limits were ratcheted,
 * so no function anywhere can grow past it.
 */
const SIZE_LINT_CEILINGS = {
  "eslint/complexity": ["error", 50],
  "eslint/max-lines-per-function": "off",
  "eslint/max-params": "off",
} satisfies SizeLintRuleMap;

/** The measuring pass counts nothing in the exempt files. */
export const SIZE_LINT_UNMEASURED = {
  "eslint/complexity": "off",
  "eslint/max-lines-per-function": "off",
  "eslint/max-params": "off",
} satisfies SizeLintRuleMap;

/**
 * Tests are sequences of cases, not units to split: a `describe` block is as
 * long as its cases, and a fixture builder takes what the case varies.
 */
const SIZE_LINT_EXEMPT_FILES = [
  "**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs}",
  "**/*.type-test.ts",
  "**/{test,tests,__tests__,__fixtures__,e2e}/**",
];

/**
 * The scopes both passes share. `exempt` is what the exempt files get: the
 * ceilings in the repository lint, nothing in the measuring pass, which
 * would otherwise count the ceiling's findings as backlog.
 */
export const sizeLintPolicyOverrides = (
  exempt: SizeLintRuleMap,
): LintScope[] => [
  {
    files: ["**/*.tsx"],
    rules: {
      "eslint/max-lines-per-function": sizeLintFunctionLines(
        SIZE_LINT_COMPONENT_LINES,
      ),
    },
  },
  { files: SIZE_LINT_EXEMPT_FILES, rules: exempt },
];

export const SIZE_LINT_POLICY_OVERRIDES =
  sizeLintPolicyOverrides(SIZE_LINT_CEILINGS);

/**
 * The `no-native-ui` rules (one per `@stll/ui` component that wraps native
 * markup, from `.oxlint-plugins/no-native-ui-registry.ts`) that product code
 * still breaks. A rule with no offenders is not listed: it is an error across
 * its whole scope.
 */
// No backlog for no-native-button: it cannot be waived
// (UNWAIVABLE_RULES in .oxlint-plugins/suppression-hygiene.ts).
const NO_NATIVE_UI_BACKLOG_RULES = [
  "no-native-ui/no-native-dialog",
  "no-native-ui/no-native-select",
  "no-native-ui/no-native-table",
] as const;

/**
 * Rules whose merged-code debt is carried by `scripts/design-lint-baseline.json`.
 *
 * `require-bounded-request-schema` and `no-unbounded-response-body` are not
 * design rules: they are API size-bound guards whose findings need scope
 * analysis, so no lexical `scripts/ratchet.ts` counter can measure them.
 * `no-computed-key-record-assignment` resolves its receiver by scope for the
 * same reason, and `exhaustive-union-map` finds a map's lookups through the
 * same scope analysis. They, and the function shape limits above, ride this per-file,
 * oxlint-measured backlog because it is the one debt mechanism that counts
 * with the rule itself.
 */
export const DESIGN_LINT_BACKLOG_RULES = [
  "shadcn/no-restyle",
  "shadcn/no-arbitrary-values",
  "no-raw-backdrop-filter/no-raw-backdrop-filter",
  "no-raw-shadow/no-raw-shadow",
  "text-scale/text-scale",
  "no-raw-overflow-scroll/no-raw-overflow-scroll",
  "no-raw-context-menu/no-raw-context-menu",
  "no-direct-status-set/no-direct-status-set",
  "require-polite-publisher-fetch/require-polite-publisher-fetch",
  ...NO_NATIVE_UI_BACKLOG_RULES,
  ...SIZE_LINT_BACKLOG_RULES,
] as const;

export type DesignLintBacklogRule = (typeof DESIGN_LINT_BACKLOG_RULES)[number];

/** Per rule, the files still carrying findings and how many each carries. */
export type DesignLintBacklog = Record<
  DesignLintBacklogRule,
  Record<string, number>
>;

const pluginOf = (rule: DesignLintBacklogRule): string =>
  rule.slice(0, rule.indexOf("/"));

const ruleOf = (rule: DesignLintBacklogRule): string =>
  rule.slice(rule.indexOf("/") + 1);

/**
 * `oxlint --format=json` names a finding `plugin(rule)`, for the external
 * shadcn plugin and a local module alike. Derived from the rule ids so the
 * report cannot be read against a different set than the one enabled.
 */
export const DESIGN_LINT_RULE_BY_DIAGNOSTIC_CODE: ReadonlyMap<
  string,
  DesignLintBacklogRule
> = new Map(
  DESIGN_LINT_BACKLOG_RULES.map(
    (rule) => [`${pluginOf(rule)}(${ruleOf(rule)})`, rule] as const,
  ),
);

/**
 * The plugins the baseline tracks. A diagnostic from one of them that is not
 * in the map above is a rule that was enabled without a ratchet decision, so
 * the guard fails on it rather than dropping it.
 */
export const DESIGN_LINT_TRACKED_PLUGINS: ReadonlySet<string> = new Set(
  DESIGN_LINT_BACKLOG_RULES.map(pluginOf),
);

const LOCAL_PLUGIN_PREFIX = "./.oxlint-plugins/";
const LOCAL_PLUGIN_SUFFIX = ".ts";

/**
 * A `jsPlugins` entry of `oxlint.config.ts` that carries a tracked local rule.
 * The design pass selects its plugins out of the repository config rather than
 * repeating the specifiers, so it can only load what the repository loads.
 */
export const isDesignLintLocalPlugin = (entry: unknown): entry is string =>
  typeof entry === "string" &&
  entry.startsWith(LOCAL_PLUGIN_PREFIX) &&
  entry.endsWith(LOCAL_PLUGIN_SUFFIX) &&
  DESIGN_LINT_TRACKED_PLUGINS.has(
    entry.slice(LOCAL_PLUGIN_PREFIX.length, -LOCAL_PLUGIN_SUFFIX.length),
  );

const SIZE_LINT_RULE_IDS: ReadonlySet<string> = new Set(
  SIZE_LINT_BACKLOG_RULES,
);

const isSizeLintRule = (rule: string): rule is SizeLintBacklogRule =>
  SIZE_LINT_RULE_IDS.has(rule);

/**
 * The tracked rules this repository implements, as opposed to the preset's
 * and the core size limits, which both passes configure from this module.
 */
const DESIGN_LINT_LOCAL_RULES: ReadonlySet<string> = new Set(
  DESIGN_LINT_BACKLOG_RULES.filter(
    (rule) => pluginOf(rule) !== SHADCN_PLUGIN && !isSizeLintRule(rule),
  ),
);

/**
 * An `overrides` entry of `oxlint.config.ts` that switches a tracked local
 * rule on. The design pass reuses those scopes so it measures the files the
 * repository lint reads, no others. The severity is what separates a scope
 * from a backlog entry: `designLintBacklogOverrides` turns the same rules off
 * over the files this pass exists to re-measure.
 */
export const isDesignLintLocalRuleScope = (override: LintScope): boolean =>
  Object.entries(override.rules ?? {}).some(
    ([rule, severity]) =>
      DESIGN_LINT_LOCAL_RULES.has(rule) && severity !== "off",
  );

export const SHADCN_LINT_RULES = {
  "shadcn/no-restyle": [
    "error",
    {
      allow: [
        "layout",
        // Reveal-on-hover: a row shows its actions when hovered or focused.
        // Whether a control is visible is the caller's concern, like `hidden`.
        "opacity-0",
        "opacity-100",
        "transition-opacity",
      ],
      contracts: [
        // Glyphs from `@stll/ui/icons` are plain svgs the caller sizes,
        // colours and animates. `ignoreImports` covers a direct use; this
        // covers a wrapper that forwards className to one (EntityKindIcon,
        // DocumentIcon), which the wrapper analysis resolves without it. The
        // package's own components named `…Icon` are excluded here, and a
        // later contract (DirectionalIcon) wins over this one.
        {
          pattern:
            "^(?!(?:DiscordLogo|GitHubLogo|LandingRow)Icon$)[A-Z]\\w*Icon$",
          allow: ["*"],
        },
        // Bidi isolation wrappers around caller text: the caller owns the
        // type and colour, the component owns only `unicode-bidi`.
        {
          pattern: "^(?:BidiText|UserText)$",
          allow: ["layout", "typography", "color"],
        },
        // Truncation around the caller's own element (a span, a paragraph, a
        // chip): the caller owns how it looks, the component owns only how
        // the text is cut, so it takes every class but the ones that cut.
        {
          pattern: "^TruncatedText$",
          allow: ["*"],
          deny: ["truncate", "text-ellipsis", "text-clip", "line-clamp-*"],
        },
        // A placeholder mirrors the shape of the content it stands in for.
        { pattern: "^Skeleton$", allow: ["layout", "shape"] },
        // RTL-flipping wrapper around an icon: the caller owns the icon's
        // colour and its transition (rotating chevrons).
        {
          pattern: "^DirectionalIcon$",
          allow: ["layout", "color", "motion"],
        },
        // A column sets its reading edge through align or numeric. Keep
        // responsive layout changes on the content inside the cell.
        {
          pattern: "^(?:TableCell|TableHead)$",
          allow: ["layout", "typography", "color"],
          deny: [
            "text-left",
            "text-right",
            "text-start",
            "text-center",
            "text-end",
          ],
        },
        { pattern: "^Label$", allow: ["layout", "typography"] },
        // Layout containers: how their children stack is the caller's
        // layout, like the `flex-col` it sits next to.
        {
          pattern: "^(?:DialogPanel|FramePanel|Form|Field)$",
          allow: ["layout", "gap", "gap-x", "gap-y", "space-x", "space-y"],
        },
        // Code-shaped values (keys, identifiers) read in the monospace face.
        {
          pattern: "^(?:Input|InputGroupInput|SecretInput|Textarea)$",
          allow: ["layout", "font-mono"],
        },
      ],
    },
  ],
  "shadcn/no-arbitrary-values": [
    "error",
    {
      allow: [
        "layout",
        // The border-offset idiom DESIGN.md documents: inner spacing minus
        // the 1px border so content aligns with unbordered siblings.
        "*-[calc(--spacing(*)-1px)]",
        // The legal reader scales its type with a user setting.
        "text-[calc(*var(--reader-text-scale))]",
        // A CSS variable is a token reference, not a raw value.
        "*-[var(--*)]",
        // Transition property lists have no token form.
        "transition-[*]",
        "rounded-[inherit]",
        // Marker bar beside quoted or highlighted passages; no 3px step exists.
        "border-s-[3px]",
      ],
    },
  ],
  // Off: the tree hoists class constants and forwards `className` props
  // through wrappers by convention, which is all this rule can report.
  "shadcn/require-static-classes": "off",
  // SVG attributes only: `deny: []` exempts every class, which
  // `no-raw-colors/no-raw-colors` owns, and leaves the attribute checks on.
  "shadcn/no-raw-colors": ["error", { deny: [] }],
  "shadcn/no-inline-styles": "off",
  "shadcn/no-unknown-classes": "off",
} satisfies LintRules;

export const SHADCN_LINT_SETTINGS = {
  // The icon module re-exports lucide glyphs, which take their colour, size
  // and motion from the caller's className like any svg; they are not
  // design-system components with a contract of their own.
  ignoreImports: ["^@stll/ui/icons$", "^(?:\\.\\.?/)+icons$"],
  note: "Design rules: DESIGN.md, Component Conventions.",
} as const;

/**
 * Third-party brand artwork (file-type, sign-in provider, AI provider, and
 * chat-client logos and window mockups), drawn in the owner's colours rather
 * than the theme's. Both the SVG attribute check below and
 * `no-raw-color-literals` exempt exactly these files.
 */
export const THIRD_PARTY_ARTWORK_FILES = [
  "apps/landing/src/components/react/previews/CliMcpPreview.tsx",
  "packages/ui/src/components/brand-icons.shared.ts",
  "packages/ui/src/components/brand-icons.tsx",
  "packages/ui/src/components/document-mark.shared.ts",
] as const;

export const SHADCN_LINT_POLICY_OVERRIDES = [
  {
    // Plugin fixtures are inputs for the local rules' tests, written to
    // trigger those rules; they are not product markup.
    files: [".oxlint-plugins/__fixtures__/**"],
    rules: {
      "shadcn/no-arbitrary-values": "off",
      "shadcn/no-raw-colors": "off",
      "shadcn/no-restyle": "off",
    },
  },
  {
    // The design-system components themselves: they restyle sibling
    // components and need structural arbitrary values. The preset's
    // `**/components/ui/**` override does not match this layout.
    files: ["packages/ui/src/components/**"],
    rules: {
      "shadcn/no-arbitrary-values": "off",
      "shadcn/no-restyle": "off",
    },
  },
  {
    // Pixel mockups of the product on the marketing site: miniature type,
    // clamp() sizes, and their own theme. Outside the design system.
    files: ["apps/landing/src/components/react/previews/**"],
    rules: { "shadcn/no-arbitrary-values": "off" },
  },
  {
    // Third-party brand artwork is drawn in the owner's colours, not the theme's.
    files: [...THIRD_PARTY_ARTWORK_FILES],
    rules: { "shadcn/no-raw-colors": "off" },
  },
] as const satisfies readonly LintScope[];

/**
 * What the measuring pass enables: the tracked shadcn rules under the same
 * options the repository lint uses, and nothing else from the preset. A
 * diagnostic the baseline script cannot map is then a rule that arrived
 * without a ratchet decision, which it reports instead of dropping. The
 * local rules are scoped by file in `oxlint.config.ts`, and the design config
 * reuses those overrides, so they stay off at the top level here. The size
 * limits apply everywhere outside `sizeLintPolicyOverrides`' exempt files.
 */
export const DESIGN_LINT_MEASURED_RULES = {
  ...SIZE_LINT_RULES,
  "eslint/max-params": "off",
  "shadcn/no-restyle": SHADCN_LINT_RULES["shadcn/no-restyle"],
  "shadcn/no-arbitrary-values": SHADCN_LINT_RULES["shadcn/no-arbitrary-values"],
  "shadcn/no-raw-colors": "off",
  "shadcn/no-inline-styles": "off",
  "shadcn/no-unknown-classes": "off",
  "shadcn/require-static-classes": "off",
  "no-raw-backdrop-filter/no-raw-backdrop-filter": "off",
  "no-raw-shadow/no-raw-shadow": "off",
  "text-scale/text-scale": "off",
  "no-raw-overflow-scroll/no-raw-overflow-scroll": "off",
  "no-raw-context-menu/no-raw-context-menu": "off",
  "no-direct-status-set/no-direct-status-set": "off",
  "require-polite-publisher-fetch/require-polite-publisher-fetch": "off",
  ...Object.fromEntries(
    NO_NATIVE_UI_BACKLOG_RULES.map((rule) => [rule, "off"] as const),
  ),
} satisfies LintRules &
  Record<keyof typeof SHADCN_LINT_RULES, LintRules[string]>;

/**
 * One override per backlog rule switching it off in the files the baseline
 * still lists; a size limit drops to its ceiling there instead. `scripts/
 * design-lint-baseline.ts --check` holds each file's count at the baseline and
 * prunes files that reach zero, so this list only shrinks; a file
 * outside it is linted in full. It is spread last in `oxlint.config.ts`:
 * oxlint resolves overrides by replacement, so a later scope that enables a
 * tracked rule would hand it back to a backlog file.
 */
export const designLintBacklogOverrides = (
  backlog: DesignLintBacklog,
): LintScope[] =>
  DESIGN_LINT_BACKLOG_RULES.flatMap((rule) => {
    const files = Object.keys(backlog[rule]).toSorted();
    const severity = isSizeLintRule(rule) ? SIZE_LINT_CEILINGS[rule] : "off";
    return files.length === 0 ? [] : [{ files, rules: { [rule]: severity } }];
  });
