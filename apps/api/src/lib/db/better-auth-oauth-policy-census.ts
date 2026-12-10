import { Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

type BetterAuthOAuthResourcePolicy = {
  allowedScopes: readonly string[];
  identifier: string;
  name: string;
};

export type BetterAuthOAuthPolicyDatabase = {
  execute: (statement: SQL) => Promise<unknown>;
};

export type BetterAuthOAuthPolicyTransactionalDatabase =
  BetterAuthOAuthPolicyDatabase & {
    transaction: <T>(
      callback: (transaction: BetterAuthOAuthPolicyDatabase) => Promise<T>,
    ) => Promise<T>;
  };

const BETTER_AUTH_OAUTH_POLICY_CHECKS = {
  CLIENTS_LINKED: "clients-linked",
  RESOURCES_COVER_POLICY: "resources-cover-policy",
} as const;

type BetterAuthOAuthPolicyCheck =
  (typeof BETTER_AUTH_OAUTH_POLICY_CHECKS)[keyof typeof BETTER_AUTH_OAUTH_POLICY_CHECKS];

type BetterAuthOAuthPolicyCensusRow = {
  clientsLinked: boolean;
  resourcesCoverPolicy: boolean;
};

export class BetterAuthOAuthPolicyCensusError extends TaggedError(
  "BetterAuthOAuthPolicyCensusError",
)<{
  failedChecks: readonly BetterAuthOAuthPolicyCheck[];
  message: string;
}> {}

/**
 * The transaction that seeds a pristine auth database failed, so the seed
 * rolled back. Unlike a census verdict, nothing else seeds the policy later.
 */
export class BetterAuthOAuthPolicySeedError extends TaggedError(
  "BetterAuthOAuthPolicySeedError",
)<{
  message: string;
  cause: unknown;
}> {}

const parseCensusRow = (
  value: unknown,
): BetterAuthOAuthPolicyCensusRow | null => {
  if (
    !isRecord(value) ||
    typeof value["clientsLinked"] !== "boolean" ||
    typeof value["resourcesCoverPolicy"] !== "boolean"
  ) {
    return null;
  }
  return {
    clientsLinked: value["clientsLinked"],
    resourcesCoverPolicy: value["resourcesCoverPolicy"],
  };
};

const requiredBooleanRow = (value: unknown, key: string): boolean | null =>
  isRecord(value) && typeof value[key] === "boolean" ? value[key] : null;

const failedCensusChecks = ({
  clientsLinked,
  resourcesCoverPolicy,
}: BetterAuthOAuthPolicyCensusRow): BetterAuthOAuthPolicyCheck[] => {
  const failed: BetterAuthOAuthPolicyCheck[] = [];
  if (!resourcesCoverPolicy) {
    failed.push(BETTER_AUTH_OAUTH_POLICY_CHECKS.RESOURCES_COVER_POLICY);
  }
  if (!clientsLinked) {
    failed.push(BETTER_AUTH_OAUTH_POLICY_CHECKS.CLIENTS_LINKED);
  }
  return failed;
};

/**
 * Fail closed before readiness when the migration-owned OAuth policy is not
 * usable by Better Auth 1.7. The query returns only booleans: startup logs
 * never expose client identifiers, resource rows, or counts.
 *
 * The stored policy must cover this code's policy, not equal it: every
 * configured resource exists, is enabled, carries its configured name and
 * holds at least its configured scopes. A later release's migrate step adds
 * scopes and resources this code does not define, and the previous release
 * still has to boot beside them (expand/contract), so extra scopes, extra
 * resources and client links to those resources pass. Tolerating them widens
 * nothing this code issues: the auth adapter narrows every stored resource to
 * this code's own policy before the provider reads it
 * (`withConfiguredOAuthResources`), so a stored scope or resource this code
 * does not configure is never granted by it.
 */
export const assertBetterAuthOAuthPolicyCensus = async (
  database: BetterAuthOAuthPolicyDatabase,
  expectedResources: readonly BetterAuthOAuthResourcePolicy[],
): Promise<void> => {
  const serializedResources = JSON.stringify(expectedResources);
  const result = await database.execute(sql`
    WITH expected_resource AS (
      SELECT expected.identifier,
             expected.name,
             ARRAY(
               SELECT jsonb_array_elements_text(expected."allowedScopes")
               ORDER BY 1
             ) AS allowed_scopes
        FROM jsonb_to_recordset(${serializedResources}::text::jsonb)
          AS expected(
            identifier text,
            name text,
            "allowedScopes" jsonb
          )
    )
    SELECT NOT EXISTS (
             SELECT 1
               FROM expected_resource expected
               LEFT JOIN oauth_resource actual
                 ON actual.identifier = expected.identifier
              WHERE actual.identifier IS NULL
                 OR actual.name IS DISTINCT FROM expected.name
                 OR actual.allowed_scopes IS NULL
                 OR NOT (expected.allowed_scopes <@ actual.allowed_scopes)
                 OR actual.disabled IS DISTINCT FROM false
           ) AS "resourcesCoverPolicy",
           NOT EXISTS (
             SELECT 1
               FROM oauth_client client
              WHERE NOT EXISTS (
                SELECT 1
                  FROM oauth_client_resource link
                 WHERE link.client_id = client.client_id
              )
           ) AS "clientsLinked"
  `);
  const row = parseCensusRow(executedRows(result).at(0));
  if (row === null) {
    throw new BetterAuthOAuthPolicyCensusError({
      failedChecks: [],
      message: "Better Auth OAuth policy census returned an invalid result",
    });
  }
  const failedChecks = failedCensusChecks(row);
  if (failedChecks.length === 0) {
    return;
  }
  throw new BetterAuthOAuthPolicyCensusError({
    failedChecks,
    message: "Better Auth OAuth policy migration is incomplete",
  });
};

/** Seeds an entirely empty auth database; true when it did. */
const initializePristineBetterAuthOAuthPolicy = async (
  database: BetterAuthOAuthPolicyDatabase,
  expectedResources: readonly BetterAuthOAuthResourcePolicy[],
): Promise<boolean> => {
  await database.execute(sql`
    LOCK TABLE "user",
               account,
               oauth_client,
               oauth_client_resource,
               oauth_resource
      IN SHARE ROW EXCLUSIVE MODE
  `);
  const stateResult = await database.execute(sql`
    SELECT NOT EXISTS (SELECT 1 FROM "user")
       AND NOT EXISTS (SELECT 1 FROM account)
       AND NOT EXISTS (SELECT 1 FROM oauth_client)
       AND NOT EXISTS (SELECT 1 FROM oauth_client_resource)
       AND NOT EXISTS (SELECT 1 FROM oauth_resource)
      AS "isPristine"
  `);
  const isPristine = requiredBooleanRow(
    executedRows(stateResult).at(0),
    "isPristine",
  );
  if (isPristine === null) {
    throw new BetterAuthOAuthPolicyCensusError({
      failedChecks: [],
      message: "Better Auth OAuth policy census returned an invalid result",
    });
  }
  if (!isPristine) {
    return false;
  }

  const resourcesWithIds = expectedResources.map((resource) => ({
    ...resource,
    id: Bun.randomUUIDv7(),
  }));
  const serializedResources = JSON.stringify(resourcesWithIds);
  await database.execute(sql`
    INSERT INTO oauth_resource (id, identifier, name, allowed_scopes)
    SELECT resource.id,
           resource.identifier,
           resource.name,
           ARRAY(
             SELECT jsonb_array_elements_text(resource."allowedScopes")
             ORDER BY 1
           )
      FROM jsonb_to_recordset(${serializedResources}::text::jsonb)
        AS resource(
          id text,
          identifier text,
          name text,
          "allowedScopes" jsonb
        )
  `);
  return true;
};

const ensurePolicy = async (
  database: BetterAuthOAuthPolicyTransactionalDatabase,
  expectedResources: readonly BetterAuthOAuthResourcePolicy[],
): Promise<Result<void, unknown>> => {
  const initialCensus = await Result.tryPromise({
    try: async () =>
      await assertBetterAuthOAuthPolicyCensus(database, expectedResources),
    catch: (cause) => cause,
  });
  if (Result.isOk(initialCensus)) {
    return Result.ok();
  }
  if (!(initialCensus.error instanceof BetterAuthOAuthPolicyCensusError)) {
    return Result.err(initialCensus.error);
  }

  const progress = { seeded: false, checked: false };
  const seeding = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        progress.seeded = await initializePristineBetterAuthOAuthPolicy(
          transaction,
          expectedResources,
        );
        progress.checked = true;
        await assertBetterAuthOAuthPolicyCensus(transaction, expectedResources);
      }),
    catch: (cause) => cause,
  });
  if (Result.isOk(seeding)) {
    return Result.ok();
  }
  // The census on a database the transaction left alone is the same census
  // read as before it, so its failure, a timeout included, goes to the
  // caller as it is. Anything else rolled back the seed or the locked check
  // for one.
  if (progress.checked && !progress.seeded) {
    return Result.err(seeding.error);
  }
  return Result.err(
    new BetterAuthOAuthPolicySeedError({
      message: "Better Auth OAuth policy seed rolled back",
      cause: seeding.error,
    }),
  );
};

/**
 * New installations have no pre-migration baseline from which to run the
 * deployment backfill. Initialize only an entirely empty auth database, under
 * locks that make the decision atomic. Existing or partial databases remain
 * read-only and fail the same census instead of being repaired at startup.
 */
export const ensureBetterAuthOAuthPolicy = async (
  database: BetterAuthOAuthPolicyTransactionalDatabase,
  expectedResources: readonly BetterAuthOAuthResourcePolicy[],
): Promise<void> => {
  const ensured = await ensurePolicy(database, expectedResources);
  if (Result.isOk(ensured)) {
    return;
  }
  throw ensured.error;
};
