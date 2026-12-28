/**
 * The record of settled repairs only feeds the regression report. A repair it
 * names is read from its own state on every run, so one that is reopened, or
 * finalized a second time, is still repaired and verified. The exact-base
 * rehearsal relies on this when it leaves such names out of its comparison.
 */
import { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { defaultConfig } from "@stll/db-load-gate/health";

import { readOnlineIndexConfig } from "../env-online-index";
import { readReadyOnlineCatalog } from "../tests/ready-online-catalog";
import { NOTIFICATION_TASK_ASSIGNED_CONSTRAINT_VALIDATIONS } from "./notification-task-assigned-constraint-validation";
import { readConstraintPresence } from "./online-constraint-completion";
import {
  createUngatedTableGateForTests,
  OnlineConstraintViolatedError,
} from "./online-ddl";
import type {
  OnlineMigrationConnection,
  OnlineRepair,
} from "./online-migration-connection";
import {
  ONLINE_MIGRATION_REPAIRS,
  type OnlineRepairLogRecord,
  pendingOnlineUnitKey,
  runNextPendingOnlineUnit,
  runOnlineMigrations,
  SETTLED_REPAIRS_STATE,
} from "./online-migrations";
import {
  ONLINE_SCOPE,
  type OnlineScope,
  onlineStepLifecycle,
} from "./online-step-lifecycle";

const CONSTRAINT = "notifications_entity_type_check";

/**
 * The registered repair, under a name whose lifecycle the case needs. PGlite
 * has one session, so the lock gate, which observes from a second, is left out.
 */
const validationNamed = (name: string): OnlineRepair => {
  const registered = NOTIFICATION_TASK_ASSIGNED_CONSTRAINT_VALIDATIONS.find(
    (repair) => repair.name === CONSTRAINT,
  );
  if (registered === undefined) {
    throw new TypeError(`Expected the ${CONSTRAINT} repair`);
  }
  return {
    ...registered,
    name,
    repair: async (connection) =>
      await registered.repair(
        connection,
        createUngatedTableGateForTests(connection),
      ),
  };
};

const nameWithLifecycle = (lifecycle: OnlineScope) => {
  const name = ONLINE_MIGRATION_REPAIRS.map((repair) => repair.name).find(
    (candidate) => onlineStepLifecycle("repair", candidate) === lifecycle,
  );
  if (name === undefined) {
    throw new TypeError(`Expected a ${lifecycle} repair`);
  }
  return name;
};

/** A database an earlier release settled `name` on, its check widened since. */
const settledDatabase = async (name: string) => {
  const database = new PGlite();
  await database.exec(`
    CREATE TABLE notifications (id text PRIMARY KEY, entity_type text);
    CREATE TABLE database_backfill_states (
      name text PRIMARY KEY, cursor text, batch jsonb NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL);
    INSERT INTO notifications VALUES ('n1', 'entity');`);
  await database.query(
    "INSERT INTO database_backfill_states (name, cursor, batch) VALUES ($1, $2, '{}')",
    [SETTLED_REPAIRS_STATE, JSON.stringify([name])],
  );
  const widen = async (...entityTypes: string[]) =>
    await database.exec(`
      ALTER TABLE notifications DROP CONSTRAINT IF EXISTS ${CONSTRAINT};
      ALTER TABLE notifications ADD CONSTRAINT ${CONSTRAINT}
        CHECK (entity_type IN (${entityTypes.map((type) => `'${type}'`).join(",")})) NOT VALID;`);
  await widen("entity", "task");

  const reserve = async (): Promise<OnlineMigrationConnection> =>
    await Promise.resolve({
      execute: async (statement, parameters = []) => {
        await database.query(statement, [...parameters]);
      },
      query: async (statement, parameters = []) =>
        readReadyOnlineCatalog(
          statement,
          parameters,
          "99999999999999_later_release",
        ) ?? (await database.query(statement, [...parameters])).rows,
      release: () => {},
    });
  const events: OnlineRepairLogRecord[] = [];
  const options = {
    repairs: [validationNamed(name)],
    indexGate: {
      ebs: { type: "disabled" },
      config: {
        ...readOnlineIndexConfig({}),
        health: { ...defaultConfig, busyWindows: [] },
      },
    },
    reserveObserver: reserve,
    timing: { clock: () => 0, emit: () => {} },
    log: (record: OnlineRepairLogRecord) => {
      events.push(record);
    },
  } as const;
  return {
    database,
    events,
    widen,
    migrate: async (scope: OnlineScope) =>
      await runOnlineMigrations(
        { reserve },
        { ...options, scope, settlement: "tracked" },
      ),
    drain: async () => await runNextPendingOnlineUnit({ reserve }, options),
    presence: async () =>
      await readConstraintPresence({
        connection: await reserve(),
        tableName: "notifications",
        constraintName: CONSTRAINT,
        reader: "test",
      }),
    [Symbol.asyncDispose]: async () => await database.close(),
  };
};

describe("a repair the record of settled repairs already names", () => {
  test("is validated by a full migrate run once it is pending again", async () => {
    await using settled = await settledDatabase(
      nameWithLifecycle(ONLINE_SCOPE.pending),
    );
    expect(await settled.presence()).toBe("not_valid");
    expect(await settled.migrate(ONLINE_SCOPE.all)).toEqual({
      type: "complete",
    });
    expect(await settled.presence()).toBe("valid");
    expect(settled.events).toEqual([]);
  });

  test("is left to the pending runner by a finalized migrate run, which validates it", async () => {
    const name = nameWithLifecycle(ONLINE_SCOPE.pending);
    await using settled = await settledDatabase(name);
    expect(await settled.migrate(ONLINE_SCOPE.finalized)).toEqual({
      type: "complete",
    });
    expect(await settled.presence()).toBe("not_valid");
    expect(await settled.drain()).toMatchObject({
      type: "ran",
      step: { kind: "repair", name },
      outcome: { type: "complete" },
    });
    expect(await settled.presence()).toBe("valid");
    expect(await settled.drain()).toMatchObject({
      type: "idle",
      proven: [pendingOnlineUnitKey({ kind: "repair", name })],
    });
  });

  test("is validated by a finalized migrate run once it is finalized again, however often its check is widened", async () => {
    const name = nameWithLifecycle(ONLINE_SCOPE.finalized);
    await using settled = await settledDatabase(name);
    expect(await settled.migrate(ONLINE_SCOPE.finalized)).toEqual({
      type: "complete",
    });
    expect(await settled.presence()).toBe("valid");
    // The report shows that the run read the record it did not act on.
    const reported = () =>
      settled.events.map((record) =>
        record.event === "migrate.online_repair_regressed"
          ? record.repairs.map((repair) => repair.name)
          : record.event,
      );
    expect(reported()).toEqual([[name]]);
    await settled.widen("entity", "task", "document");
    expect(await settled.presence()).toBe("not_valid");
    expect(await settled.migrate(ONLINE_SCOPE.finalized)).toEqual({
      type: "complete",
    });
    expect(await settled.presence()).toBe("valid");
    expect(reported()).toEqual([[name], [name]]);
  });

  test("fails the run when its rows do not satisfy the check, whichever lifecycle it has", async () => {
    for (const lifecycle of [ONLINE_SCOPE.pending, ONLINE_SCOPE.finalized]) {
      await using settled = await settledDatabase(nameWithLifecycle(lifecycle));
      // The row predates the check, as NOT VALID allows.
      await settled.widen("task");
      const run = await Result.tryPromise(
        async () => await settled.migrate(ONLINE_SCOPE.all),
      );
      expect(run.isErr() ? run.error.cause : run).toBeInstanceOf(
        OnlineConstraintViolatedError,
      );
      expect(await settled.presence()).toBe("not_valid");
    }
  });
});
