import { describe, expect, test } from "bun:test";
import { sql as sqlText } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  aggregateExecutionRows,
  aggregateFences,
  aggregateRecorder,
  plantedBlockingUpgradeAtHighWater,
  plantedDescendingBlockingAcquisition,
  plantedWeakerHeldModeReuse,
} from "@/api/tests/fixtures/aggregate-lock-order";

import {
  AggregateLockBusy,
  lockCaseLawDecisionRows,
  lockCaseLawKeys,
  lockCitationGraphGate,
  lockCitationGraphGateWithin,
  lockDepartingOrganizations,
  lockDepartingOrganizationWithHoldFence,
  lockDepartingTimePolicies,
  lockDepartingTimerOwner,
  lockTimerOwner,
  lockWorkspaceLifecycle,
  lockWorkspaceLifecycles,
  orderTimePolicyBeforeTimers,
  ROW_LOCK_MODES,
  tryLockCaseLawKey,
  withAggregateLock,
  withAggregateSavepoint,
  withAggregateTransaction,
  withBillingMatterAdvisoryLocks,
} from "./aggregate-lock";

/** A transaction that records each statement and grants every lock. */
const corpusLockRecorder = () => {
  const statements: string[] = [];
  const tx = {
    execute: async (statement: SQL) => {
      const { sql } = new PgDialect().sqlToQuery(statement);
      statements.push(sql);
      return sql.includes("pg_try_advisory_xact_lock")
        ? [{ locked: true }]
        : [];
    },
  };
  return { tx, statements };
};

const DECISION = createSafeId<"caseLawDecision">();

describe("case-law corpus lock order", () => {
  test("the declared order runs, and the gate asked for again while held is no wait", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCaseLawKeys({
      tx,
      namespace: "corpusAddress",
      keys: ["legal-corpus/packs/a"],
    });
    await lockCitationGraphGate({ tx, mode: "exclusive" });
    await lockCaseLawDecisionRows({ tx, decisionIds: [DECISION] });
    await lockCitationGraphGate({ tx, mode: "shared" });
    expect(statements).toHaveLength(4);
  });

  test("an address lock after the graph refuses before its statement", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCitationGraphGate({ tx, mode: "exclusive" });
    expect(
      await rejectionOf(
        lockCaseLawKeys({
          tx,
          namespace: "corpusAddress",
          keys: ["legal-corpus/packs/a"],
        }),
      ),
    ).toMatchObject({
      message: "Take the corpusAddress lock before the citationGraph lock",
    });
    expect(statements).toHaveLength(1);
  });

  test("a second call for new addresses refuses; one for held addresses is no wait", async () => {
    const { tx, statements } = corpusLockRecorder();
    const lock = async (...keys: string[]) =>
      await lockCaseLawKeys({ tx, namespace: "corpusAddress", keys });
    await lock("legal-corpus/packs/a", "legal-corpus/packs/b");
    await lockCitationGraphGate({ tx, mode: "exclusive" });
    await lock("legal-corpus/packs/b");
    expect(statements).toHaveLength(3);

    const other = corpusLockRecorder();
    await lockCaseLawKeys({
      tx: other.tx,
      namespace: "corpusAddress",
      keys: ["legal-corpus/packs/a"],
    });
    expect(
      await rejectionOf(
        lockCaseLawKeys({
          tx: other.tx,
          namespace: "corpusAddress",
          keys: ["legal-corpus/packs/a", "legal-corpus/packs/b"],
        }),
      ),
    ).toMatchObject({
      message: "Take every corpusAddress lock of a transaction in one call",
    });
    expect(other.statements).toHaveLength(1);
  });

  test("the graph after decision rows refuses before its statement", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCaseLawDecisionRows({ tx, decisionIds: [DECISION] });
    expect(
      await rejectionOf(lockCitationGraphGate({ tx, mode: "exclusive" })),
    ).toMatchObject({
      message: "Take the citationGraph lock before the decisionRows lock",
    });
    expect(statements).toHaveLength(1);
  });

  test("a queued graph admission after decision rows refuses before it waits", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCaseLawDecisionRows({ tx, decisionIds: [DECISION] });
    expect(
      await rejectionOf(lockCitationGraphGateWithin({ tx, waitMs: 1000 })),
    ).toMatchObject({
      message: "Take the citationGraph lock before the decisionRows lock",
    });
    expect(statements).toHaveLength(1);
  });

  test("a queued graph admission that times out holds nothing after it", async () => {
    const statements: string[] = [];
    // The server's answer to a wait that ran past its lock timeout.
    const timedOut = Object.assign(new Error("lock timeout"), {
      code: "55P03",
    });
    let gateWaited = false;
    const tx = {
      execute: async (statement: SQL) => {
        const { sql } = new PgDialect().sqlToQuery(statement);
        statements.push(sql);
        // Only the gate's wait runs out; the address lock after it is granted.
        if (!gateWaited && sql.includes("pg_advisory_xact_lock(")) {
          gateWaited = true;
          return await Promise.reject(timedOut);
        }
        // The timeouts the wait restores after its savepoint.
        return sql.includes("current_setting")
          ? [{ statement_timeout: "0", lock_timeout: "0" }]
          : [];
      },
    };
    expect(await lockCitationGraphGateWithin({ tx, waitMs: 10 })).toBe(false);
    // Not admitted: an address lock is not ranked after a graph it never held.
    await lockCaseLawKeys({
      tx,
      namespace: "corpusAddress",
      keys: ["legal-corpus/packs/a"],
    });
    expect(statements.at(-1)).toContain("pg_advisory_xact_lock");
  });

  test("an admitted queued graph admission bars an address lock after it", async () => {
    const statements: string[] = [];
    const tx = {
      execute: async (statement: SQL) => {
        const { sql } = new PgDialect().sqlToQuery(statement);
        statements.push(sql);
        return await Promise.resolve(
          sql.includes("current_setting")
            ? [{ statement_timeout: "0", lock_timeout: "0" }]
            : [],
        );
      },
    };
    expect(await lockCitationGraphGateWithin({ tx, waitMs: 10 })).toBe(true);
    const taken = statements.length;
    expect(
      await rejectionOf(
        lockCaseLawKeys({
          tx,
          namespace: "corpusAddress",
          keys: ["legal-corpus/packs/a"],
        }),
      ),
    ).toMatchObject({
      message: "Take the corpusAddress lock before the citationGraph lock",
    });
    expect(statements).toHaveLength(taken);
  });

  test("an address taken without waiting after the graph still bars waiting for another", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCitationGraphGate({ tx, mode: "exclusive" });
    expect(
      await tryLockCaseLawKey({
        tx,
        namespace: "corpusAddress",
        key: "legal-corpus/packs/a",
      }),
    ).toBe(true);
    expect(
      await rejectionOf(
        lockCaseLawKeys({
          tx,
          namespace: "corpusAddress",
          keys: ["legal-corpus/packs/b"],
        }),
      ),
    ).toMatchObject({
      message: "Take the corpusAddress lock before the citationGraph lock",
    });
    expect(statements).toHaveLength(2);
  });

  test("upgrading a shared gate to exclusive after decision rows refuses before its statement", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCitationGraphGate({ tx, mode: "shared" });
    await lockCaseLawDecisionRows({ tx, decisionIds: [DECISION] });
    await lockCitationGraphGate({ tx, mode: "shared" });
    expect(
      await rejectionOf(lockCitationGraphGate({ tx, mode: "exclusive" })),
    ).toMatchObject({
      message: "Take the citationGraph lock before the decisionRows lock",
    });
    expect(statements).toHaveLength(3);
  });

  test("other key schemes are outside the order", async () => {
    const { tx, statements } = corpusLockRecorder();
    await lockCaseLawDecisionRows({ tx, decisionIds: [DECISION] });
    await lockCaseLawKeys({ tx, namespace: "documentFetch", keys: [DECISION] });
    expect(statements).toHaveLength(2);
  });
});

describe("blocking aggregate order regressions", () => {
  test("chat revision locks scope the thread to its principal and the message to its thread", async () => {
    const fixture = aggregateFences();
    const { tx, statements } = aggregateRecorder();

    expect(await withAggregateLock({ ...fixture.chatThread, tx })).toEqual({
      status: "locked",
    });
    expect(await withAggregateLock({ ...fixture.chatMessage, tx })).toEqual({
      status: "locked",
    });

    expect(statements).toHaveLength(2);
    expect(statements.at(0)?.sql).toContain('FROM "public"."chat_threads"');
    expect(statements.at(0)?.sql).toContain('"organization_id" =');
    expect(statements.at(0)?.sql).toContain('"user_id" =');
    expect(statements.at(0)?.params).toEqual([
      fixture.chatThread.id.id,
      fixture.chatThread.id.organizationId,
      fixture.chatThread.id.userId,
    ]);
    expect(statements.at(1)?.sql).toContain('FROM "public"."chat_messages"');
    expect(statements.at(1)?.sql).toContain('"thread_id" =');
    expect(statements.at(1)?.params).toEqual([
      fixture.chatMessage.id.id,
      fixture.chatThread.id.id,
    ]);
  });

  test("reader answer locks scope the answer to its principal and the message to its answer", async () => {
    const fixture = aggregateFences();
    const { tx, statements } = aggregateRecorder();

    expect(await withAggregateLock({ ...fixture.readerAnswer, tx })).toEqual({
      status: "locked",
    });
    expect(
      await withAggregateLock({ ...fixture.readerAnswerMessage, tx }),
    ).toEqual({ status: "locked" });

    expect(statements).toHaveLength(2);
    expect(statements.at(0)?.sql).toContain(
      'FROM "public"."legal_reader_answers"',
    );
    expect(statements.at(0)?.sql).toContain('"organization_id" =');
    expect(statements.at(0)?.sql).toContain('"user_id" =');
    expect(statements.at(0)?.params).toEqual([
      fixture.readerAnswer.id.id,
      fixture.readerAnswer.id.organizationId,
      fixture.readerAnswer.id.userId,
    ]);
    expect(statements.at(1)?.sql).toContain(
      'FROM "public"."legal_reader_answer_messages"',
    );
    expect(statements.at(1)?.sql).toContain('"answer_id" =');
    expect(statements.at(1)?.params).toEqual([
      fixture.readerAnswerMessage.id.id,
      fixture.readerAnswer.id.id,
    ]);
  });

  test("a reader answer message fence cannot precede its answer fence", async () => {
    const fixture = aggregateFences();
    const { tx, statements } = aggregateRecorder();

    await withAggregateLock({ ...fixture.readerAnswerMessage, tx });
    expect(
      await rejectionOf(withAggregateLock({ ...fixture.readerAnswer, tx })),
    ).toMatchObject({ message: "Aggregate lock rank inversion" });
    expect(statements).toHaveLength(1);
  });

  test("a planted descending blocking request never reaches its SQL acquisition", async () => {
    const { tx, statements } = aggregateRecorder();
    expect(
      await rejectionOf(plantedDescendingBlockingAcquisition(tx)),
    ).toMatchObject({
      message: "Aggregate lock rank inversion",
    });
    expect(statements).toHaveLength(1);
    expect(statements.at(0)?.sql).toContain('FROM "public"."workspaces"');
    expect(statements.at(0)?.sql).not.toContain("advisory_xact_lock");
  });

  test("a planted stronger request cannot reuse an earlier weaker fence after a higher rank", async () => {
    const { tx, statements } = aggregateRecorder();
    expect(await rejectionOf(plantedWeakerHeldModeReuse(tx))).toMatchObject({
      message:
        "Take the strongest aggregate row mode first; use NOWAIT for upgrades",
    });
    expect(statements).toHaveLength(2);
    expect(statements.at(0)?.sql).toContain("FOR KEY SHARE");
    expect(statements.at(1)?.sql).toContain('FROM "public"."entities"');
  });

  test("all sixteen held/requested mode pairs preserve SQL strength and reject unfenced upgrades", async () => {
    for (const [heldIndex, heldMode] of ROW_LOCK_MODES.entries()) {
      for (const [requestedIndex, requestedMode] of ROW_LOCK_MODES.entries()) {
        const fixture = aggregateFences();
        const { tx, statements } = aggregateRecorder();
        await withAggregateLock({ ...fixture.workspace, mode: heldMode, tx });
        await withAggregateLock({ ...fixture.entity, tx });
        const requested = withAggregateLock({
          ...fixture.workspace,
          mode: requestedMode,
          tx,
        });
        // PostgreSQL row-mode exclusion dominance increases in the declared mode order.
        if (requestedIndex > heldIndex) {
          expect(await rejectionOf(requested)).toMatchObject({
            message:
              "Take the strongest aggregate row mode first; use NOWAIT for upgrades",
          });
          expect(statements).toHaveLength(2);
          continue;
        }
        expect(await requested).toEqual({ status: "locked" });
        expect(statements).toHaveLength(3);
        expect(statements.at(0)?.sql).toContain(
          `FOR ${heldMode.toUpperCase()}`,
        );
        expect(statements.at(2)?.sql).toContain(
          `FOR ${requestedMode.toUpperCase()}`,
        );
      }
    }
  });

  test("a planted blocking upgrade at the high-water never issues upgrade SQL", async () => {
    const { tx, statements } = aggregateRecorder();
    expect(
      await rejectionOf(plantedBlockingUpgradeAtHighWater(tx)),
    ).toMatchObject({
      message:
        "Take the strongest aggregate row mode first; use NOWAIT for upgrades",
    });
    expect(statements).toHaveLength(1);
    expect(statements.at(0)?.sql).toContain("FOR KEY SHARE");
    expect(statements.at(0)?.sql).not.toContain("FOR UPDATE");
  });

  test("a strongest initial fence permits weaker requests after higher ranks", async () => {
    const fixture = aggregateFences();
    const { tx, statements } = aggregateRecorder();
    await withAggregateLock({ ...fixture.workspace, mode: "update", tx });
    await withAggregateLock({ ...fixture.entity, tx });
    expect(
      await withAggregateLock({ ...fixture.workspace, mode: "share", tx }),
    ).toEqual({ status: "locked" });
    expect(statements).toHaveLength(3);
    expect(statements.at(0)?.sql).toContain("FOR UPDATE");
    expect(statements.at(2)?.sql).toContain("FOR SHARE");
  });

  test("an empty tracked root rejects an escaped handle after completion", async () => {
    const { tx, statements } = aggregateRecorder();
    const database = {
      transaction: async <Value>(
        run: (transaction: typeof tx) => Promise<Value>,
      ) => await run(tx),
    };
    const escaped = await withAggregateTransaction(
      database,
      async (transaction) => transaction,
    );
    const fixture = aggregateFences();
    expect(
      await rejectionOf(
        withAggregateLock({ ...fixture.workspace, tx: escaped }),
      ),
    ).toMatchObject({ message: "Aggregate savepoint transaction is closed" });
    expect(statements).toHaveLength(0);
  });

  test("a busy nonblocking lower-rank advisory preserves the transaction high-water", async () => {
    const fixture = aggregateFences();
    const statements: ReturnType<PgDialect["sqlToQuery"]>[] = [];
    const tx = {
      execute: async (statement: SQL) => {
        const built = new PgDialect().sqlToQuery(statement);
        statements.push(built);
        if (built.sql.includes("pg_try_advisory_xact_lock")) {
          return [{ key1: 1, key2: 2, acquired: false }];
        }
        return aggregateExecutionRows(statement);
      },
    };
    await withAggregateLock({ ...fixture.entity, tx });
    const refused = await withAggregateLock({
      ...fixture.orgFeatureAdmission,
      wait: "nowait",
      tx,
    });
    expect(refused.status).toBe("busy");
    expect(refused).toMatchObject({ error: expect.any(AggregateLockBusy) });
    expect(statements.at(1)?.sql).toContain("pg_try_advisory_xact_lock");
    expect(
      await rejectionOf(withAggregateLock({ ...fixture.workspace, tx })),
    ).toMatchObject({ message: "Aggregate lock rank inversion" });
    expect(statements).toHaveLength(2);
    expect(await withAggregateLock({ ...fixture.processingClaim, tx })).toEqual(
      { status: "locked" },
    );
    expect(statements).toHaveLength(3);
  });

  test("workspace membership locks preserve their physical key and tenant scope", async () => {
    const fixture = aggregateFences();
    const workspaceMember = {
      aggregate: "memberCleanup",
      id: {
        type: "workspace-member",
        id: "matter-member",
        workspaceId: fixture.workspace.id.id,
      },
      mode: "key share",
    } as const;
    const { tx, statements } = aggregateRecorder();
    expect(await withAggregateLock({ ...workspaceMember, tx })).toEqual({
      status: "locked",
    });
    expect(statements.at(0)?.sql).toContain(
      'FROM "public"."workspace_members"',
    );
    expect(statements.at(0)?.params).toEqual([
      "matter-member",
      fixture.workspace.id.id,
    ]);
    expect(statements.at(0)?.sql).toContain("FOR KEY SHARE");
  });
});

type RecorderTx = ReturnType<typeof aggregateRecorder>["tx"];

/** The recorder as a driver transaction that can open savepoints. */
const savepointParent = (tx: RecorderTx) => ({
  ...tx,
  rollback: () => undefined,
  transaction: async <Value>(run: (savepoint: RecorderTx) => Promise<Value>) =>
    await run({ execute: tx.execute }),
});

describe("time policy before a member's timers", () => {
  const INVERSION =
    "Take the organization's time policy before a member's timers";
  const timerOwner = () => ({
    organizationId: aggregateFences().workspace.id.organizationId,
    userId: toSafeId<"user">("timer-owner"),
  });
  const departure = (organizationId: SafeId<"organization">) =>
    ({ organizationIds: [organizationId], wait: "block" }) as const;

  test("the policy refuses before its statement while only the timers are held", async () => {
    const owner = timerOwner();
    const { tx, statements } = aggregateRecorder();
    await lockTimerOwner(tx, owner);
    expect(() => {
      orderTimePolicyBeforeTimers(tx, owner.organizationId);
    }).toThrow(INVERSION);
    expect(
      await rejectionOf(
        lockDepartingTimePolicies({ tx, ...departure(owner.organizationId) }),
      ),
    ).toMatchObject({ message: INVERSION });
    expect(statements).toHaveLength(1);
  });

  test("the policy, the timers and the policy again run", async () => {
    const owner = timerOwner();
    const { tx, statements } = aggregateRecorder();
    await lockDepartingTimePolicies({
      tx,
      ...departure(owner.organizationId),
    });
    await lockDepartingTimerOwner(tx, owner);
    await lockDepartingTimePolicies({
      tx,
      ...departure(owner.organizationId),
    });
    orderTimePolicyBeforeTimers(tx, owner.organizationId);
    expect(
      statements.map(({ sql }) => /FROM "public"\."(\w+)"/u.exec(sql)?.[1]),
    ).toEqual(["organization", "organization_settings", undefined]);
  });

  test("the organization's row refuses once its settings are held", async () => {
    const { organizationId } = timerOwner();
    const { tx, statements } = aggregateRecorder();
    await withAggregateLock({
      aggregate: "organizationSettings",
      id: organizationId,
      mode: "share",
      tx,
    });
    expect(
      await rejectionOf(
        lockDepartingTimePolicies({ tx, ...departure(organizationId) }),
      ),
    ).toMatchObject({ message: "Aggregate lock rank inversion" });
    expect(statements).toHaveLength(1);
  });

  test("a removal takes the organization with its hold fence, then the settings", async () => {
    const { organizationId } = timerOwner();
    const { tx, statements } = aggregateRecorder();
    await lockDepartingOrganizationWithHoldFence(tx, organizationId);
    await lockDepartingTimePolicies({ tx, ...departure(organizationId) });
    expect(statements).toHaveLength(2);
    expect(statements[0]?.sql).toMatch(
      /FOR KEY SHARE\) ordered .*pg_advisory_xact_lock_shared/u,
    );
    expect(statements[1]?.sql).toContain("organization_settings");
  });

  test("the organization and its fence refuse once the settings are held", async () => {
    const { organizationId } = timerOwner();
    const { tx, statements } = aggregateRecorder();
    await withAggregateLock({
      aggregate: "organizationSettings",
      id: organizationId,
      mode: "share",
      tx,
    });
    expect(
      await rejectionOf(
        lockDepartingOrganizationWithHoldFence(tx, organizationId),
      ),
    ).toMatchObject({ message: "Aggregate lock rank inversion" });
    expect(statements).toHaveLength(1);
  });

  test("the organizations held once are not locked again", async () => {
    const { organizationId } = timerOwner();
    const { tx, statements } = aggregateRecorder();
    const organizations = departure(organizationId);
    await lockDepartingOrganizations({ tx, ...organizations });
    await lockDepartingOrganizations({ tx, ...organizations });
    expect(statements).toHaveLength(1);
    await lockDepartingTimePolicies({ tx, ...organizations });
    expect(statements).toHaveLength(2);
  });

  test("a departure without the policy may not take the timers", async () => {
    const { tx, statements } = aggregateRecorder();
    expect(
      await rejectionOf(lockDepartingTimerOwner(tx, timerOwner())),
    ).toMatchObject({
      message: "A departure takes the time policy before the member's timers",
    });
    expect(statements).toHaveLength(0);
  });

  test("timers locked in a savepoint count for its parent", async () => {
    const owner = timerOwner();
    const parent = savepointParent(aggregateRecorder().tx);
    await withAggregateSavepoint(parent, async (tx) => {
      await lockTimerOwner(tx, owner);
    });
    expect(() => {
      orderTimePolicyBeforeTimers(parent, owner.organizationId);
    }).toThrow(INVERSION);
  });
});

describe("matter key before matter row", () => {
  const INVERSION = "Take the matter key before the matter row";

  test("the key refuses before its statement while only the row is held", async () => {
    const { workspace } = aggregateFences();
    const { tx, statements } = aggregateRecorder();
    await withAggregateLock({ ...workspace, tx });
    expect(
      await rejectionOf(lockWorkspaceLifecycle(tx, workspace.id.id)),
    ).toMatchObject({ message: INVERSION });
    expect(statements).toHaveLength(1);
  });

  test("the key, the row and the key again run", async () => {
    const { workspace } = aggregateFences();
    const { tx, statements } = aggregateRecorder();
    await lockWorkspaceLifecycle(tx, workspace.id.id);
    await withAggregateLock({ ...workspace, tx });
    await lockWorkspaceLifecycle(tx, workspace.id.id);
    expect(statements).toHaveLength(3);
  });

  test("another matter's key does not cover this matter's row", async () => {
    const { workspace } = aggregateFences();
    const other = aggregateFences().workspace;
    const { tx } = aggregateRecorder();
    await lockWorkspaceLifecycle(tx, other.id.id);
    await withAggregateLock({ ...workspace, tx });
    expect(
      await rejectionOf(lockWorkspaceLifecycle(tx, workspace.id.id)),
    ).toMatchObject({ message: INVERSION });
  });

  test("keys a query chose stand for every matter", async () => {
    const { workspace } = aggregateFences();
    const { tx } = aggregateRecorder();
    await withBillingMatterAdvisoryLocks(tx, sqlText`SELECT 1 AS lock_key`);
    await withAggregateLock({ ...workspace, tx });
    await lockWorkspaceLifecycle(tx, workspace.id.id);
  });

  test("several keys refuse before their statement while one row is held", async () => {
    const { workspace } = aggregateFences();
    const other = aggregateFences().workspace;
    const { tx, statements } = aggregateRecorder();
    await withAggregateLock({ ...workspace, tx });
    expect(
      await rejectionOf(
        lockWorkspaceLifecycles(tx, [other.id.id, workspace.id.id]),
      ),
    ).toMatchObject({ message: INVERSION });
    expect(statements).toHaveLength(1);
  });

  test("a key covers its matter in either letter case", async () => {
    const { workspace } = aggregateFences();
    const { tx, statements } = aggregateRecorder();
    await lockWorkspaceLifecycle(
      tx,
      toSafeId<"workspace">(workspace.id.id.toUpperCase()),
    );
    await withAggregateLock({ ...workspace, tx });
    await lockWorkspaceLifecycle(tx, workspace.id.id);
    expect(statements.at(0)?.params).toEqual([workspace.id.id]);
  });

  test("a key taken in a savepoint that rolled back covers nothing", async () => {
    const { workspace } = aggregateFences();
    const { tx } = aggregateRecorder();
    const parent = savepointParent(tx);
    const refusal = new AggregateLockBusy({
      aggregate: "workspace",
      message: "Roll back",
    });
    expect(
      await rejectionOf(
        withAggregateSavepoint(parent, async (savepoint) => {
          await lockWorkspaceLifecycle(savepoint, workspace.id.id);
          throw refusal;
        }),
      ),
    ).toBe(refusal);
    await withAggregateLock({ ...workspace, tx: parent });
    expect(
      await rejectionOf(lockWorkspaceLifecycle(parent, workspace.id.id)),
    ).toMatchObject({ message: INVERSION });
  });

  test("a savepoint's committed key covers its parent", async () => {
    const { workspace } = aggregateFences();
    const { tx, statements } = aggregateRecorder();
    const parent = savepointParent(tx);
    await withAggregateSavepoint(
      parent,
      async (savepoint) =>
        await lockWorkspaceLifecycle(savepoint, workspace.id.id),
    );
    await withAggregateLock({ ...workspace, tx: parent });
    await lockWorkspaceLifecycle(parent, workspace.id.id);
    expect(statements).toHaveLength(3);
  });
});
