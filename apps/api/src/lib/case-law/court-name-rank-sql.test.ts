import { expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  courtNameWeightSql,
  courtWeightSql,
} from "@/api/lib/case-law/citation-score";
import {
  decisionCourtNameWeightSql,
  decisionCourtWeightSql,
  decisionInstanceSql,
  flattenCourtWeightEntries,
} from "@/api/lib/case-law/court-weights";

// Snapshots pin the name renderers' SQL for the current seed. The full
// renderers must hand every non-directory row to that same text unchanged.
test("the name weight SQL reads the stated instance in its court's branch and closes the full renderers", () => {
  const map = courtWeightMapFromSeed();
  const ownInstance = decisionInstanceSql("d");
  const ownWeight = decisionCourtNameWeightSql({
    countryColumn: "d.country",
    courtColumn: "d.court",
    instanceColumn: ownInstance,
    map,
  });
  const citingInstance = decisionInstanceSql("citing_d");
  const nameWeight = courtNameWeightSql(
    { courtColumn: "citing_d.court", instanceColumn: citingInstance },
    flattenCourtWeightEntries(map),
  );
  // Both read the instance the decision states, inside its court's branch.
  expect(ownWeight).toContain(`AND ${ownInstance} = 'second' THEN 3`);
  expect(nameWeight).toContain(`AND ${citingInstance} = 'second' THEN 3`);
  expect(ownWeight).toMatchSnapshot("own weight");
  expect(nameWeight).toMatchSnapshot("weight");

  const text = (fragment: SQL): string =>
    new PgDialect().sqlToQuery(fragment).sql;
  expect(
    text(
      decisionCourtWeightSql({
        countryColumn: "d.country",
        courtColumn: "d.court",
        courtIdColumn: "d.court_id",
        instanceColumn: ownInstance,
        map,
      }),
    ),
  ).toEndWith(`ELSE ${ownWeight} END`);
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
