import { expect, test } from "bun:test";

import { entityFeatureGateMetadata } from "../src/db/entity-feature-gate-metadata";
import {
  effectiveEntityFeatureGateDefinitions,
  readEffectiveEntityFeatureGateDefinitions,
  readEntityFeatureGateMigrationTexts,
} from "../src/db/entity-feature-gate-migrations";
import { entityFeaturePolicyDefinitions } from "../src/db/entity-feature-policies";
import * as schema from "../src/db/schema";
import { schemaTables } from "../src/db/schema-tables";
import rolePrivilegeCensus from "../src/lib/db/role-privilege-census.json" with { type: "json" };
import { createPolicyStatementsOf } from "../src/tests/helpers/lock-taking-sql";
import {
  createPolicyStatement,
  entityFeatureGatePieces,
  entityFeatureGateTableSql,
  gateRoutineReview,
} from "./entity-feature-gate-ddl";

const expectedGateRoutineReview =
  "-- stella-migration-safety: reviewed security-definer - a gate routine generated from the schema's gate graph, replaced in place as its owner, the gate role, which is neither superuser nor BYPASSRLS; search_path is pinned to pg_catalog, then pg_temp";

test("the committed census supports the gate routine review", () => {
  expect(gateRoutineReview(rolePrivilegeCensus.roles)).toBe(
    expectedGateRoutineReview,
  );
});

for (const attribute of ["SUPERUSER", "BYPASSRLS"]) {
  test(`${attribute}:true invalidates the gate routine review`, () => {
    const census = rolePrivilegeCensus.roles.map((entry) =>
      entry.role === "stella_entity_gate"
        ? {
            ...entry,
            attributes: entry.attributes.map((value) =>
              value === `${attribute}:false` ? `${attribute}:true` : value,
            ),
          }
        : entry,
    );
    expect(() => gateRoutineReview(census)).toThrow(
      `Role stella_entity_gate lists conflicting attribute ${attribute}:true.`,
    );
  });

  test(`${attribute}:true beside ${attribute}:false invalidates the gate routine review`, () => {
    const census = rolePrivilegeCensus.roles.map((entry) =>
      entry.role === "stella_entity_gate"
        ? { ...entry, attributes: [...entry.attributes, `${attribute}:true`] }
        : entry,
    );
    expect(() => gateRoutineReview(census)).toThrow(
      `Role stella_entity_gate lists conflicting attribute ${attribute}:true.`,
    );
  });
}

test("a second gate role entry invalidates the routine review", () => {
  const gateRole = rolePrivilegeCensus.roles.find(
    ({ role }) => role === "stella_entity_gate",
  );
  if (gateRole === undefined) {
    throw new Error("The committed census has no gate role");
  }
  const census = [
    ...rolePrivilegeCensus.roles,
    { ...gateRole, attributes: ["BYPASSRLS:true", "SUPERUSER:true"] },
  ];
  expect(() => gateRoutineReview(census)).toThrow(
    "Role stella_entity_gate appears more than once in the privilege census.",
  );
});

test("a missing gate role attribute invalidates the routine review", () => {
  const census = rolePrivilegeCensus.roles.map((entry) =>
    entry.role === "stella_entity_gate"
      ? {
          ...entry,
          attributes: entry.attributes.filter(
            (value) => value !== "SUPERUSER:false",
          ),
        }
      : entry,
  );
  expect(() => gateRoutineReview(census)).toThrow(
    "Role stella_entity_gate is missing required attribute SUPERUSER:false.",
  );
});

test("a missing gate role invalidates the routine review", () => {
  const census = rolePrivilegeCensus.roles.filter(
    ({ role }) => role !== "stella_entity_gate",
  );
  expect(() => gateRoutineReview(census)).toThrow(
    "Role stella_entity_gate is missing from the privilege census.",
  );
});

/** The gate role switch, carrying its migration safety review. */
const reviewedRoleSwitch = (set: "TRUE" | "FALSE") =>
  expect.stringMatching(
    new RegExp(
      `^-- stella-migration-safety: reviewed grant-privileges - [^\\n]+\\nGRANT stella_entity_gate TO CURRENT_USER WITH SET ${set};$`,
      "u",
    ),
  );

const tables = schemaTables(schema);
const descriptors = entityFeatureGateMetadata(tables);

test("today's schema needs no gate DDL", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  expect(entityFeatureGateTableSql(tables, descriptors, effective)).toEqual([]);
});

// A new table's schema migration creates its visibility policies (declared by
// `entityFeaturePolicies`) but not the gate triggers or the gate role's
// grants; a policy is no evidence of the rest.
test("a table with its policies but no triggers or grants still gets them", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const table = "legal_list_item_sources";
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    triggers: new Map(
      [...effective.triggers].filter(([key]) => !key.startsWith(`${table}.`)),
    ),
    grants: new Map([...effective.grants].filter(([key]) => key !== table)),
  }).join("\n");

  expect(statements).toMatch(
    /CREATE TRIGGER entity_feature_gate_write BEFORE INSERT OR UPDATE OF [^;]*"entity_feature_gate"[^;]* ON public\."legal_list_item_sources"/u,
  );
  expect(statements).toMatch(
    /CREATE TRIGGER entity_feature_gate_repair_missing AFTER INSERT OR UPDATE OF [^;]* ON public\."legal_list_item_sources"/u,
  );
  expect(statements).toContain(`ON public."${table}" TO stella_entity_gate;`);
  expect(statements).not.toContain("CREATE POLICY");
});

test("a CREATE-then-DROP write-trigger history restores the trigger", async () => {
  const table = "legal_list_item_sources";
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const history = effectiveEntityFeatureGateDefinitions([
    `CREATE TRIGGER entity_feature_gate_write BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION entity_feature_gate_write(); DROP TRIGGER entity_feature_gate_write ON ${table};`,
  ]);
  const triggers = new Map(effective.triggers);
  if (!history.triggers.has(`${table}.entity_feature_gate_write`)) {
    triggers.delete(`${table}.entity_feature_gate_write`);
  }
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    triggers,
  });
  expect(statements.join("\n")).toMatch(
    /CREATE TRIGGER entity_feature_gate_write BEFORE INSERT OR UPDATE OF [^;]*"entity_feature_gate"[^;]* ON public\."legal_list_item_sources"/u,
  );
});

// A row trigger that misses a column its gate is derived from would leave the
// gate of an update stale; one without a column list, as earlier tables have,
// covers every column.
test("a row trigger scoped to other columns than the gate's is replaced", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const key = "notifications.entity_feature_gate_write";
  const stored = effective.triggers.get(key) ?? "";
  expect(stored).toContain('"comment_id"');
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    triggers: new Map(effective.triggers).set(
      key,
      stored.replace(', "comment_id"', ""),
    ),
  });
  const dropped = statements.indexOf(
    'DROP TRIGGER entity_feature_gate_write ON public."notifications";',
  );
  expect(dropped).toBeGreaterThan(-1);
  expect(statements.join("\n")).toContain(stored);
});

test("a row trigger is kept in either right form, however it is spaced, and replaced in any other", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const key = "notifications.entity_feature_gate_write";
  const stored = effective.triggers.get(key) ?? "";
  const stateOf = (sql: string) =>
    entityFeatureGatePieces(tables, descriptors, {
      ...effective,
      triggers: new Map(effective.triggers).set(key, sql),
    }).find(({ id }) => id === `trigger:${key}`)?.state;
  const everyUpdate = stored.replace(/ UPDATE OF .*? ON /u, " UPDATE ON ");

  expect(stateOf(stored.replaceAll(" ", "\n  "))).toBe("present");
  expect(stateOf(everyUpdate)).toBe("present");
  expect(
    stateOf(
      stored.replace("UPDATE OF", "UPDATE\n OF").replace(', "comment_id"', ""),
    ),
  ).toBe("stale");
  expect(stateOf(everyUpdate.replace(" OR UPDATE", ""))).toBe("stale");
});

test("a dropped parent propagation trigger is restored", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const history = effectiveEntityFeatureGateDefinitions([
    `CREATE TRIGGER entity_feature_gate_update AFTER UPDATE ON entities FOR EACH STATEMENT EXECUTE FUNCTION entity_feature_gate_propagate(); DROP TRIGGER entity_feature_gate_update ON entities;`,
  ]);
  const triggers = new Map(effective.triggers);
  if (!history.triggers.has("entities.entity_feature_gate_update")) {
    triggers.delete("entities.entity_feature_gate_update");
  }
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    triggers,
  });
  expect(statements.join("\n")).toContain(
    'CREATE TRIGGER entity_feature_gate_update AFTER UPDATE ON public."entities"',
  );
});

test("a dropped maintenance grant is restored", async () => {
  const table = "legal_list_item_sources";
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const history = effectiveEntityFeatureGateDefinitions([
    `GRANT SELECT (id), UPDATE (entity_feature_gate) ON ${table} TO stella_entity_gate; REVOKE SELECT ON ${table} FROM stella_entity_gate;`,
  ]);
  const grants = new Map(effective.grants);
  if (!history.grants.has(table)) {
    grants.delete(table);
  }
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    grants,
  });
  expect(statements.join("\n")).toContain(
    `ON public."${table}" TO stella_entity_gate;`,
  );
});

test("a table granted fewer columns than its reference columns is granted them again", async () => {
  const table = "legal_list_item_sources";
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const grants = new Map(effective.grants);
  grants.set(
    table,
    `GRANT SELECT ("id"), UPDATE ("entity_feature_gate") ON public."${table}" TO stella_entity_gate`,
  );
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    grants,
  }).join("\n");
  expect(statements).toContain(`ON public."${table}" TO stella_entity_gate;`);
  // Only the grant is issued again: the table is gated already.
  expect(statements).not.toContain("CREATE TRIGGER");
  expect(statements).not.toContain("entity_feature_gate_states_check");
});

// The gate migration created the row-gate routines as the gate role, and
// only a routine's owner may replace it or change its privileges.
// One test per piece state; each piece is judged and repaired on its own.

test("present: every piece of today's schema is present", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const pieces = entityFeatureGatePieces(tables, descriptors, effective);
  expect(pieces.length).toBeGreaterThan(0);
  expect(pieces.filter(({ state }) => state !== "present")).toEqual([]);
});

test("absent: a missing gate-role routine is recreated as its owner", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const functions = new Map(effective.functions);
  functions.delete("entity_feature_gate_propagate");
  expect(
    entityFeatureGateTableSql(tables, descriptors, { ...effective, functions }),
  ).toEqual(
    expect.arrayContaining([
      "SET LOCAL ROLE stella_entity_gate;",
      expect.stringMatching(
        /^-- stella-migration-safety: reviewed security-definer - [^\n]+\nCREATE OR REPLACE FUNCTION public\.entity_feature_gate_propagate\(\)/u,
      ),
      "RESET ROLE;",
    ]),
  );
});

test("stale: a changed routine is replaced, as its owner when the gate role owns it", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const functions = new Map(effective.functions);
  functions.set(
    "entity_feature_gate_graph",
    "CREATE OR REPLACE FUNCTION public.entity_feature_gate_graph() older",
  );
  functions.set(
    "entity_feature_gate_propagate",
    "CREATE OR REPLACE FUNCTION public.entity_feature_gate_propagate() older",
  );
  const pieces = entityFeatureGatePieces(tables, descriptors, {
    ...effective,
    functions,
  });
  const graph = pieces.find(
    ({ id }) => id === "routine:entity_feature_gate_graph",
  );
  const propagate = pieces.find(
    ({ id }) => id === "routine:entity_feature_gate_propagate",
  );
  expect(graph?.state).toBe("stale");
  expect(graph?.repair).toHaveLength(1);
  expect(propagate?.state).toBe("stale");
  expect(propagate?.repair.slice(0, 3)).toEqual([
    "GRANT CREATE ON SCHEMA public TO stella_entity_gate;",
    reviewedRoleSwitch("TRUE"),
    "SET LOCAL ROLE stella_entity_gate;",
  ]);
  expect(propagate?.repair.slice(-3)).toEqual([
    "RESET ROLE;",
    reviewedRoleSwitch("FALSE"),
    "REVOKE CREATE ON SCHEMA public FROM stella_entity_gate;",
  ]);
});

test("over-granted: an unchanged routine PUBLIC may execute again is revoked as its owner", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const revokes = new Set(effective.revokes);
  revokes.delete("entity_feature_gate_propagate()");
  expect(
    entityFeatureGateTableSql(tables, descriptors, { ...effective, revokes }),
  ).toEqual([
    "GRANT CREATE ON SCHEMA public TO stella_entity_gate;",
    reviewedRoleSwitch("TRUE"),
    "SET LOCAL ROLE stella_entity_gate;",
    "REVOKE ALL ON FUNCTION public.entity_feature_gate_propagate() FROM PUBLIC;",
    "RESET ROLE;",
    reviewedRoleSwitch("FALSE"),
    "REVOKE CREATE ON SCHEMA public FROM stella_entity_gate;",
  ]);
});

test("disabled: a disabled trigger is enabled, never created again", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const key = "legal_list_item_sources.entity_feature_gate_write";
  const triggers = new Map(effective.triggers);
  triggers.delete(key);
  expect(
    entityFeatureGateTableSql(tables, descriptors, {
      ...effective,
      triggers,
      disabledTriggers: new Set([key]),
    }),
  ).toEqual([
    'ALTER TABLE public."legal_list_item_sources" ENABLE TRIGGER entity_feature_gate_write;',
  ]);
});

test("absent index: a complete table that lost only a gate index gets that index back", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const key = [...effective.indexes.keys()].at(0) ?? "";
  expect(key).not.toBe("");
  const indexes = new Map(effective.indexes);
  indexes.delete(key);
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    indexes,
  });
  expect(statements).toHaveLength(1);
  expect(statements.at(0)).toContain(
    `INDEX CONCURRENTLY "${key.slice(key.indexOf(".") + 1)}"`,
  );
});

test("the generator spells every gate policy exactly as online DDL does", async () => {
  for (const policyName of [
    "workspace_entity_feature",
    "entity_feature_gate_maintenance",
  ]) {
    const policies = entityFeaturePolicyDefinitions(tables, policyName);
    expect(policies.map(createPolicyStatement)).toEqual(
      await createPolicyStatementsOf(policies),
    );
  }
});

test("a trigger history leaves in REPLICA mode is repaired to plain ENABLE", async () => {
  const statements = entityFeatureGateTableSql(
    tables,
    descriptors,
    effectiveEntityFeatureGateDefinitions([
      ...(await readEntityFeatureGateMigrationTexts()),
      'ALTER TABLE public."legal_list_item_sources" ENABLE REPLICA TRIGGER entity_feature_gate_write;',
    ]),
  );
  expect(statements).toEqual([
    'ALTER TABLE public."legal_list_item_sources" ENABLE TRIGGER entity_feature_gate_write;',
  ]);
});

// Creating a trigger needs EXECUTE on its routine, which PUBLIC lacks; the
// gate migration granted it to the migrating session around its triggers.
test("created triggers are wrapped in a temporary EXECUTE grant made as the routines' owner", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const key = "legal_list_item_sources.entity_feature_gate_write";
  const triggers = new Map(effective.triggers);
  triggers.delete(key);
  const statements = entityFeatureGateTableSql(tables, descriptors, {
    ...effective,
    triggers,
  });
  const routines =
    "public.entity_feature_gate_write(), public.entity_feature_gate_propagate(), public.entity_feature_gate_repair_missing()";
  const create = statements.findIndex((statement) =>
    statement.startsWith("CREATE TRIGGER entity_feature_gate_write "),
  );
  expect(statements.slice(create - 5, create)).toEqual([
    reviewedRoleSwitch("TRUE"),
    "SET LOCAL ROLE stella_entity_gate;",
    `GRANT EXECUTE ON FUNCTION ${routines} TO SESSION_USER;`,
    "RESET ROLE;",
    reviewedRoleSwitch("FALSE"),
  ]);
  expect(statements.slice(create + 1, create + 6)).toEqual([
    reviewedRoleSwitch("TRUE"),
    "SET LOCAL ROLE stella_entity_gate;",
    `REVOKE EXECUTE ON FUNCTION ${routines} FROM SESSION_USER;`,
    "RESET ROLE;",
    reviewedRoleSwitch("FALSE"),
  ]);
});
