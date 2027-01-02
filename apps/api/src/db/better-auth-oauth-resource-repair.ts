/**
 * Online repair for the Better Auth OAuth resource policy.
 *
 * Every MCP audience is an OAuth resource. A deploy must not finish until
 * `oauth_resource` covers `buildBetterAuthOAuthResources()` and every client
 * registration is linked to a resource; startup reports a gap as an error
 * (`ensureBetterAuthOAuthPolicy`) and Better Auth refuses the affected
 * requests, but neither refuses boot. Startup deliberately does not repair:
 * `resourceSeedMode: "none"` in `lib/auth.ts` keeps resource creation out of
 * the request path, and `initializePristineBetterAuthOAuthPolicy` seeds only an
 * entirely empty auth database.
 *
 * That left adding an audience with no automated path onto an existing
 * database. The one-time 1.7 cutover command owns the same work, but it is an
 * operator script: it wants a write freeze and the private trusted-identity
 * manifest, and no deploy path runs it. Shipping an audience against that would
 * mean the next release's OAuth audiences failing on every environment until
 * somebody ran a script by hand.
 *
 * So the policy half of that backfill runs here instead, on the migrate
 * entrypoint, before the API rolls. It reuses the cutover command's own
 * functions (`seedOAuthResources`, `backfillOAuthClients`) rather than
 * reimplementing their semantics, which is what keeps a resource seeded by a
 * deploy identical to one seeded by the cutover: a missing resource is
 * inserted, and a matching one is left alone. Before seeding, a stored Stella
 * resource that lacks a scope this release configures, or carries a name an
 * earlier release configured, is brought up to this release's policy
 * (`reconcileStoredResources`); every other conflicting definition refuses the
 * transaction. The repair only adds: scopes and resources another release
 * stored stay, so the release before this one still boots after it ran. The identity half of the cutover
 * (`backfillAccounts`) stays private to that command; it needs the manifest and
 * the freeze, and nothing about adding an audience touches identities.
 *
 * Importing a `scripts/*.logic.ts` module from a repair is the existing shape
 * here: `decision-date-ceiling-repair.ts` drives `repair-decision-dates-plan.ts`
 * the same way, so one plan serves both the operator command and the deploy.
 *
 * Idempotent and self-checkpointing without bookkeeping: both functions decide
 * per row from the database's current state, so an interrupted run resumes by
 * running again and a completed run inserts and links nothing. Completion is
 * the same census the API runs at startup: every deploy reads it, a deploy
 * whose code widened the audience set fails it and repairs, and a partial
 * repair fails the deploy rather than the boot.
 *
 * Nothing here reads the API's environment. The migrate entrypoint runs with a
 * database-only environment (the ECS `api-migrate` task definition injects
 * `HOME`, `NODE_ENV` and the `DB_*` components, and nothing else), so reaching
 * the env-backed `getBetterAuthOAuthResources()` made `bun run
 * src/db/migrate.ts` die on `S3_BUCKET` before it opened a connection. The
 * origin the resource identifiers are built on therefore comes from the rows
 * already in `oauth_resource`, which carry this deployment's own absolute
 * identifiers and are written only by Stella's own seeding paths. That is exact
 * per environment with nothing to configure, and it fails closed: an empty
 * table is a fresh database, which startup's pristine seeding owns, and more
 * than one origin is an ambiguous policy a deploy must not guess at.
 */

import { panic, Result } from "better-result";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { linkOwnNativeClientResources } from "../lib/auth/oauth-own-client-links";
import { assertBetterAuthOAuthPolicyCensus } from "../lib/db/better-auth-oauth-policy-census";
import { executedRows } from "../lib/db/executed-rows";
import { runRawTransaction } from "../lib/db/raw-transaction";
import { abortTransaction } from "../lib/db/transaction-abort";
import { isRecord } from "../lib/type-guards";
import {
  buildBetterAuthOAuthResources,
  buildEveryClientOAuthResources,
  isEveryClientOAuthResource,
  releasedOAuthResourceNames,
} from "../mcp/resource-policy-contract";
import {
  backfillOAuthClients,
  seedOAuthResources,
} from "../scripts/better-auth-17-backfill.logic";
import type { BetterAuthExpectedOAuthResource } from "../scripts/better-auth-migration-audit.logic";
import { onlineMigrationParams } from "./online-migration-connection";
import type {
  CodeOwnedOnlineStep,
  OnlineMigrationConnection,
  OnlineRepair,
  OnlineRepairCompletion,
} from "./online-migration-connection";

const REPAIR_NAME = "better-auth-oauth-resources";

/**
 * Client registrations per page. The linking statement is an upsert keyed by
 * (client, resource) and every page runs inside the one repair transaction, so
 * this bounds the statement's parameter list rather than the lock duration.
 */
const CLIENT_PAGE_SIZE = 200;

/**
 * Budgets LOCAL to the repair's transaction. `oauth_resource` and
 * `oauth_client_resource` are configuration-sized tables, so this is sized for
 * a short write, not for a scan; a run that hits the lock timeout is contended
 * with another deploy holding the online-migrations lock, and the migrate
 * task's retry starts it over from a state it can read.
 */
const LOCK_TIMEOUT = "10s";
const STATEMENT_TIMEOUT = "2min";

const READ_RESOURCE_IDENTIFIERS_SQL = "SELECT identifier FROM oauth_resource";

const dialect = new PgDialect();

/**
 * The connection as the backfill functions and the census see it: a drizzle
 * fragment rendered to a parameterised query on the reserved connection, so the
 * whole repair shares the session holding the online-migrations lock.
 */
const bindTo = (connection: OnlineMigrationConnection) => ({
  execute: async (query: SQL): Promise<unknown> => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return await connection.query(text, onlineMigrationParams(params));
  },
});

/**
 * The origin this deployment's resource identifiers are built on, read off the
 * identifiers it already stores. `null` when the table is empty: a fresh
 * database has no policy to reconcile and startup's pristine seeding owns it.
 */
const readStoredOrigin = async (
  connection: OnlineMigrationConnection,
): Promise<string | null> => {
  const rows = await connection.query(READ_RESOURCE_IDENTIFIERS_SQL);
  const origins = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row["identifier"] !== "string") {
      return panic(
        `Online repair ${REPAIR_NAME}: oauth_resource has an invalid shape`,
      );
    }
    const parsed = URL.parse(row["identifier"]);
    if (parsed === null) {
      return panic(
        `Online repair ${REPAIR_NAME}: a stored resource identifier is not a URL`,
      );
    }
    origins.add(parsed.origin);
  }
  if (origins.size > 1) {
    // Two origins mean two deployments' policies in one database. Guessing
    // which one a new audience belongs to could advertise it on the wrong
    // host, so the deploy stops instead.
    return panic(
      `Online repair ${REPAIR_NAME}: oauth_resource holds ${String(origins.size)} distinct origins`,
    );
  }
  const [origin] = [...origins];
  return origin ?? null;
};

const parseOrigin = (value: string) => {
  const url = URL.parse(value);
  if (
    !url ||
    (value !== url.origin && value !== `${url.origin}/`) ||
    (url.protocol !== "https:" && url.protocol !== "http:")
  ) {
    return panic("Expected a canonical HTTP(S) origin without a path");
  }
  return url.origin;
};

/** Explicit operator cutover only. Deployment repairs never infer a move. */
export const moveBetterAuthOAuthOrigin = async (
  connection: OnlineMigrationConnection,
  origins: { from: string; to: string },
) => {
  const from = parseOrigin(origins.from);
  const to = parseOrigin(origins.to);
  if (from === to) {
    panic("OAuth origins must differ");
  }
  const moved = await runRawTransaction(connection, "BEGIN", async () => {
    await connection.execute(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await connection.execute(
      `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`,
    );
    // The operator drains all writers before this offline command. The DML
    // below also enforces both sides of each FK in the same statement.
    const stored = await readStoredOrigin(connection);
    if (stored !== from && stored !== to) {
      return panic("Stored OAuth origin does not match the requested move");
    }
    const transaction = bindTo(connection);
    if (stored === from) {
      const current = buildBetterAuthOAuthResources(from);
      await assertBetterAuthOAuthPolicyCensus(transaction, current);
      const moves = current.map(({ identifier }) => ({
        source: identifier,
        destination: new URL(new URL(identifier).pathname, to).href,
      }));
      // The FK is checked at statement end. Move both sides together while
      // preserving registration identities, policies and the exact client set.
      await transaction.execute(sql`
        WITH moves AS (
          SELECT source, destination FROM jsonb_to_recordset(${JSON.stringify(moves)}::text::jsonb)
            AS pair(source text, destination text)
        ),
        changed AS (
          UPDATE oauth_resource AS resource
             SET identifier = moves.destination, updated_at = now()
            FROM moves WHERE resource.identifier = moves.source
          RETURNING moves.source, resource.identifier
        )
        UPDATE oauth_client_resource AS link
           SET resource_id = changed.identifier
          FROM changed WHERE link.resource_id = changed.source
      `);
      if ((await readStoredOrigin(connection)) !== to) {
        return panic("Unexpected OAuth resource after origin move");
      }
    }
    await assertBetterAuthOAuthPolicyCensus(
      transaction,
      buildBetterAuthOAuthResources(to),
    );
    return { end: "commit", value: undefined };
  });
  if (moved.isErr()) {
    abortTransaction(moved.error);
  }
};

type BoundTransaction = ReturnType<typeof bindTo>;

const sortedScopes = (scopes: readonly string[]) =>
  [...new Set(scopes)].toSorted();

const writeRepairEvent = (record: Record<string, unknown>) => {
  process.stderr.write(
    `${JSON.stringify({ ...record, repair: REPAIR_NAME })}\n`,
  );
};

/**
 * A plain read: the migrate entrypoint runs repairs while holding the
 * online-migrations lock, so no other deploy rewrites the policy between this
 * read and the update, and the seeder locks each row it then verifies.
 */
const readStoredPolicies = async (
  transaction: BoundTransaction,
  expectedResources: readonly BetterAuthExpectedOAuthResource[],
) => {
  const rows = await transaction.execute(sql`
    SELECT identifier, name, disabled, allowed_scopes AS "allowedScopes"
      FROM oauth_resource
     WHERE identifier IN (${sql.join(
       expectedResources.map(({ identifier }) => sql`${identifier}`),
       sql`, `,
     )})
  `);
  const stored = new Map<
    string,
    { allowedScopes: string[] | null; disabled: boolean; name: string }
  >();
  for (const row of executedRows(rows)) {
    if (
      !isRecord(row) ||
      typeof row["identifier"] !== "string" ||
      typeof row["name"] !== "string" ||
      typeof row["disabled"] !== "boolean"
    ) {
      return panic(
        `Online repair ${REPAIR_NAME}: oauth_resource has an invalid shape`,
      );
    }
    const allowedScopes = row["allowedScopes"];
    stored.set(row["identifier"], {
      allowedScopes:
        Array.isArray(allowedScopes) &&
        allowedScopes.every((scope) => typeof scope === "string")
          ? allowedScopes
          : null,
      disabled: row["disabled"],
      name: row["name"],
    });
  }
  return stored;
};

/**
 * Brings every stored Stella resource up to the scopes and name this release
 * configures, and returns the policy the seeder then verifies each row
 * against.
 *
 * The scope sets are code: a release that gives an audience a new scope, or
 * moves a tool to another audience, changes `buildBetterAuthOAuthResources()`,
 * and the boot census then requires the stored row to hold the new set. So the
 * deploy adds every configured scope a stored row lacks. It never removes one:
 * the stored policy is the union of what the releases sharing this database
 * configure. A scope this release dropped from an audience, or one a newer
 * release added that this code has never heard of, stays stored, because the
 * release beside it in a rollout, or the one a rollback returns to, may still
 * configure it and has to boot. What this code grants is not the stored row:
 * the auth adapter narrows every resource to this code's own policy before
 * the provider reads it (`withConfiguredOAuthResources`), so a scope kept here
 * for another release is never issued by this one.
 *
 * Trust stays narrow: the row must be one of this deployment's configured
 * identifiers with the configured name or a name an earlier release
 * configured for that same audience (`releasedOAuthResourceNames`), enabled,
 * and carry a scope list. A released name is rewritten to the configured one
 * alongside the scopes. Anything else (an unknown name, a disabled audience, a
 * row without a scope restriction) is left untouched and verified against the
 * configured policy, which the seeder then refuses, because that is a policy
 * no release wrote.
 *
 * A scope that this release configures on an MCP audience for the first time,
 * while another configured audience still stores it without configuring it,
 * has moved audiences. Consents that cover the audience it left and hold that
 * scope gain the audience it moved to, so the people who already approved it
 * are not asked again when their client connects there. Tokens are left
 * alone: the narrowed policy refreshes a token for the old audience with the
 * scopes that audience still allows, and the moved scope is only ever served
 * by the audience it moved to.
 */
const reconcileStoredResources = async (
  transaction: BoundTransaction,
  expectedResources: readonly BetterAuthExpectedOAuthResource[],
): Promise<BetterAuthExpectedOAuthResource[]> => {
  const stored = await readStoredPolicies(transaction, expectedResources);
  const storedHolds = (identifier: string, scope: string): boolean =>
    stored.get(identifier)?.allowedScopes?.includes(scope) === true;
  const plans = expectedResources.map((resource) => {
    const current = stored.get(resource.identifier);
    if (
      current === undefined ||
      current.disabled ||
      (current.name !== resource.name &&
        !releasedOAuthResourceNames(resource.name).includes(current.name)) ||
      current.allowedScopes === null
    ) {
      return { change: null, verified: resource };
    }
    const before = sortedScopes(current.allowedScopes);
    const allowedScopes = sortedScopes([...before, ...resource.allowedScopes]);
    const verified = { ...resource, allowedScopes };
    if (
      allowedScopes.length === before.length &&
      current.name === resource.name
    ) {
      return { change: null, verified };
    }
    return {
      change: {
        added: allowedScopes.filter((scope) => !before.includes(scope)),
        allowedScopes,
        identifier: resource.identifier,
        kept: before.filter((scope) => !resource.allowedScopes.includes(scope)),
        name: resource.name,
        previousName: current.name,
      },
      verified,
    };
  });
  const verified = plans.map((plan) => plan.verified);
  const changes = plans.flatMap(({ change }) =>
    change === null ? [] : [change],
  );

  if (changes.length > 0) {
    await transaction.execute(sql`
      WITH expected AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(changes)}::text::jsonb)
          AS policy(identifier text, name text, "allowedScopes" jsonb)
      )
      UPDATE oauth_resource actual
         SET allowed_scopes = ARRAY(
               SELECT jsonb_array_elements_text(expected."allowedScopes")
             ),
             name = expected.name,
             updated_at = now()
        FROM expected
       WHERE actual.identifier = expected.identifier
    `);
    for (const { added, identifier, kept, name, previousName } of changes) {
      writeRepairEvent({
        added,
        event: "oauth_resource_scopes_reconciled",
        identifier,
        kept,
        ...(name === previousName ? {} : { name, previousName }),
      });
    }
  }

  const moves = expectedResources
    // A consent only ever gains an MCP audience: the API resource belongs to
    // stella's own apps alone, whatever scopes it shares.
    .filter((target) => isEveryClientOAuthResource(target))
    .flatMap(({ allowedScopes, identifier: to }) =>
      allowedScopes
        .filter((scope) => !storedHolds(to, scope))
        .flatMap((scope) =>
          expectedResources
            .filter(
              (source) =>
                source.identifier !== to &&
                storedHolds(source.identifier, scope) &&
                !source.allowedScopes.includes(scope),
            )
            .map(({ identifier: from }) => ({ from, scope, to })),
        ),
    );
  if (moves.length === 0) {
    return verified;
  }
  // One statement for every move: a consent gains each audience that one of
  // its approved scopes moved to from an audience it already covers.
  const extended = await transaction.execute(sql`
    WITH move AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(moves)}::text::jsonb)
        AS move("from" text, scope text, "to" text)
    ),
    gained AS (
      SELECT consent.id, array_agg(DISTINCT move."to" ORDER BY move."to") AS targets
        FROM oauth_consent consent
        JOIN move
          ON move."from" = ANY(consent.resources)
         AND move.scope = ANY(consent.scopes)
         AND NOT (move."to" = ANY(consent.resources))
       GROUP BY consent.id
    )
    UPDATE oauth_consent target
       SET resources = target.resources || gained.targets,
           updated_at = now()
      FROM gained
     WHERE target.id = gained.id
    RETURNING target.id, target.client_id AS "clientId", gained.targets
  `);
  for (const row of executedRows(extended)) {
    if (isRecord(row)) {
      writeRepairEvent({
        added: row["targets"],
        clientId: row["clientId"],
        consentId: row["id"],
        event: "oauth_consent_resource_extended",
      });
    }
  }
  return verified;
};

const repair = async (connection: OnlineMigrationConnection): Promise<void> => {
  const origin = await readStoredOrigin(connection);
  if (origin === null) {
    return;
  }
  const expectedResources = buildBetterAuthOAuthResources(origin);

  // Transaction boundary on a raw connection: a failure is rolled back so the
  // session stays usable for the lock release, then rethrown to fail the
  // migrate task. Seeding and linking share one transaction because a resource
  // that exists while no client is linked to it fails the census, and the
  // deploy should not be able to stop between the two.
  const repaired = await runRawTransaction(connection, "BEGIN", async () => {
    await connection.execute(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await connection.execute(
      `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`,
    );
    const transaction = bindTo(connection);

    const verifiedResources = await reconcileStoredResources(
      transaction,
      expectedResources,
    );

    const written = await (async () => {
      const seeded = await seedOAuthResources(transaction, verifiedResources);
      if (Result.isError(seeded)) {
        return Result.err(seeded.error);
      }

      const linked = await backfillOAuthClients(
        transaction,
        CLIENT_PAGE_SIZE,
        buildEveryClientOAuthResources(origin),
      );
      if (Result.isError(linked)) {
        return Result.err(linked.error);
      }

      await linkOwnNativeClientResources(transaction, origin);
      return Result.ok();
    })();
    // A refusal rolls back whatever seeding wrote before it.
    return { end: written.isOk() ? "commit" : "rollback", value: written };
  });
  if (repaired.isErr()) {
    abortTransaction(repaired.error);
  }
  if (repaired.value.isErr()) {
    abortTransaction(repaired.value.error);
  }
};

const readCompletion = async (
  connection: OnlineMigrationConnection,
): Promise<OnlineRepairCompletion> => {
  const origin = await readStoredOrigin(connection);
  if (origin === null) {
    // Nothing was owed, so nothing is incomplete. The API's own startup gate
    // seeds and then verifies a fresh database.
    return { type: "complete" };
  }
  const census = await Result.tryPromise({
    try: async () =>
      await assertBetterAuthOAuthPolicyCensus(
        bindTo(connection),
        buildBetterAuthOAuthResources(origin),
      ),
    catch: (cause) => cause,
  });
  // The same check the API runs before it serves. A failing census is what the
  // repair is for; one that still fails after it stops the deploy with the
  // repair named, instead of every API task crash-looping on its boot gate.
  return Result.isError(census)
    ? {
        cause: census.error,
        reason: "the Better Auth OAuth policy census failed",
        type: "incomplete",
      }
    : { type: "complete" };
};

// Row work in one transaction under its own LOCAL budgets: no table lock to
// gate, so it never defers.
export const BETTER_AUTH_OAUTH_RESOURCE_REPAIR = {
  introducedBy: {
    type: "code",
    owner: "src/db/better-auth-oauth-resource-repair.ts",
  },
  name: REPAIR_NAME,
  needsIndexes: [],
  readCompletion,
  repair: async (connection: OnlineMigrationConnection) => {
    await repair(connection);
    return { type: "complete" } as const;
  },
} satisfies OnlineRepair & { introducedBy: CodeOwnedOnlineStep };
