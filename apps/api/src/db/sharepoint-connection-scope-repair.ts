import { panic } from "better-result";
import type { DriverValueDecoder, SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

/**
 * Online repair behind `sharepoint_connections_state_fields_check`, which
 * 20261120134500_sharepoint_calendar_capability added NOT VALID: a connection
 * that reads as connected names the scopes Microsoft granted. Connections
 * stored before that rule carry status `connected` and no scope; every reader
 * already treats one as reconnect-required, and `markReconnectRequired` moves
 * it there on its next use. This moves the rest the same way, and then
 * validates the constraint.
 *
 * It writes only `status` (and `updated_at`) on rows that match exactly
 * `status = 'connected' AND scope IS NULL`; tokens and every other column stay
 * as stored, so the owner reconnects as they would have on the next use. Each
 * moved connection is reported by id, one event per row, in the repair's log.
 *
 * Self-checkpointing: a moved connection leaves the selection, so an
 * interrupted run resumes by running again, and a second run moves nothing.
 * The NOT VALID constraint already refuses a new connected row without a
 * scope, so a completed pass leaves nothing for validation to find.
 * Completion is the catalog fact `pg_constraint.convalidated`.
 */
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";

import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import type { TransitionTransaction } from "@/api/lib/db/transitions";
import { isRecord } from "@/api/lib/type-guards";

import { loadGateHealthConfig } from "../env-online-index";
import { createBackfillRuntime } from "./backfill-runtime";
import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import { onlineMigrationParams } from "./online-migration-connection";
import type {
  MigrationOwnedOnlineRepair,
  OnlineMigrationConnection,
} from "./online-migration-connection";
import { sharepointConnections } from "./schema/sharepoint";

const REPAIR_NAME = "sharepoint-connection-scope";
const TABLE_NAME = "sharepoint_connections";
const CONSTRAINT_NAME = "sharepoint_connections_state_fields_check";

export const SHAREPOINT_CONNECTION_SCOPE_CONSTRAINTS = [
  { tableName: TABLE_NAME, constraintName: CONSTRAINT_NAME },
] as const satisfies readonly OnlineConstraintValidation[];

/**
 * Connections per transaction. Each move is fenced on its own row's token
 * and the transition owner takes one fence per statement, so a unit moves one
 * connection, and the backfill pass is the loop between units.
 */
const BATCH = 1;

const MOVABLE = "status = 'connected' AND scope IS NULL";

type Query = Pick<OnlineMigrationConnection, "query">;

const dialect = new PgDialect();

/**
 * A rendered query with its byte parameters (the token fence) bound as hex
 * text and decoded in SQL: the migrate connection binds scalars only, and
 * an untyped text parameter compared with a bytea column would be read as
 * bytea input by PostgreSQL but refused by the test database's driver.
 * `decode($n, 'hex')` types the parameter as text in both.
 */
export const bindBytesAsHex = (
  text: string,
  params: readonly unknown[],
): { text: string; params: unknown[] } => {
  const decoded = text.replaceAll(
    /\$(\d+)(?!\d)/gu,
    (placeholder, at: string) =>
      params[
        (parseIntegerToken(at, { sign: "unsigned" }).unwrapOr(undefined) ??
          panic("A query placeholder names its parameter's position")) - 1
      ] instanceof Uint8Array
        ? `decode(${placeholder}, 'hex')`
        : placeholder,
  );
  return {
    text: decoded,
    params: params.map((param, index) => {
      if (!(param instanceof Uint8Array)) {
        return param;
      }
      // Each byte parameter is rendered once; any other count means the
      // placeholder also appears somewhere it must not be rewritten.
      const placeholder = `decode($${String(index + 1)}, 'hex')`;
      return decoded.split(placeholder).length === 2
        ? Buffer.from(param).toString("hex")
        : panic("A byte parameter must be rendered exactly once");
    }),
  };
};

/**
 * The batch transaction as the transition owner sees it: a drizzle fragment
 * rendered to a parameterised query on the same connection.
 */
const bindTo = (tx: Query): TransitionTransaction => ({
  execute: async (query: SQLWrapper | string) => {
    if (typeof query === "string") {
      return await tx.query(query, []);
    }
    const rendered = dialect.sqlToQuery(query.getSQL());
    const bound = bindBytesAsHex(rendered.sql, rendered.params);
    return await tx.query(bound.text, onlineMigrationParams(bound.params));
  },
  rollback: () =>
    panic(
      "SharePoint connection repair: the batch transaction cannot roll back",
    ),
});

const decodeId: DriverValueDecoder<
  SafeId<"sharepointConnection">,
  unknown
> = sharepointConnections.id;

/**
 * Moves the next connection through the connection lifecycle's owner and
 * returns its id if it moved. The transition is fenced on the token its row
 * was read with: a reconnect stores a new token together with its granted
 * scope, so a connection that reconnects meanwhile is left as it is.
 * `selected` counts the rows read: a unit whose row went stale still
 * selected one, and the pass ends only when nothing is selected.
 */
const moveBatch = async (
  tx: Query,
  size: number,
): Promise<{ selected: number; moved: string[] }> => {
  const [candidate, ...rest] = (
    await tx.query(
      `SELECT id, access_token_encrypted AS fence
         FROM public."${TABLE_NAME}"
        WHERE ${MOVABLE}
        ORDER BY id
        LIMIT $1`,
      [size],
    )
  ).map((row) =>
    isRecord(row) && row["fence"] instanceof Uint8Array
      ? {
          id: decodeId.mapFromDriverValue(row["id"]),
          fence: Buffer.from(row["fence"]),
        }
      : panic("SharePoint connection repair read an invalid row"),
  );
  if (rest.length > 0) {
    return panic("SharePoint connection repair read more than one row");
  }
  if (candidate === undefined) {
    return { selected: 0, moved: [] };
  }
  const result = await transition({
    tx: bindTo(tx),
    spec: TRANSITIONS.sharepointConnections,
    id: candidate.id,
    options: {
      from: ["connected"],
      to: "reconnect_required",
      fence: candidate.fence,
      set: { updatedAt: new Date() },
    },
    // The repair's log is this transition's record: each moved id is
    // reported once its batch commits.
    recordTransitionAuditEvent: async () => await Promise.resolve(),
  });
  // Stale: the connection reconnected (a new token) after it was read.
  return {
    selected: 1,
    moved: result.type === "transitioned" ? [result.row.id] : [],
  };
};

const hasMovable = async (connection: Query): Promise<boolean> =>
  (
    await connection.query(
      `SELECT 1 FROM public."${TABLE_NAME}" WHERE ${MOVABLE} LIMIT 1`,
      [],
    )
  ).length > 0;

type RepairRuntimeOptions = {
  readVerdict?: () => Promise<Verdict>;
  sleep?: (milliseconds: number) => Promise<void>;
  clock?: () => number;
  log?: (record: unknown) => void;
};

const writeEvent = (record: unknown) => {
  process.stderr.write(`${JSON.stringify(record)}\n`);
};

const moveUntilEmpty = async (
  connection: OnlineMigrationConnection,
  { readVerdict, sleep = Bun.sleep, clock, log }: RepairRuntimeOptions,
) => {
  const report = log ?? writeEvent;
  const runtime = createBackfillRuntime({
    slotPriority: { kind: "backfill" },
    name: REPAIR_NAME,
    tableName: TABLE_NAME,
    initialSize: BATCH,
    config: { ...loadGateHealthConfig(), minSize: BATCH, maxSize: BATCH },
    connection,
    readVerdict,
    clock,
    log,
  });
  try {
    return await runBackfillPass({
      holdPolicy: "propagate",
      sleep,
      step: async () => {
        const batch = await runtime.step(async ({ tx, size }) => {
          const { selected, moved } = await moveBatch(tx, size);
          return { cursor: null, done: selected === 0, value: moved };
        });
        // Reported once the batch has committed, so every id named was moved.
        for (const connectionId of batch.value) {
          report({
            repair: REPAIR_NAME,
            event: "sharepoint_connection_reconnect_required",
            connectionId,
          });
        }
        return batch;
      },
    });
  } finally {
    await runtime.close();
  }
};

export const createSharepointConnectionScopeRepair = (
  options: RepairRuntimeOptions = {},
): MigrationOwnedOnlineRepair => ({
  introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
  name: REPAIR_NAME,
  needsIndexes: [],
  needsRepairs: {
    none: "The migration's other repair works on court decisions alone.",
  },
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      constraintName: CONSTRAINT_NAME,
      repairName: REPAIR_NAME,
      backfillName: REPAIR_NAME,
      tableName: TABLE_NAME,
    }),
  repair: async (connection, tables) => {
    // Nothing to move means no metric source is needed either.
    if (await hasMovable(connection)) {
      const pass = await moveUntilEmpty(connection, options);
      if (pass.isErr()) {
        throw pass.error;
      }
    }
    return await validateOnlineConstraints({
      connection,
      tables,
      constraints: SHAREPOINT_CONNECTION_SCOPE_CONSTRAINTS,
    });
  },
});

export const SHAREPOINT_CONNECTION_SCOPE_REPAIR =
  createSharepointConnectionScopeRepair();
