import { expect, test } from "bun:test";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import { ENTITY_FEATURE_GATE_REPAIR } from "./entity-feature-gate-repair";
import type { OnlineMigrationConnection } from "./online-migration-connection";

test("cutover completion requires the entire root list-item gate", async () => {
  const client = await createTestPglite();
  const connection: OnlineMigrationConnection = {
    execute: async (statement, params = []) => {
      await client.query(statement, [...params]);
    },
    query: async (statement, params = []) =>
      (await client.query(statement, [...params])).rows,
    release: () => {},
  };
  try {
    await client.exec(`CREATE OR REPLACE FUNCTION public.entity_feature_gate_finish()
      RETURNS void LANGUAGE sql AS 'SELECT';`);
    expect(await ENTITY_FEATURE_GATE_REPAIR.readCompletion(connection)).toEqual(
      { type: "complete" },
    );
    const feature =
      "(SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists')";
    const listItem = "list_item_type IS NULL OR list_item_type = 'task'";
    for (const expression of [
      "true",
      listItem,
      feature,
      `list_item_type IS NULL OR ${feature}`,
    ]) {
      await client.exec(`DROP POLICY workspace_entity_feature ON public.entities;
        CREATE POLICY workspace_entity_feature ON public.entities AS RESTRICTIVE
          FOR ALL TO stella USING (${expression}) WITH CHECK (${expression});`);
      expect(
        (await ENTITY_FEATURE_GATE_REPAIR.readCompletion(connection)).type,
      ).toBe("incomplete");
    }
    const complete = `(${listItem}) OR ${feature}`;
    await client.exec(`DROP POLICY workspace_entity_feature ON public.entities;
      CREATE POLICY workspace_entity_feature ON public.entities AS RESTRICTIVE
        FOR ALL TO stella USING (${complete}) WITH CHECK (${complete});`);
    expect(await ENTITY_FEATURE_GATE_REPAIR.readCompletion(connection)).toEqual(
      { type: "complete" },
    );

    // A relation the registry adds later carries its row-local policy from
    // its migration, with its gate checks still NOT VALID.
    await client.exec(`ALTER TABLE public.sharepoint_file_links
        DROP CONSTRAINT entity_feature_gate_ready_check;
      ALTER TABLE public.sharepoint_file_links
        ADD CONSTRAINT entity_feature_gate_ready_check
        CHECK (entity_feature_gate <> 'pending') NOT VALID;`);
    expect(
      (await ENTITY_FEATURE_GATE_REPAIR.readCompletion(connection)).type,
    ).toBe("incomplete");
    await client.exec(`ALTER TABLE public.sharepoint_file_links
      VALIDATE CONSTRAINT entity_feature_gate_ready_check;`);
    expect(await ENTITY_FEATURE_GATE_REPAIR.readCompletion(connection)).toEqual(
      { type: "complete" },
    );
  } finally {
    await client.close();
  }
}, 120_000);
