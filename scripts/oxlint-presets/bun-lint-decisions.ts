import { panic } from "better-result";

import type { LintConfig } from "../lint-config.ts";

type Decision = { scope: "all" | "test" | "react" | "off"; reason: string };

// Additional native IDs share policy only where they have the same enforcement scope and rationale.
const groups = [
  {
    scope: "all",
    reason: "Stop a derived count from throwing on unexpectedly short inputs.",
    rules: ["bun/no-negative-repeat-count"],
  },
  {
    scope: "all",
    reason: "Count separators without allocating every substring.",
    rules: ["bun/no-array-just-to-count"],
  },
  {
    scope: "all",
    reason:
      "Native addons must load only on platforms and paths that use them.",
    rules: ["bun/no-eager-native-addon"],
  },
  {
    scope: "all",
    reason:
      "Child processes and streams can fail asynchronously after construction.",
    rules: ["bun/no-unhandled-emitter-errors"],
  },
  {
    scope: "all",
    reason:
      "Property failures must replay from the supplied seed, including in helper modules.",
    rules: ["bun/fast-check-no-unseeded-random"],
  },
  {
    scope: "all",
    reason: "Bound network waits even when a call goes through Axios.",
    rules: ["bun/axios-no-unbounded-requests"],
  },
  {
    scope: "react",
    reason:
      "Nested interactive elements change browser parsing and event targets.",
    rules: ["bun/jsx-no-forbidden-nesting"],
  },
  {
    scope: "off",
    reason: "Bun fmt already owns formatting, including staged fixes.",
    rules: ["bun/format", "prettier/prettier"],
  },
  {
    scope: "off",
    reason:
      "Suppression comments use the prefix understood by their owning tool.",
    rules: ["bun/consistent-directive-prefix"],
  },
  {
    scope: "off",
    reason:
      "Requires a list of module and brand pairs. A bare severity matches nothing.",
    rules: ["bun/no-cast-to-brand"],
  },
  {
    scope: "off",
    reason:
      "Require Windows-specific process options only in GUI launchers. Shell tools intentionally inherit console behaviour.",
    rules: ["bun/no-console-window-flash"],
  },
  {
    scope: "off",
    reason:
      "CLI inputs and repository scripts intentionally resolve paths from the invoking directory.",
    rules: ["bun/no-cwd-dependent-path", "bun/prefer-url-for-sibling-files"],
  },
  {
    scope: "off",
    reason:
      "Bootstrap modules and preloads start imports and read configuration by design. The environment ownership rule checks individual boundaries.",
    rules: [
      "bun/no-eager-dynamic-import",
      "bun/no-env-at-module-scope",
      "bun/no-side-effects-on-import",
    ],
  },
  {
    scope: "off",
    reason:
      "Container paths, Unix fixtures and workflow commands deliberately name their target platform.",
    rules: ["bun/no-literal-temp-dir", "bun/no-unportable-commands"],
  },
  {
    scope: "off",
    reason:
      "These syntax changes preserve semantics and do not enforce a project invariant.",
    rules: ["bun/no-redundant-catch-type", "bun/no-useless-spread-fallback"],
  },
  {
    scope: "off",
    reason: "Text bans require an explicit policy and target scope.",
    rules: ["bun/no-restricted-text"],
  },
  {
    scope: "off",
    reason:
      "Web modules cannot use Bun.sleep and tests use deterministic clocks.",
    rules: ["bun/prefer-builtin-sleep"],
  },
  {
    scope: "off",
    reason: "Explicit package entry points preserve workspace ownership.",
    rules: ["bun/prefer-local-module"],
  },
  {
    scope: "off",
    reason:
      "The fetch timeout guard also covers composed and caller-provided cancellation signals.",
    rules: ["bun/prefer-timeout-signal"],
  },
  {
    scope: "off",
    reason:
      "The ref mirror guard distinguishes writes during render from synchronization after commit.",
    rules: ["bun/react-no-latest-value-ref"],
  },
  {
    scope: "off",
    reason:
      "Local render helpers and React namespace imports are supported component patterns.",
    rules: [
      "bun/react-no-local-render-helpers",
      "bun/react-no-namespace-hooks",
    ],
  },
  {
    scope: "off",
    reason:
      "A replacement value can intentionally use the state captured by the event handler.",
    rules: ["bun/react-prefer-updater-function"],
  },
  {
    scope: "off",
    reason:
      "Eager schema construction validates module invariants at startup. Lazy recursion is schema-specific.",
    rules: ["bun/zod-prefer-lazy-schema"],
  },
  {
    scope: "test",
    reason: "Catch tests that silently stop running or narrow the suite.",
    rules: [
      "bun:test/no-commented-out-tests",
      "bun:test/no-focused-tests",
      "bun:test/no-test-prefixes",
    ],
  },
  {
    scope: "test",
    reason: "Keep discovery, titles and test lifecycle unambiguous.",
    rules: [
      "bun:test/no-duplicate-hooks",
      "bun:test/no-export",
      "bun:test/no-identical-title",
      "bun:test/valid-describe-callback",
      "bun:test/valid-title",
    ],
  },
  {
    scope: "test",
    reason: "Prevent early completion and ambiguous async assertions.",
    rules: [
      "bun:test/no-done-callback",
      "bun:test/no-test-return-statement",
      "bun:test/no-unneeded-async-expect-function",
      "bun:test/valid-expect-in-promise",
    ],
  },
  {
    scope: "test",
    reason: "Require observable assertions with stable expectations.",
    rules: [
      "bun:test/no-standalone-expect",
      "bun:test/valid-expect",
      "bun:test/require-to-throw-message",
      "bun:test/no-interpolation-in-snapshots",
    ],
  },
  {
    scope: "off",
    reason:
      "Platform and database suites intentionally gate cases. The test hygiene rule validates permitted skips.",
    rules: [
      "bun:test/no-disabled-tests",
      "bun:test/no-conditional-tests",
      "bun:test/warn-todo",
    ],
  },
  {
    scope: "off",
    reason:
      "Property commands and stateful harnesses branch on the observed outcome and assert through helpers.",
    rules: [
      "bun:test/expect-expect",
      "bun:test/no-conditional-expect",
      "bun:test/no-conditional-in-test",
      "bun:test/prefer-ending-with-an-expect",
      "bun:test/prefer-expect-assertions",
    ],
  },
  {
    scope: "off",
    reason:
      "The runner owns test deadlines. Individual suites override them only for measured exceptions.",
    rules: ["bun:test/require-test-timeout"],
  },
  {
    scope: "off",
    reason:
      "Fixtures use both top-level setup and lifecycle hooks depending on isolation needs.",
    rules: [
      "bun:test/no-hooks",
      "bun:test/require-hook",
      "bun:test/require-top-level-describe",
      "bun:test/prefer-hooks-in-order",
      "bun:test/prefer-hooks-on-top",
    ],
  },
  {
    scope: "off",
    reason:
      "No repository-wide limit applies to assertions, nested suites or generated snapshots.",
    rules: [
      "bun:test/max-expects",
      "bun:test/max-nested-describe",
      "bun:test/no-large-snapshots",
    ],
  },
  {
    scope: "off",
    reason: "Matcher and method bans need specific unsupported API names.",
    rules: [
      "bun:test/no-restricted-jest-methods",
      "bun:test/no-restricted-matchers",
    ],
  },
  {
    scope: "off",
    reason:
      "Promise matchers conflict with the test hygiene rule requiring explicit await.",
    rules: ["bun:test/prefer-expect-resolves"],
  },
  {
    scope: "off",
    reason:
      "Type inference and structural doubles preserve mock signatures without explicit generics.",
    rules: ["bun:test/require-mock-type-parameters"],
  },
  {
    scope: "off",
    reason: "Test discovery supports several file names and test helpers.",
    rules: ["bun:test/consistent-test-filename", "bun:test/consistent-test-it"],
  },
  {
    scope: "off",
    reason: "Formatter and test authors own layout, titles and table style.",
    rules: [
      "bun:test/padding-around-after-all-blocks",
      "bun:test/padding-around-test-blocks",
      "bun:test/prefer-describe-function-title",
      "bun:test/prefer-each",
      "bun:test/prefer-lowercase-title",
      "bun:test/prefer-snapshot-hint",
      "bun:test/prefer-todo",
    ],
  },
  {
    scope: "off",
    reason:
      "The assertion chooses whether to check identity, structural equality, truthiness, calls or argument values.",
    rules: [
      "bun:test/no-alias-methods",
      "bun:test/prefer-called-once",
      "bun:test/prefer-called-times",
      "bun:test/prefer-called-with",
      "bun:test/prefer-comparison-matcher",
      "bun:test/prefer-equality-matcher",
      "bun:test/prefer-expect-type-of",
      "bun:test/prefer-strict-boolean-matchers",
      "bun:test/prefer-strict-equal",
      "bun:test/prefer-to-be",
      "bun:test/prefer-to-be-falsy",
      "bun:test/prefer-to-be-truthy",
      "bun:test/prefer-to-contain",
      "bun:test/prefer-to-have-been-called",
      "bun:test/prefer-to-have-been-called-times",
      "bun:test/prefer-to-have-length",
    ],
  },
  {
    scope: "off",
    reason:
      "Spies and mock shorthand are optional ways of expressing test doubles.",
    rules: [
      "bun:test/prefer-mock-promise-shorthand",
      "bun:test/prefer-mock-return-shorthand",
      "bun:test/prefer-spy-on",
    ],
  },
  {
    scope: "all",
    reason: "Reject unsafe or invalid built-in constructor calls.",
    rules: ["no-buffer-constructor", "no-new-symbol", "no-new-require"],
  },
  {
    scope: "all",
    reason:
      "Prevent accidental identifier replacement and ambiguous parameters.",
    rules: ["no-catch-shadow", "no-dupe-args", "no-native-reassign"],
  },
  {
    scope: "all",
    reason: "Avoid legacy numeric syntax and misleading operator precedence.",
    rules: ["no-octal", "no-octal-escape", "no-negated-in-lhs"],
  },
  {
    scope: "all",
    reason: "Use path construction that preserves platform separators.",
    rules: ["no-path-concat"],
  },
  {
    scope: "all",
    reason:
      "Detect stale read-modify-write operations across suspension points.",
    rules: ["require-atomic-updates"],
  },
  {
    scope: "off",
    reason: "Typed policies already handle returns and indexed access.",
    rules: ["consistent-return", "dot-notation"],
  },
  {
    scope: "off",
    reason:
      "Legacy Node callback assumptions do not describe the async Result APIs.",
    rules: ["callback-return", "handle-callback-err"],
  },
  {
    scope: "off",
    reason:
      "ES modules are strict by construction and CommonJS tooling uses the loader defaults.",
    rules: ["strict"],
  },
  {
    scope: "off",
    reason:
      "External schemas and framework callbacks control some names and receiver bindings.",
    rules: ["camelcase", "consistent-this", "id-blacklist", "no-invalid-this"],
  },
  {
    scope: "off",
    reason:
      "CLI tools and tests need synchronous operations and explicit exit statuses.",
    rules: ["no-sync", "no-process-exit", "n/no-process-exit"],
  },
  {
    scope: "off",
    reason:
      "Environment access is checked by the scoped environment ownership rule.",
    rules: ["no-process-env"],
  },
  {
    scope: "off",
    reason:
      "Runtime adapters deliberately load optional dependencies conditionally.",
    rules: ["global-require", "no-mixed-requires"],
  },
  {
    scope: "off",
    reason:
      "These configurable bans need named syntax selectors or module restrictions.",
    rules: ["no-restricted-modules", "no-restricted-syntax"],
  },
  {
    scope: "off",
    reason: "Allow awaiting inside error boundaries and preserve stack traces.",
    rules: ["no-return-await"],
  },
  {
    scope: "off",
    reason:
      "Object construction, initialization and reflection style are local choices.",
    rules: ["no-new-object", "no-undef-init", "prefer-reflect"],
  },
  {
    scope: "off",
    reason:
      "The fixer rewrites repository tooling imports to unexported package paths. Workspace boundary checks own these imports.",
    rules: ["import/no-relative-packages"],
  },
  {
    scope: "all",
    reason: "Keep CommonJS exports separate from ESM imports.",
    rules: ["import/no-import-module-exports"],
  },
  {
    scope: "off",
    reason:
      "Package manifests, generated files, conditional exports and module aliases require workspace-aware resolution.",
    rules: ["import/no-unresolved", "import/no-extraneous-dependencies"],
  },
  {
    scope: "off",
    reason: "The typed deprecation rule already covers uses at call sites.",
    rules: ["import/no-deprecated"],
  },
  {
    scope: "off",
    reason:
      "The package export analysis knows which public entries are externally consumed.",
    rules: ["import/no-unused-modules"],
  },
  {
    scope: "off",
    reason:
      "The formatter sorts imports. Chunk naming and import path spelling depend on the target bundler.",
    rules: [
      "import/dynamic-import-chunkname",
      "import/imports-first",
      "import/no-useless-path-segments",
      "import/order",
    ],
  },
  {
    scope: "off",
    reason:
      "Explicit subpaths are preferred and the workspace rules govern cross-slice access.",
    rules: ["import/no-internal-modules", "import/no-restricted-paths"],
  },
  {
    scope: "off",
    reason: "The Node protocol is enforced by the existing Unicorn rule.",
    rules: ["import/enforce-node-protocol-usage"],
  },
  {
    scope: "off",
    reason: "Node version tables do not model Bun or browser feature support.",
    rules: [
      "n/no-unsupported-features/es-builtins",
      "n/no-unsupported-features/es-syntax",
      "n/no-unsupported-features/node-builtins",
    ],
  },
  {
    scope: "off",
    reason:
      "This pass selects JS and TS sources. JSON requires a JSON language configuration and separate file selection.",
    rules: [
      "json/no-duplicate-keys",
      "json/no-empty-keys",
      "json/no-unnormalized-keys",
      "json/no-unsafe-values",
      "json/sort-keys",
      "json/top-level-interop",
    ],
  },
  {
    scope: "off",
    reason:
      "Markdown needs a document language configuration and separate file selection, including generated document exclusions.",
    rules: [
      "markdown/fenced-code-language",
      "markdown/fenced-code-meta",
      "markdown/heading-increment",
      "markdown/no-bare-urls",
      "markdown/no-duplicate-definitions",
      "markdown/no-duplicate-headings",
      "markdown/no-empty-definitions",
      "markdown/no-empty-images",
      "markdown/no-empty-links",
      "markdown/no-html",
      "markdown/no-invalid-label-refs",
      "markdown/no-missing-atx-heading-space",
      "markdown/no-missing-label-refs",
      "markdown/no-missing-link-fragments",
      "markdown/no-multiple-h1",
      "markdown/no-reference-like-urls",
      "markdown/no-reversed-media-syntax",
      "markdown/no-space-in-emphasis",
      "markdown/no-unused-definitions",
      "markdown/require-alt-text",
      "markdown/table-column-count",
    ],
  },
  {
    scope: "react",
    reason:
      "Detect unstable component identity and invalid hook factory configuration.",
    rules: [
      "react-hooks/component-hook-factories",
      "react-hooks/config",
      "react-hooks/gating",
    ],
  },
  {
    scope: "react",
    reason: "Keep dependency tracking visible to the React compiler.",
    rules: ["react-hooks/memoized-effect-dependencies"],
  },
  {
    scope: "react",
    reason:
      "Reject mistyped lifecycle APIs, deprecated React APIs and invalid HTML attributes.",
    rules: [
      "react/no-typos",
      "react/no-deprecated",
      "react/no-invalid-html-attribute",
    ],
  },
  {
    scope: "react",
    reason: "Read pending class state in the updater callback.",
    rules: ["react/no-access-state-in-setstate"],
  },
  {
    scope: "off",
    reason: "TypeScript owns React prop validation.",
    rules: [
      "react/default-props-match-prop-types",
      "react/forbid-foreign-prop-types",
      "react/forbid-prop-types",
      "react/no-unused-prop-types",
      "react/prefer-exact-props",
      "react/prefer-read-only-props",
      "react/prop-types",
      "react/require-default-props",
      "react/sort-default-props",
      "react/sort-prop-types",
      "react/jsx-sort-default-props",
    ],
  },
  {
    scope: "off",
    reason: "The localization system uses message catalogs.",
    rules: ["react-hooks/fbt"],
  },
  {
    scope: "off",
    reason:
      "Automatic JSX runtime and the native TS scope tracker resolve JSX references.",
    rules: ["react/jsx-uses-react", "react/jsx-uses-vars"],
  },
  {
    scope: "off",
    reason: "Bun fmt owns JSX layout, whitespace and prop ordering.",
    rules: [
      "react/jsx-child-element-spacing",
      "react/jsx-closing-bracket-location",
      "react/jsx-closing-tag-location",
      "react/jsx-curly-newline",
      "react/jsx-curly-spacing",
      "react/jsx-equals-spacing",
      "react/jsx-first-prop-new-line",
      "react/jsx-indent",
      "react/jsx-indent-props",
      "react/jsx-max-props-per-line",
      "react/jsx-newline",
      "react/jsx-one-expression-per-line",
      "react/jsx-props-no-multi-spaces",
      "react/jsx-sort-props",
      "react/jsx-tag-spacing",
      "react/jsx-wrap-multilines",
      "react/no-adjacent-inline-elements",
    ],
  },
  {
    scope: "off",
    reason:
      "Class component organization and optimization depend on component boundaries and callback lifecycles.",
    rules: [
      "react/no-arrow-function-lifecycle",
      "react/no-unused-class-component-methods",
      "react/no-unused-state",
      "react/prefer-stateless-function",
      "react/require-optimization",
      "react/sort-comp",
      "react/static-property-placement",
    ],
  },
  {
    scope: "off",
    reason: "Public props and event handlers follow the component API.",
    rules: [
      "react/boolean-prop-naming",
      "react/destructuring-assignment",
      "react/jsx-no-bind",
    ],
  },
  {
    scope: "off",
    reason:
      "The typed boolean guard already rejects ambiguous numeric render conditions.",
    rules: ["react/jsx-no-leaked-render"],
  },
  {
    scope: "off",
    reason:
      "Use the existing base rule options and overrides, including exceptions for generated and fixture files.",
    rules: [
      "@typescript-eslint/no-loop-func",
      "@typescript-eslint/no-redeclare",
      "@typescript-eslint/no-restricted-imports",
      "@typescript-eslint/no-shadow",
      "@typescript-eslint/no-unused-vars",
      "@typescript-eslint/no-use-before-define",
      "@typescript-eslint/no-useless-constructor",
      "@typescript-eslint/max-params",
    ],
  },
  {
    scope: "all",
    reason: "Prevent silent loss of precision in numeric literals.",
    rules: ["@typescript-eslint/no-loss-of-precision"],
  },
  {
    scope: "all",
    reason:
      "Catch overwritten class APIs while recognizing TypeScript overloads.",
    rules: ["@typescript-eslint/no-dupe-class-members"],
  },
  {
    scope: "all",
    reason: "Identify private members that cannot be used from another module.",
    rules: ["@typescript-eslint/no-unused-private-class-members"],
  },
  {
    scope: "off",
    reason:
      "Builders, overloads and callback signatures constrain parameter order and receiver types.",
    rules: [
      "@typescript-eslint/class-methods-use-this",
      "@typescript-eslint/default-param-last",
      "@typescript-eslint/no-invalid-this",
    ],
  },
  {
    scope: "off",
    reason:
      "Delayed initialization and explicit empty callbacks model lifecycle and test seams.",
    rules: [
      "@typescript-eslint/init-declarations",
      "@typescript-eslint/no-empty-function",
    ],
  },
  {
    scope: "off",
    reason:
      "Preserve inference, union ordering, aliases and exported API names.",
    rules: [
      "@typescript-eslint/member-ordering",
      "@typescript-eslint/naming-convention",
      "@typescript-eslint/no-type-alias",
      "@typescript-eslint/sort-type-constituents",
      "@typescript-eslint/typedef",
    ],
  },
  {
    scope: "off",
    reason:
      "The base expression rules and type checker handle unused values. Type-only assertion statements are meaningful.",
    rules: ["@typescript-eslint/no-unused-expressions"],
  },
  {
    scope: "off",
    reason:
      "Array capacity, literal values and destructuring conventions are specific to their use sites.",
    rules: [
      "@typescript-eslint/no-array-constructor",
      "@typescript-eslint/no-magic-numbers",
      "@typescript-eslint/prefer-destructuring",
    ],
  },
] satisfies (Decision & { rules: string[] })[];

const collectDecisions = (): ReadonlyMap<string, Decision> => {
  const decisions = new Map<string, Decision>();
  for (const { scope, reason, rules } of groups) {
    for (const rule of rules) {
      if (decisions.has(rule)) {
        panic(`Duplicate native lint decision for ${rule}`);
      }
      decisions.set(rule, { scope, reason });
    }
  }
  return decisions;
};

export const bunLintDecisions = collectDecisions();

const nativeRules = (scope: "all" | "react" | "test") =>
  Object.fromEntries(
    [...bunLintDecisions]
      .filter(([, decision]) => decision.scope === scope)
      .map(([id]) => [id, "error"] as const),
  );

export const native = {
  rules: {
    ...nativeRules("all"),
    // The rule cannot see serialized document writes or isolated test state.
    "require-atomic-updates": ["error", { allowProperties: true }],
  },
  overrides: [
    { files: ["**/*.{tsx,jsx}"], rules: nativeRules("react") },
    {
      files: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**/*.{ts,tsx}"],
      excludeFiles: [".oxlint-plugins/__fixtures__/**"],
      rules: {
        ...nativeRules("test"),
        // Boundary fixtures subtract from imported positive limits on purpose.
        "bun/no-negative-repeat-count": "off",
        "bun:test/no-standalone-expect": [
          "error",
          {
            additionalTestBlockFunctions: [
              // Hooks may assert on their setup and teardown.
              "withGatedTestClients",
              "testPostgresWriteWorkflow",
              "beforeAll",
              "beforeEach",
              "afterAll",
              "afterEach",
              // Platform-gated aliases of test.
              "posixTest",
              "posixTest.each",
              "windowsTest",
              "windowsTest.each",
              // Request-scoped wrapper (`import { requestTest as test } from "@stll/start-runtime/test-request"`).
              "requestTest",
              "requestTest.each",
              "test",
              "test.each",
            ],
          },
        ],
        "bun:test/valid-title": ["error", { ignoreTypeOfTestName: true }],
      },
    },
    // These exports are compile-only contracts containing @ts-expect-error.
    {
      files: [
        "apps/api/src/lib/errors/ingestion-stop-kind.test.ts",
        "apps/api/src/mcp/tool-utils.test.ts",
        "apps/api/src/tests/helpers/handler-context.test.ts",
        "apps/web/src/lib/analytics/capture-error-contract.test.ts",
        "apps/web/src/lib/errors/user-toast.test.ts",
        "apps/web/src/lib/workspaces/use-resource-mutation.dom.test.tsx",
        "apps/web/src/lib/workspaces/use-resource-query.dom.test.tsx",
        "packages/errors/src/fingerprint-fields.test.ts",
        "packages/money/src/index.test.ts",
        "packages/ui/src/components/accordion-disclosure.test.tsx",
        "packages/ui/src/components/kbd.test.tsx",
      ],
      rules: { "bun:test/no-export": "off" },
    },
    // A file-level declaration read by the CI package selector.
    {
      files: [
        "scripts/check-cli-release-coupling.test.ts",
        "scripts/ci-service-images.test.ts",
        "scripts/cli-runtime-pack.test.ts",
        "scripts/dependabot-changeset.test.ts",
        "scripts/download-run-artifact.test.ts",
        "scripts/flake-gate.test.ts",
        "scripts/generated-conflicts.test.ts",
        "scripts/precommit-i18n.test.ts",
        "scripts/release-health.test.ts",
      ],
      rules: { "bun:test/no-export": "off" },
    },
    // Harness methods assert on behalf of their owning test.
    {
      files: [
        "apps/api/src/lib/agent-skills/content-hash.db.test.ts",
        "apps/api/src/db/corpus-projection-delete-task-queue.postgres.test.ts",
        "apps/api/src/db/online-repairs-beside-writer.postgres.test.ts",
        "apps/api/src/handlers/case-law/ingestion/background-replay-store.postgres.test.ts",
        "apps/api/src/handlers/chat/thread-pre-send-lifecycle.integration.test.ts",
      ],
      rules: { "bun:test/no-standalone-expect": "off" },
    },
  ],
} satisfies LintConfig;
