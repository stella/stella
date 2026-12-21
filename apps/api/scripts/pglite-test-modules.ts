// Importing one of these boots the shared PGlite test database. Without a
// snapshot, each boot builds the whole schema in-process (drizzle-kit push and
// every PGlite install) inside the suite's setup hook.
export const PGLITE_TEST_DATABASE_MODULES = [
  "tests/pglite-test-db",
  "tests/security/rls-fixture",
  "tests/security/test-utils",
] as const;
