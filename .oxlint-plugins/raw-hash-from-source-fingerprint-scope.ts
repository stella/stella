// The files `raw-hash-from-source-fingerprint` governs. The lint scope and the
// baseline census in `scripts/source-fingerprint-baseline.ts` both read these
// lists, so an adapter that moves between roots stays in both.
export const RAW_HASH_ADAPTER_ROOTS = [
  "apps/api/src/handlers/case-law/ingestion/adapters",
  "packages/case-law-adapters/src",
] as const;

export const RAW_HASH_ADAPTER_FILES = RAW_HASH_ADAPTER_ROOTS.map(
  (root) => `${root}/**/*.ts`,
);

// Tests and their fixtures build rawHash values on purpose. Each glob must
// match a file (oxlint-config-liveness), so fixtures are listed where they live.
export const RAW_HASH_ADAPTER_EXCLUDES = [
  ...RAW_HASH_ADAPTER_ROOTS.map((root) => `${root}/**/*.test.ts`),
  "apps/api/src/handlers/case-law/ingestion/adapters/**/__fixtures__/**",
];
