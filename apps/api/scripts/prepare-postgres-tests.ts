import { TaggedError } from "better-result";
import path from "node:path";

import { childExitStatus } from "@stll/scripts/src/child-exit-status";
import { LOCAL_DATABASE_GATE_ENV } from "@stll/scripts/src/local-database-gate";

const apiRoot = path.resolve(import.meta.dir, "..");

export class PostgresTestMigrationError extends TaggedError(
  "PostgresTestMigrationError",
)<{
  message: string;
  exitCode: number;
}> {}

type PreparePostgresTestsOptions = {
  /** Variables the migration child gets over this process's environment. */
  childEnvironment: Readonly<Record<string, string>>;
};

/** Runs the shipped migration entrypoint against the database selected for tests. */
export const preparePostgresTests = async ({
  childEnvironment,
}: PreparePostgresTestsOptions): Promise<void> => {
  const startedAt = Bun.nanoseconds();
  const migration = Bun.spawn({
    cmd: [process.execPath, "run", "src/db/migrate.ts"],
    cwd: apiRoot,
    env: {
      ...process.env,
      // Postgres test databases are disposable and local to the run.
      ...LOCAL_DATABASE_GATE_ENV,
      ...childEnvironment,
    },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  await migration.exited;
  const exitCode = childExitStatus(migration);
  if (exitCode !== 0) {
    throw new PostgresTestMigrationError({
      message: `Postgres test database migration failed with exit code ${exitCode}.`,
      exitCode,
    });
  }
  const elapsedMilliseconds = (Bun.nanoseconds() - startedAt) / 1_000_000;
  process.stderr.write(
    `[test:postgres] database migration ready in ${elapsedMilliseconds.toFixed(0)}ms\n`,
  );
};
