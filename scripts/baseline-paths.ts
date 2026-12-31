// Every committed baseline, and the script that seeds it.
//
// A baseline records counts, sizes, or advisories measured on ONE tree: the
// head that ran the producer. That makes each of these files merge-order
// sensitive, which is why the merge queue re-runs every check on main plus
// the pull request before it lands. The set cannot be inferred — two of them
// live under `apps/`, and one carries no `-baseline` suffix at all — so the
// paths are enumerated here, each producer reads its own from this map, and
// `baseline-paths.test.ts` fails when a tracked baseline file is missing from
// it, or when an entry names a producer that is not in the tree: a budget
// nothing writes is not a budget.
//
// A size baseline is two-sided: a row that shrinks past its tolerance fails
// like one that grows, and `--write` re-anchors it, so headroom a change gave
// back cannot be spent later unreviewed. The bundle baseline is the exception
// and only prompts on a shrink: the same tree builds up to 3% differently in CI
// and locally, so a re-anchor written locally would not hold in CI.

export const BASELINE_PATHS = {
  /** scripts/check-mutation-query-invalidation.ts */
  mutationQueryInvalidation:
    "scripts/mutation-query-invalidation-baseline.json",
  /** scripts/check-web-write-coverage.ts */
  webWriteCoverage: "scripts/web-write-coverage-baseline.json",
  /** scripts/journey-coverage.ts */
  journeyGaps: "apps/web/e2e/core/journey-gaps-baseline.json",
  /** scripts/seed-test-determinism-baselines.ts */
  testAmbientTime: "scripts/test-ambient-time-baseline.json",
  /** scripts/seed-test-determinism-baselines.ts */
  testRealTimers: "scripts/test-real-timers-baseline.json",
  /** scripts/check-aggregate-locks.ts */
  aggregateLocks: "scripts/aggregate-lock-baseline.json",
  /** scripts/check-write-contracts.ts */
  writeContracts: "scripts/write-contract-routes-baseline.json",
  /** scripts/check-aggregate-mutations.ts */
  aggregateMutations: "scripts/aggregate-mutation-routes-baseline.json",
  /** scripts/bundle-baseline.ts */
  bundle: "scripts/bundle-baseline.json",
  /** scripts/dependency-audit.ts */
  dependencyAudit: "scripts/dependency-audit-baseline.json",
  /** scripts/offline-check-policy.ts */
  offlineCheckImports: "scripts/offline-check-import-allowlist.json",
  /** scripts/check-ci-network-steps.ts */
  ciNetworkSteps: "scripts/ci-network-steps-allowlist.json",
  /** scripts/check-tracked-file-sizes.ts */
  trackedFileSizes: "scripts/tracked-file-size-baseline.json",
  /** scripts/rc-bailouts.ts */
  reactCompilerBailouts: "scripts/react-compiler-bailouts.json",
  /** scripts/design-lint-baseline.ts */
  designLint: "scripts/design-lint-baseline.json",
  /** scripts/lint-css.ts */
  stylelint: "scripts/stylelint-baseline.json",
  /** scripts/lint-astro-templates.ts */
  astroTemplates: "scripts/astro-template-baseline.json",
  /** scripts/typecheck-baseline.ts */
  typecheck: "scripts/typecheck-baseline.json",
  /** scripts/transfer-read-guard.ts */
  transferRead: "scripts/transfer-read-guard-baseline.json",
  /** scripts/source-fingerprint-baseline.ts */
  sourceFingerprint: "scripts/source-fingerprint-baseline.json",
  /** apps/api/src/tests/query-perf/search-score.test.ts */
  searchScore: "apps/api/src/tests/query-perf/search-score.baseline.json",
  /** apps/api/src/tests/query-perf/global-search-score.test.ts */
  globalSearchScore:
    "apps/api/src/tests/query-perf/global-search-score.baseline.json",
  /** apps/api/scripts/mcp-surface-baseline.ts */
  mcpSurface: "apps/api/mcp-surface-baseline.json",
  /** apps/api/scripts/deployment-feature-guard.ts */
  deploymentFeature: "apps/api/deployment-feature-routes-baseline.json",
  /** apps/api/src/handlers/chat/provider-request-cache.integration.test.ts */
  chatPromptPrefix:
    "apps/api/src/tests/fixtures/provider-request-schemas/chat-prompt-baseline.json",
  /** apps/api/src/handlers/case-law/ingestion/adapters/source-surface-census.test.ts */
  caseLawSourceSurfaceBacklog:
    "apps/api/src/handlers/case-law/ingestion/adapters/source-surface-backlog-baseline.json",
  /** apps/api/scripts/processed-field-backlog-guard.ts */
  caseLawProcessedFieldBacklog:
    "apps/api/src/handlers/case-law/ingestion/adapters/processed-field-backlog-baseline.json",
  /** apps/api/scripts/update-structure-fidelity-baseline.ts */
  caseLawStructureFidelity:
    "apps/api/src/handlers/case-law/ingestion/parsers/structure-fidelity-baseline.json",
  /** apps/api/src/lib/legal-search/parsers/validate-ast-defaults.test.ts */
  validateAstDefaults:
    "apps/api/src/lib/legal-search/parsers/validate-ast-defaults.baseline.json",
  /** apps/api/src/handlers/legislation/statute-recall.contract.test.ts */
  statuteRecall:
    "apps/api/src/handlers/legislation/fixtures/statute-recall/baseline.json",
  /** apps/web/e2e/helpers/network.ts */
  webNetwork: "apps/web/e2e/network-baseline.json",
  /** apps/web/e2e/helpers/phone-overflow.ts */
  webPhoneOverflow: "apps/web/e2e/phone/phone-overflow-baseline.json",
  // The i18n baselines and source locks are produced by
  // `packages/scripts/src/i18n-*.ts` against the messages directory it is
  // given, so the package holds the file name and each catalog contributes the
  // directory. Every committed one is listed. A source lock records which
  // English the translations follow; only `--sync` and `--accept` may write it.
  /** packages/scripts/src/i18n-check.ts, apps/web */
  webI18nCheck: "apps/web/src/i18n/i18n-check-baseline.json",
  /** packages/scripts/src/i18n-check.ts, apps/landing */
  landingI18nCheck: "apps/landing/src/i18n/i18n-check-baseline.json",
  /** packages/scripts/src/i18n-lint.ts, apps/landing */
  landingI18nLint: "apps/landing/src/i18n/i18n-lint-baseline.json",
  /** packages/scripts/src/i18n-check.ts, apps/web */
  webI18nSourceLock: "apps/web/src/i18n/i18n-source-lock.json",
  /** packages/scripts/src/i18n-check.ts, apps/landing */
  landingI18nSourceLock: "apps/landing/src/i18n/i18n-source-lock.json",
  /** packages/scripts/src/i18n-check.ts, packages/transactional */
  transactionalI18nCheck:
    "packages/transactional/i18n/i18n-check-baseline.json",
  /** packages/scripts/src/i18n-check.ts, packages/transactional */
  transactionalI18nSourceLock:
    "packages/transactional/i18n/i18n-source-lock.json",
  /** packages/scripts/src/i18n-check.ts, apps/desktop */
  desktopI18nCheck: "apps/desktop/src/i18n/i18n-check-baseline.json",
  /** packages/scripts/src/i18n-check.ts, apps/desktop */
  desktopI18nSourceLock: "apps/desktop/src/i18n/i18n-source-lock.json",
  /** packages/scripts/src/i18n-check.ts, apps/mobile */
  mobileI18nCheck: "apps/mobile/src/i18n/i18n-check-baseline.json",
  /** packages/scripts/src/i18n-check.ts, apps/mobile */
  mobileI18nSourceLock: "apps/mobile/src/i18n/i18n-source-lock.json",
  /** packages/scripts/src/i18n-check.ts, apps/outlook */
  outlookI18nCheck: "apps/outlook/src/i18n/i18n-check-baseline.json",
  /** packages/scripts/src/i18n-check.ts, apps/outlook */
  outlookI18nSourceLock: "apps/outlook/src/i18n/i18n-source-lock.json",
} as const satisfies Record<string, string>;

export const isSeededBaselineFile = (file: string): boolean =>
  Object.values(BASELINE_PATHS).some((baseline) => baseline === file);
