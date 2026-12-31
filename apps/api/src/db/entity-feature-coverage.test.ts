import { expect, test } from "bun:test";
import { foreignKey, getTableConfig, pgTable, uuid } from "drizzle-orm/pg-core";

import { entityFeatureCoverageViolations } from "@/api/db/entity-feature-coverage";
import {
  entityFeaturePolicies,
  entityFeaturePolicyDefinitions,
} from "@/api/db/entity-feature-policies";
import { wsPolicies } from "@/api/db/rls";
import * as schema from "@/api/db/schema";
import { createPolicyStatementsOf } from "@/api/tests/helpers/lock-taking-sql";

import { readEffectiveEntityFeatureGateDefinitions } from "./entity-feature-gate-migrations";
import { schemaTables } from "./schema-tables";

test("every app-readable entity relation inherits feature visibility", () => {
  const tables = schemaTables(schema);
  expect(entityFeatureCoverageViolations(tables)).toEqual([]);
});

test("an additional entity reader without the owner fails the census", () => {
  const reader = pgTable(
    "fixture_entity_reader",
    {
      entityId: uuid("entity_id").references(() => schema.entities.id),
    },
    () => wsPolicies(),
  );
  expect(entityFeatureCoverageViolations([reader])).toEqual([
    "fixture_entity_reader.entity_id requires a classified entity relationship",
  ]);
});

test("an indirect projection reader without the owner fails the census", () => {
  const reader = pgTable(
    "fixture_projection_reader",
    {
      entityId: uuid("entity_id").references(
        () => schema.searchDocuments.entityId,
      ),
    },
    () => wsPolicies(),
  );
  expect(entityFeatureCoverageViolations([reader])).toEqual([
    "fixture_projection_reader.entity_id requires a classified entity relationship",
  ]);
});

test("context rows remain visible while owned content inherits visibility", () => {
  const context = pgTable(
    "fixture_context_reader",
    { entityId: uuid("entity_id").references(() => schema.entities.id) },
    (table) =>
      wsPolicies({
        columns: table,
        references: new Map([
          [table.entityId, { target: "entities", kind: "context" }],
        ]),
      }),
  );
  const owned = pgTable(
    "fixture_owned_reader",
    { entityId: uuid("entity_id").references(() => schema.entities.id) },
    (table) =>
      wsPolicies({
        columns: table,
        references: new Map([
          [table.entityId, { target: "entities", kind: "owned-content" }],
        ]),
      }),
  );
  expect(entityFeatureCoverageViolations([context, owned])).toEqual([]);
  const policies = getTableConfig(owned).policies;
  const withoutOwner = policies.filter(
    (policy) => policy.name !== "workspace_entity_feature",
  );
  const unprotected = pgTable(
    "fixture_owned_reader",
    { entityId: uuid("entity_id").references(() => schema.entities.id) },
    (table) => {
      entityFeaturePolicies(
        table,
        new Map([
          [table.entityId, { target: "entities", kind: "owned-content" }],
        ]),
      );
      return withoutOwner;
    },
  );
  expect(entityFeatureCoverageViolations([unprotected])).toEqual([
    "fixture_owned_reader.entity_id requires the entity feature owner",
  ]);
});

test("a record owned by a fenced parent row inherits the parent's visibility", () => {
  const unfenced = pgTable(
    "fixture_parent_reader",
    {
      runId: uuid("run_id").references(() => schema.documentTranslationRuns.id),
    },
    () => wsPolicies(),
  );
  expect(entityFeatureCoverageViolations([unfenced])).toEqual([
    "fixture_parent_reader.run_id requires a classified parent relationship",
  ]);
  const misattributed = pgTable(
    "fixture_parent_reader",
    {
      runId: uuid("run_id").references(() => schema.documentTranslationRuns.id),
    },
    (table) =>
      wsPolicies({
        columns: table,
        references: new Map([
          [
            table.runId,
            { kind: "owned-by-parent", parent: schema.correspondence },
          ],
        ]),
      }),
  );
  expect(entityFeatureCoverageViolations([misattributed])).toEqual([
    "fixture_parent_reader.run_id requires a classified parent relationship",
  ]);
  const fenced = pgTable(
    "fixture_parent_reader",
    {
      runId: uuid("run_id").references(() => schema.documentTranslationRuns.id),
    },
    (table) =>
      wsPolicies({
        columns: table,
        references: new Map([
          [
            table.runId,
            {
              kind: "owned-by-parent",
              parent: schema.documentTranslationRuns,
            },
          ],
        ]),
      }),
  );
  expect(entityFeatureCoverageViolations([fenced])).toEqual([]);
  const withoutFence = getTableConfig(fenced).policies.filter(
    (policy) => policy.name !== "workspace_entity_feature",
  );
  const unprotected = pgTable(
    "fixture_parent_reader",
    {
      runId: uuid("run_id").references(() => schema.documentTranslationRuns.id),
    },
    (table) => {
      entityFeaturePolicies(
        table,
        new Map([
          [
            table.runId,
            {
              kind: "owned-by-parent",
              parent: schema.documentTranslationRuns,
            },
          ],
        ]),
      );
      return withoutFence;
    },
  );
  expect(entityFeatureCoverageViolations([unprotected])).toEqual([
    "fixture_parent_reader.run_id requires the parent feature fence",
  ]);
});

test("a record owned by an unfenced parent needs no fence", () => {
  const reader = pgTable(
    "fixture_unfenced_parent_reader",
    {
      workspaceId: uuid("workspace_id").references(() => schema.workspaces.id),
    },
    () => wsPolicies(),
  );
  expect(entityFeatureCoverageViolations([reader])).toEqual([]);
});

// The migrations hold two wordings of the `entities` policy and the online
// repair accepts both, so entity-feature-coverage.db.test.ts asks the repair.
const withoutEntitiesText = (statements: readonly string[]) =>
  statements
    .map((statement) =>
      statement.includes('ON "public"."entities"')
        ? "entities: checked by the online repair"
        : statement,
    )
    .toSorted();

test("the committed migration matches every schema-owned visibility policy", async () => {
  const effective = await readEffectiveEntityFeatureGateDefinitions();
  const statements = [...effective.policies]
    .filter(([key]) => key.endsWith(".workspace_entity_feature"))
    .map(([, statement]) => statement);
  const tables = schemaTables(schema);
  expect(withoutEntitiesText(statements)).toEqual(
    withoutEntitiesText(
      await createPolicyStatementsOf(entityFeaturePolicyDefinitions(tables)),
    ),
  );
  expect(
    statements.some((statement) =>
      statement.includes('ON "public"."time_entries"'),
    ),
  ).toBe(false);
  expect(
    statements.some((statement) =>
      statement.includes('ON "public"."expenses"'),
    ),
  ).toBe(false);
});

test("a composite entity relationship also requires a classification", () => {
  const reader = pgTable(
    "fixture_composite_reader",
    {
      entityId: uuid("entity_id"),
      workspaceId: uuid("workspace_id"),
    },
    (table) => [
      foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [schema.entities.id, schema.entities.workspaceId],
      }),
      ...wsPolicies(),
    ],
  );
  expect(entityFeatureCoverageViolations([reader])).toEqual([
    "fixture_composite_reader.entity_id requires a classified entity relationship",
  ]);
});
