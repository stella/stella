import { expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  courtNameWeightSql,
  courtWeightSql,
} from "@/api/handlers/case-law/citation-score";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  courtNameTierSql,
  courtTierSqlFromMap,
  decisionInstanceSql,
  flattenCourtWeightEntries,
  NO_DECISION_INSTANCE_SQL,
} from "@/api/lib/case-law/court-weights";

// Snapshots pin the name renderers' SQL for the current seed. The full
// renderers must hand every non-directory row to that same text unchanged.
test("the name rank SQL renders byte for byte as before", () => {
  const map = courtWeightMapFromSeed();
  const nameTier = courtNameTierSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    instanceColumn: NO_DECISION_INSTANCE_SQL,
    map,
  });
  const citingInstance = decisionInstanceSql("citing_d");
  const nameWeight = courtNameWeightSql(
    { courtColumn: "citing_d.court", instanceColumn: citingInstance },
    flattenCourtWeightEntries(map),
  );
  // A tier reads no instance, so no instance-scoped branch is rendered; the
  // weight reads the citing decision's.
  expect(nameTier).not.toContain(" AND NULL = ");
  expect(nameWeight).toContain(`AND ${citingInstance} = 'second' THEN 3`);
  expect(nameTier).toMatchSnapshot("tier");
  expect(nameWeight).toMatchSnapshot("weight");

  const text = (fragment: SQL): string =>
    new PgDialect().sqlToQuery(fragment).sql;
  expect(
    text(
      courtTierSqlFromMap({
        countryColumn: "d.country",
        courtColumn: "d.court",
        courtIdColumn: "d.court_id",
        map,
      }),
    ),
  ).toEndWith(`ELSE ${nameTier} END`);
  expect(
    text(
      courtWeightSql({
        countryColumn: "citing_d.country",
        courtColumn: "citing_d.court",
        courtIdColumn: "citing_d.court_id",
        instanceColumn: citingInstance,
        entries: flattenCourtWeightEntries(map),
      }),
    ),
  ).toEndWith(`ELSE ${nameWeight} END`);
});
