import { describe, expect, test } from "bun:test";

import {
  assertRetiredGateRelations,
  gateReplayStatementApplies,
  RETIRED_GATE_RELATIONS,
} from "@/api/tests/pglite-schema";

const RELATIONS: ReadonlySet<string> = new Set([
  "entity_links",
  "stella_authorized_workspaces",
]);
const RETIRED: ReadonlyMap<string, string> = new Map([
  ["retired_summaries", "20990101000000_drop_retired_summaries"],
]);

describe("gate migration replay", () => {
  test("a statement on a relation the schema holds runs", () => {
    expect(
      gateReplayStatementApplies(
        `CREATE POLICY "p" ON "public"."entity_links" USING (workspace_id IN (SELECT id FROM public.stella_authorized_workspaces))`,
        RELATIONS,
        RETIRED,
      ),
    ).toBe(true);
  });

  test("a statement on a retired relation the schema no longer holds is skipped", () => {
    expect(
      gateReplayStatementApplies(
        `ALTER TABLE public."retired_summaries" ADD COLUMN IF NOT EXISTS entity_feature_gate text`,
        RELATIONS,
        RETIRED,
      ),
    ).toBe(false);
    expect(
      gateReplayStatementApplies(
        `DO $check$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.retired_summaries'::regclass) THEN NULL; END IF; END $check$`,
        RELATIONS,
        RETIRED,
      ),
    ).toBe(false);
  });

  test("a statement on a missing relation no migration retired fails the build", () => {
    expect(() =>
      gateReplayStatementApplies(
        `ALTER TABLE public."entity_linkz" ADD COLUMN IF NOT EXISTS entity_feature_gate text`,
        RELATIONS,
        RETIRED,
      ),
    ).toThrow("entity_linkz");
  });

  test("a routine runs whole, whatever its body reads", () => {
    expect(
      gateReplayStatementApplies(
        `CREATE OR REPLACE FUNCTION public.gate_write() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN UPDATE public."entity_linkz" SET x = 1; RETURN NEW; END $f$`,
        RELATIONS,
        RETIRED,
      ),
    ).toBe(true);
  });

  test("a routine call is not read as a relation", () => {
    expect(
      gateReplayStatementApplies(
        `GRANT EXECUTE ON FUNCTION public.entity_feature_gate_write(), "public"."entity_feature_gate_repair"() TO stella`,
        RELATIONS,
        RETIRED,
      ),
    ).toBe(true);
  });

  test("every retired relation names a committed migration that drops it", () => {
    expect(() => {
      assertRetiredGateRelations(RETIRED_GATE_RELATIONS);
    }).not.toThrow();
    expect(() => {
      assertRetiredGateRelations(RETIRED);
    }).toThrow("is not committed");
    expect(() => {
      assertRetiredGateRelations(
        new Map([
          [
            "entity_links",
            [...RETIRED_GATE_RELATIONS.values()][0] ?? "missing",
          ],
        ]),
      );
    }).toThrow("does not drop the retired entity_links");
  });
});
