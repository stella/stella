import { describe, expect, test } from "bun:test";

import { entityFeatureGateMetadata } from "@/api/db/entity-feature-gate-metadata";
import { entityFeaturePolicyDefinitions } from "@/api/db/entity-feature-policies";
import * as schema from "@/api/db/schema";
import {
  blockStatementsOf,
  lockTakingSqlOf,
} from "@/api/tests/helpers/lock-taking-sql";

import {
  createEntityFeatureGateRepair,
  ENTITY_FEATURE_GATE_CONSTRAINT_NAMES,
} from "./entity-feature-gate-repair";
import type { OnlineTableGate, PolicyDefinition } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import { schemaTables } from "./schema-tables";

const RELATIONS = ["alpha", "beta", "gamma"] as const;

/** Every gate check of every relation, as a fresh backfill leaves them. */
const ALL_NOT_VALID: ReadonlySet<string> = new Set(
  RELATIONS.flatMap((tableName) =>
    ENTITY_FEATURE_GATE_CONSTRAINT_NAMES.map(
      (constraintName) => `${tableName}.${constraintName}`,
    ),
  ),
);

const policyOf = (tableName: string): PolicyDefinition => ({
  tableName,
  name: "workspace_entity_feature",
  as: "restrictive",
  for: "all",
  role: "stella",
  using: `"${tableName}"."entity_feature_gate" = 'open'`,
  withCheck: `"${tableName}"."entity_feature_gate" = 'open'`,
});

/**
 * A database whose relations are all backfilled, with the relations in
 * `cutOver` already on their row-local policy and every gate check validated
 * but those named `table.constraint` in `holdsNotValid`. A replaced policy
 * counts as cut over from then on, and a validated check as valid.
 */
const fixture = (
  cutOver: ReadonlySet<string>,
  holdsNotValid: ReadonlySet<string> = new Set(),
) => {
  const policies = new Set(cutOver);
  const notValid = new Set(holdsNotValid);
  const connection: OnlineMigrationConnection = {
    execute: async () => undefined,
    query: async (query, params = []) => {
      if (query.includes("jsonb_each(public.entity_feature_gate_graph())")) {
        return RELATIONS.map((name) => ({ name, keys: ["id"] }));
      }
      if (query.includes("entity_feature_gate_backfill($1, NULL, 0)")) {
        return [{ pending: false }];
      }
      if (query.includes('AS "cutOver"')) {
        const tableName = params.at(1);
        return [
          { cutOver: typeof tableName === "string" && policies.has(tableName) },
        ];
      }
      if (query.includes("pg_constraint")) {
        return [
          {
            isValidated: !notValid.has(
              `${String(params.at(1))}.${String(params.at(2))}`,
            ),
          },
        ];
      }
      throw new TypeError(`Unexpected query: ${query}`);
    },
    release: () => undefined,
  };
  return { connection, policies, notValid };
};

/** Runs gated work in place, recording each statement; `defer` holds a step. */
const recordingGate = (
  { policies, notValid }: { policies: Set<string>; notValid: Set<string> },
  defer: ReadonlySet<string> = new Set(),
) => {
  const ran: { step: string; statements: string[] }[] = [];
  const tables: OnlineTableGate = {
    run: async ({ target, work }) => {
      if (defer.has(target.name)) {
        return {
          type: "deferred",
          step: target.name,
          attempt: "stopped",
          retryAfterMs: 5,
        };
      }
      await work({
        // The gate's CHECK constraints reach no forced row security.
        query: async (query) =>
          query.includes('"forcedTables"')
            ? [{ forcedTables: "", public: true }]
            : [],
        run: async (statement) => {
          const statements = target.name.endsWith(".workspace_entity_feature")
            ? await blockStatementsOf(statement)
            : [await lockTakingSqlOf(statement)];
          ran.push({ step: target.name, statements });
          if (target.name.endsWith(".workspace_entity_feature")) {
            policies.add(target.tableName);
          }
          const validated = /VALIDATE CONSTRAINT "(\w+)"/u.exec(
            statements.join(";"),
          )?.[1];
          if (validated !== undefined) {
            notValid.delete(`${target.tableName}.${validated}`);
          }
        },
      });
      return { type: "complete" };
    },
  };
  return { ran, tables };
};

const repair = createEntityFeatureGateRepair({
  readPolicies: () => RELATIONS.map(policyOf),
});

const cutOverSteps = (ran: { step: string; statements: string[] }[]) =>
  ran.filter(({ step }) => step.endsWith(".workspace_entity_feature"));

describe("entity feature gate cutover", () => {
  test("replaces each relation's policy on its own, after every backfill", async () => {
    const state = fixture(new Set(), ALL_NOT_VALID);
    const { ran, tables } = recordingGate(state);
    expect(await repair.repair(state.connection, tables)).toEqual({
      type: "complete",
    });
    // Every relation is analyzed and validated before the first cutover.
    expect([...new Set(ran.map(({ step }) => step))]).toEqual([
      ...RELATIONS.map((name) => `${name}.entity_feature_gate`),
      ...RELATIONS.map((name) => `${name}.workspace_entity_feature`),
    ]);
    expect(cutOverSteps(ran)).toEqual(
      RELATIONS.map((name) => ({
        step: `${name}.workspace_entity_feature`,
        statements: [
          `DROP POLICY IF EXISTS "workspace_entity_feature" ON "public"."${name}"`,
          `CREATE POLICY "workspace_entity_feature" ON "public"."${name}" AS RESTRICTIVE FOR ALL TO "stella" USING ("${name}"."entity_feature_gate" = 'open') WITH CHECK ("${name}"."entity_feature_gate" = 'open')`,
        ],
      })),
    );
  });

  test("a deferred relation stops the cutover there, and the next run resumes it", async () => {
    const state = fixture(new Set(["alpha"]));
    const held = recordingGate(
      state,
      new Set(["beta.workspace_entity_feature"]),
    );
    expect(await repair.repair(state.connection, held.tables)).toEqual({
      type: "deferred",
      step: "beta.workspace_entity_feature",
      attempt: "stopped",
      retryAfterMs: 5,
    });
    // alpha was already cut over; gamma waits behind beta.
    expect(cutOverSteps(held.ran)).toEqual([]);
    expect([...state.policies]).toEqual(["alpha"]);
    const resumed = recordingGate(state);
    expect(await repair.repair(state.connection, resumed.tables)).toEqual({
      type: "complete",
    });
    expect(cutOverSteps(resumed.ran).map(({ step }) => step)).toEqual([
      "beta.workspace_entity_feature",
      "gamma.workspace_entity_feature",
    ]);
  });

  test("a rerun after every relation is cut over replaces nothing", async () => {
    const state = fixture(new Set(RELATIONS));
    const { ran, tables } = recordingGate(state);
    expect(await repair.repair(state.connection, tables)).toEqual({
      type: "complete",
    });
    // Validated checks leave nothing to analyze: no relation takes a lock.
    expect(ran).toEqual([]);
  });

  test("validates only the gate checks a relation still holds NOT VALID", async () => {
    const state = fixture(
      new Set(RELATIONS),
      new Set(["beta.entity_feature_gate_ready_check"]),
    );
    const { ran, tables } = recordingGate(state);
    expect(await repair.repair(state.connection, tables)).toEqual({
      type: "complete",
    });
    const validations = ran.flatMap(({ step, statements }) =>
      statements
        .filter((statement) => statement.includes("VALIDATE CONSTRAINT"))
        .map(() => step),
    );
    expect(validations).toEqual(["beta.entity_feature_gate"]);
    // Relations whose checks already hold skip the gate, ANALYZE included.
    expect([...new Set(ran.map(({ step }) => step))]).toEqual([
      "beta.entity_feature_gate",
    ]);
    expect(
      ran
        .flatMap(({ statements }) => statements)
        .find((statement) => statement.includes("VALIDATE CONSTRAINT")),
    ).toContain('VALIDATE CONSTRAINT "entity_feature_gate_ready_check"');
  });

  test("analyzes a relation awaiting cutover even when its checks hold", async () => {
    const state = fixture(new Set(["alpha", "gamma"]));
    const { ran, tables } = recordingGate(state);
    expect(await repair.repair(state.connection, tables)).toEqual({
      type: "complete",
    });
    expect(ran).toEqual([
      {
        step: "beta.entity_feature_gate",
        statements: ['ANALYZE public."beta"'],
      },
      {
        step: "beta.workspace_entity_feature",
        statements: [
          `DROP POLICY IF EXISTS "workspace_entity_feature" ON "public"."beta"`,
          `CREATE POLICY "workspace_entity_feature" ON "public"."beta" AS RESTRICTIVE FOR ALL TO "stella" USING ("beta"."entity_feature_gate" = 'open') WITH CHECK ("beta"."entity_feature_gate" = 'open')`,
        ],
      },
    ]);
  });

  test("the schema defines the policy of every gate relation", () => {
    const tables = schemaTables(schema);
    const policies = new Set(
      entityFeaturePolicyDefinitions(tables).map(({ tableName }) => tableName),
    );
    const relations = entityFeatureGateMetadata(tables).map(
      ({ tableName }) => tableName,
    );
    expect(relations.length).toBeGreaterThan(0);
    expect(relations.filter((tableName) => !policies.has(tableName))).toEqual(
      [],
    );
  });
});
