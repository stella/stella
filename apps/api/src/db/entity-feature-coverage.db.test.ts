import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { entityFeaturePolicyDefinitions } from "@/api/db/entity-feature-policies";
import * as schema from "@/api/db/schema";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { readCutOver } from "./entity-feature-gate-repair";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import { schemaTables } from "./schema-tables";

// This database is built from the schema, so it holds the schema's policies.
let client: PGlite;
let connection: Pick<OnlineMigrationConnection, "query">;

beforeAll(async () => {
  client = await createTestPglite();
  connection = {
    query: async (statement, params = []) =>
      (await client.query(statement, [...params])).rows,
  };
});

afterAll(async () => {
  await client.close();
});

test("the online repair accepts every visibility policy the schema declares", async () => {
  const relations = entityFeaturePolicyDefinitions(schemaTables(schema)).map(
    ({ tableName }) => tableName,
  );
  expect(relations).toContain("entities");

  const refused: string[] = [];
  for (const relation of relations) {
    if (!(await readCutOver(connection, relation))) {
      refused.push(relation);
    }
  }
  expect(refused).toEqual([]);
});

const FEATURE =
  "coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb";

test.each([
  {
    change: "without the feature condition",
    fence: "list_item_type IS NULL OR list_item_type = 'task'",
  },
  {
    change: "for another list item type",
    fence: `list_item_type IS NULL OR list_item_type = 'provision' OR ${FEATURE} ? 'legal-lists'`,
  },
  {
    change: "for another feature",
    fence: `list_item_type IS NULL OR list_item_type = 'task' OR ${FEATURE} ? 'other'`,
  },
])(
  "the online repair refuses the entities policy $change",
  async ({ fence }) => {
    expect(await readCutOver(connection, "entities")).toBe(true);
    await client.exec("BEGIN");
    try {
      await client.exec(
        `ALTER POLICY workspace_entity_feature ON public.entities USING (${fence}) WITH CHECK (${fence})`,
      );
      expect(await readCutOver(connection, "entities")).toBe(false);
    } finally {
      await client.exec("ROLLBACK");
    }
  },
);
