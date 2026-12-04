/**
 * The Better Auth migration audit command behind
 * better-auth-migration-audit.ts. Other scripts import its baseline and
 * identity-map readers from here, never from the entry: the image builds its
 * scripts with shared chunks, and an imported entry would move into one, where
 * its `import.meta.main` block never runs.
 *
 * The baseline belongs on the rehearsal task's private tmpfs. It contains
 * auth-table counts and primary-key digests, and must never be uploaded as an
 * artifact. `restored-copy` reads no file: it audits the database alone. The
 * command itself emits only redacted named check results.
 */

import { Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";

import { hasSecureDatabaseTransport, resolveDatabaseUrl } from "@/api/db-url";
import { createDatabase, createSqlClient } from "@/api/db/sql-client";
import { isRecord } from "@/api/lib/type-guards";
import {
  buildBetterAuthOAuthResources,
  normalizeBetterAuthOAuthBaseUrl,
} from "@/api/mcp/resource-policy-contract";
import {
  BETTER_AUTH_AUDIT_MODES,
  BetterAuthAuditError,
  parseBetterAuthAuditBaseline,
  parseBetterAuthTrustedIdentityMap,
  renderBetterAuthAuditReport,
  runBetterAuthMigrationAudit,
  runBetterAuthRestoredCopyAudit,
} from "@/api/scripts/better-auth-migration-audit.logic";
import type {
  BetterAuthAuditBaseline,
  BetterAuthAuditDatabase,
  BetterAuthAuditMode,
  BetterAuthAuditReport,
  BetterAuthMigrationPhaseAuditMode,
  BetterAuthTrustedIdentityMap,
} from "@/api/scripts/better-auth-migration-audit.logic";
import { formatBetterAuthScriptFailure } from "@/api/scripts/better-auth-script-failure";

const EXIT_CODE = {
  CONFIGURATION_OR_QUERY_FAILURE: 2,
  INVARIANT_FAILURE: 1,
  SUCCESS: 0,
} as const;

const TRANSACTION_TIMEOUT = "60s";
const LOCK_TIMEOUT = "2s";
const MAX_TRUSTED_IDENTITY_MAP_BYTES = 16 * 1024 * 1024;

export class BetterAuthAuditCommandError extends TaggedError(
  "BetterAuthAuditCommandError",
)<{
  code:
    | "baseline-conflict"
    | "baseline-read-failed"
    | "baseline-write-failed"
    | "identity-map-read-failed"
    | "invalid-arguments";
  message: string;
}> {}

type BetterAuthAuditCommandArgs =
  | {
      baselinePath: string;
      identityMapPath: string;
      mode: typeof BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION;
      oauthBaseUrl: string;
    }
  | {
      baselinePath: string;
      mode: Exclude<
        BetterAuthMigrationPhaseAuditMode,
        typeof BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION
      >;
      oauthBaseUrl: string;
    }
  | { mode: typeof BETTER_AUTH_AUDIT_MODES.RESTORED_COPY };

const isAuditMode = (value: string): value is BetterAuthAuditMode =>
  Object.values(BETTER_AUTH_AUDIT_MODES).some((mode) => mode === value);

export const parseBetterAuthAuditArgs = (
  args: readonly string[],
): Result<BetterAuthAuditCommandArgs, BetterAuthAuditCommandError> => {
  const mode = args.at(0);
  const baselineFlag = args.at(1);
  const baselinePath = args.at(2);
  const oauthBaseUrlFlag = args.at(
    mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION ? 5 : 3,
  );
  const oauthBaseUrl = args.at(
    mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION ? 6 : 4,
  );
  const invalidArguments = () =>
    Result.err(
      new BetterAuthAuditCommandError({
        code: "invalid-arguments",
        message:
          "Usage: better-auth-migration-audit pre-migration --baseline <private-path> --identity-map <private-path> --oauth-base-url <https-url> | <post-backfill|post-migration> --baseline <private-path> --oauth-base-url <https-url> | restored-copy",
      }),
    );
  if (mode === BETTER_AUTH_AUDIT_MODES.RESTORED_COPY) {
    return args.length === 1 ? Result.ok({ mode }) : invalidArguments();
  }
  if (
    mode === undefined ||
    !isAuditMode(mode) ||
    baselineFlag !== "--baseline" ||
    baselinePath === undefined ||
    baselinePath.length === 0 ||
    oauthBaseUrlFlag !== "--oauth-base-url" ||
    oauthBaseUrl === undefined
  ) {
    return invalidArguments();
  }
  const normalizedOAuthBaseUrl = normalizeBetterAuthOAuthBaseUrl(oauthBaseUrl);
  if (normalizedOAuthBaseUrl === null) {
    return invalidArguments();
  }
  if (mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION) {
    const identityMapFlag = args.at(3);
    const identityMapPath = args.at(4);
    return identityMapFlag === "--identity-map" &&
      identityMapPath !== undefined &&
      identityMapPath.length > 0 &&
      args.length === 7
      ? Result.ok({
          baselinePath,
          identityMapPath,
          mode,
          oauthBaseUrl: normalizedOAuthBaseUrl,
        })
      : invalidArguments();
  }
  return args.length === 5
    ? Result.ok({
        baselinePath,
        mode,
        oauthBaseUrl: normalizedOAuthBaseUrl,
      })
    : invalidArguments();
};

const isNodeErrorCode = (value: unknown, code: string): boolean =>
  isRecord(value) && value["code"] === code;

export const readBetterAuthAuditBaseline = async (
  path: string,
): Promise<
  Result<
    BetterAuthAuditBaseline,
    BetterAuthAuditCommandError | BetterAuthAuditError
  >
> => {
  const loaded = await Result.tryPromise({
    try: async () => {
      const handle = await open(path, constants.O_NOFOLLOW);
      try {
        const metadata = await handle.stat();
        if (!metadata.isFile() || metadata.mode % 0o100 !== 0) {
          throw new BetterAuthAuditCommandError({
            code: "baseline-read-failed",
            message: "Better Auth audit baseline is not a private regular file",
          });
        }
        const parsed: unknown = JSON.parse(await handle.readFile("utf-8"));
        return parsed;
      } finally {
        await handle.close();
      }
    },
    catch: () =>
      new BetterAuthAuditCommandError({
        code: "baseline-read-failed",
        message: "Better Auth audit baseline could not be read",
      }),
  });
  if (Result.isError(loaded)) {
    return loaded;
  }
  return parseBetterAuthAuditBaseline(loaded.value);
};

export const readBetterAuthTrustedIdentityMap = async (
  path: string,
): Promise<
  Result<
    BetterAuthTrustedIdentityMap,
    BetterAuthAuditCommandError | BetterAuthAuditError
  >
> => {
  const loaded = await Result.tryPromise({
    try: async () => {
      const handle = await open(path, constants.O_NOFOLLOW);
      try {
        const metadata = await handle.stat();
        if (
          !metadata.isFile() ||
          metadata.mode % 0o100 !== 0 ||
          metadata.size > MAX_TRUSTED_IDENTITY_MAP_BYTES
        ) {
          throw new BetterAuthAuditCommandError({
            code: "identity-map-read-failed",
            message:
              "Better Auth trusted identity map is not a private regular file",
          });
        }
        const parsed: unknown = JSON.parse(await handle.readFile("utf-8"));
        return parsed;
      } finally {
        await handle.close();
      }
    },
    catch: () =>
      new BetterAuthAuditCommandError({
        code: "identity-map-read-failed",
        message: "Better Auth trusted identity map could not be read",
      }),
  });
  if (Result.isError(loaded)) {
    return loaded;
  }
  return parseBetterAuthTrustedIdentityMap(loaded.value);
};

/**
 * Create once, or accept a byte-equivalent rerun. Never replace a different
 * baseline: that would erase the only row-set evidence the later phases use.
 */
export const persistBetterAuthAuditBaseline = async (
  path: string,
  baseline: BetterAuthAuditBaseline,
): Promise<
  Result<void, BetterAuthAuditCommandError | BetterAuthAuditError>
> => {
  const content = `${JSON.stringify(baseline)}\n`;
  const written = await Result.tryPromise({
    try: async () => {
      await writeFile(path, content, {
        encoding: "utf-8",
        flag: "wx",
        mode: 0o600,
      });
    },
    catch: (cause) => cause,
  });
  if (Result.isOk(written)) {
    return Result.ok(undefined);
  }
  if (!isNodeErrorCode(written.error, "EEXIST")) {
    return Result.err(
      new BetterAuthAuditCommandError({
        code: "baseline-write-failed",
        message: "Better Auth audit baseline could not be written",
      }),
    );
  }

  const existing = await readBetterAuthAuditBaseline(path);
  if (existing.status === "error") {
    return existing;
  }
  if (JSON.stringify(existing.value) !== JSON.stringify(baseline)) {
    return Result.err(
      new BetterAuthAuditCommandError({
        code: "baseline-conflict",
        message: "Better Auth audit baseline conflicts with the current census",
      }),
    );
  }
  return Result.ok(undefined);
};

const insecureDatabaseConnection = () =>
  Result.err(
    new BetterAuthAuditCommandError({
      code: "invalid-arguments",
      message: "Better Auth audit requires a secure database connection",
    }),
  );

/** The migration phases connect wherever the API's own settings point. */
const resolveMigrationPhaseDatabaseUrl = (): Result<
  string,
  BetterAuthAuditCommandError
> => {
  const databaseUrl = resolveDatabaseUrl();
  return databaseUrl && hasSecureDatabaseTransport(databaseUrl)
    ? Result.ok(databaseUrl)
    : insecureDatabaseConnection();
};

/**
 * The restored-copy audit connects only to the URL it is handed. It never
 * assembles one from DB_HOST and the other parts, which name the live
 * database rather than the restored copy.
 */
export const resolveRestoredCopyDatabaseUrl = (
  env: NodeJS.ProcessEnv = process.env,
): Result<string, BetterAuthAuditCommandError> => {
  const databaseUrl = env["DATABASE_URL"];
  if (databaseUrl === undefined || databaseUrl === "") {
    return Result.err(
      new BetterAuthAuditCommandError({
        code: "invalid-arguments",
        message:
          "The restored-copy audit reads DATABASE_URL only; set it to the restored copy's connection URL",
      }),
    );
  }
  const secure = Result.try(() => hasSecureDatabaseTransport(databaseUrl));
  return Result.isOk(secure) && secure.value
    ? Result.ok(databaseUrl)
    : insecureDatabaseConnection();
};

/**
 * Run one audit inside a read-only, repeatable-read transaction on its own
 * single connection, so every check reads the same snapshot.
 */
const runInReadOnlyAuditTransaction = async <T>(
  databaseUrl: Result<string, BetterAuthAuditCommandError>,
  audit: (
    database: BetterAuthAuditDatabase,
  ) => Promise<Result<T, BetterAuthAuditError>>,
): Promise<Result<T, BetterAuthAuditCommandError | BetterAuthAuditError>> => {
  if (Result.isError(databaseUrl)) {
    return databaseUrl;
  }

  const client = createSqlClient({ url: databaseUrl.value, max: 1 });
  const database = createDatabase({ client });
  const executed = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        await transaction.execute(
          sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`,
        );
        await transaction.execute(
          sql`SELECT set_config('statement_timeout', ${TRANSACTION_TIMEOUT}, true)`,
        );
        await transaction.execute(
          sql`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`,
        );
        await transaction.execute(
          sql`SELECT set_config('idle_in_transaction_session_timeout', ${TRANSACTION_TIMEOUT}, true)`,
        );
        return await audit({
          execute: async (statement) => await transaction.execute(statement),
        });
      }),
    catch: (cause) =>
      new BetterAuthAuditError({
        cause,
        code: "database-query-failed",
        message: "Better Auth audit transaction failed",
      }),
  });
  await client.end();
  if (Result.isError(executed)) {
    return executed;
  }
  return executed.value;
};

/** Print the redacted report (check names and statuses only). */
const emitReport = (report: BetterAuthAuditReport) => {
  process.stdout.write(renderBetterAuthAuditReport(report));
  return report.status === "passed"
    ? EXIT_CODE.SUCCESS
    : EXIT_CODE.INVARIANT_FAILURE;
};

const run = async (
  args: readonly string[],
): Promise<
  Result<number, BetterAuthAuditCommandError | BetterAuthAuditError>
> => {
  const parsed = parseBetterAuthAuditArgs(args);
  if (Result.isError(parsed)) {
    return parsed;
  }
  const command = parsed.value;
  if (command.mode === BETTER_AUTH_AUDIT_MODES.RESTORED_COPY) {
    const audited = await runInReadOnlyAuditTransaction(
      resolveRestoredCopyDatabaseUrl(),
      runBetterAuthRestoredCopyAudit,
    );
    return Result.isError(audited)
      ? audited
      : Result.ok(emitReport(audited.value));
  }

  let baseline: BetterAuthAuditBaseline | null = null;
  let trustedIdentityMap: BetterAuthTrustedIdentityMap | null = null;
  if (command.mode !== BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION) {
    const loadedBaseline = await readBetterAuthAuditBaseline(
      command.baselinePath,
    );
    if (loadedBaseline.status === "error") {
      return loadedBaseline;
    }
    baseline = loadedBaseline.value;
  } else {
    const loadedIdentityMap = await readBetterAuthTrustedIdentityMap(
      command.identityMapPath,
    );
    if (Result.isError(loadedIdentityMap)) {
      return loadedIdentityMap;
    }
    trustedIdentityMap = loadedIdentityMap.value;
  }

  const expectedOAuthResources = buildBetterAuthOAuthResources(
    command.oauthBaseUrl,
  );
  const executed = await runInReadOnlyAuditTransaction(
    resolveMigrationPhaseDatabaseUrl(),
    async (database) =>
      await runBetterAuthMigrationAudit({
        baseline,
        database,
        expectedOAuthResources,
        mode: command.mode,
        trustedIdentityMap,
      }),
  );
  if (Result.isError(executed)) {
    return executed;
  }

  const { report, baseline: nextBaseline } = executed.value;
  if (
    command.mode === BETTER_AUTH_AUDIT_MODES.PRE_MIGRATION &&
    report.status === "passed"
  ) {
    const persisted = await persistBetterAuthAuditBaseline(
      command.baselinePath,
      nextBaseline,
    );
    if (Result.isError(persisted)) {
      return persisted;
    }
  }

  return Result.ok(emitReport(report));
};

/** Run the audit command and set the process exit code from its outcome. */
export const runBetterAuthMigrationAuditCli = async (
  args: readonly string[],
): Promise<void> => {
  const settled = await Result.tryPromise({
    try: async () => await run(args),
    catch: (error: unknown) => error,
  });
  if (Result.isError(settled)) {
    process.stderr.write(
      formatBetterAuthScriptFailure({
        cause: settled.error,
        code: "audit-execution-failed",
        message: "Migration audit failed unexpectedly",
      }),
    );
    process.exitCode = EXIT_CODE.CONFIGURATION_OR_QUERY_FAILURE;
    return;
  }
  const result = settled.value;
  if (Result.isError(result)) {
    process.stderr.write(formatBetterAuthScriptFailure(result.error));
    process.exitCode = EXIT_CODE.CONFIGURATION_OR_QUERY_FAILURE;
    return;
  }
  process.exitCode = result.value;
};
