import { expect, test } from "bun:test";

import {
  citationRow,
  clusterRow,
  courtListenerRecord,
  courtRow,
  docketRow,
  opinionRow,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import { toSafeId } from "@/api/lib/branded-types";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0190c6a4-0000-7000-8000-000000000001",
);

test("a refusal names the court its docket states, or what kept it from naming one", async () => {
  const whole = { ...courtListenerRecord(), version: 0 };
  const courts = new Map<unknown, unknown>([
    [whole, { type: "known", id: "scotus" }],
    [
      { ...whole, court: undefined },
      { type: "known", id: "scotus" },
    ],
    [
      { ...whole, docket: null, court: null },
      { type: "unknown", cause: "missing-docket" },
    ],
    [
      { ...whole, court: null },
      { type: "unknown", cause: "malformed-join" },
    ],
    [
      { ...whole, court: { id: 7 } },
      { type: "unknown", cause: "malformed-join" },
    ],
    [
      { ...whole, court: courtRow({ id: "ca9" }) },
      { type: "unknown", cause: "conflicting-join" },
    ],
  ]);
  for (const [record, court] of courts) {
    expect(
      await planCourtListenerBulkDecision({ sourceId: SOURCE_ID, record }),
    ).toMatchObject({
      type: "quarantined",
      record: { court },
    });
  }
});

test("a decision whose docket is printed as markup alone is planned under its reporter citation", async () => {
  for (const docketNumber of ["<br>", "<br/>", "<p></p>"]) {
    const planned = await planCourtListenerBulkDecision({
      sourceId: SOURCE_ID,
      record: courtListenerRecord({
        cluster: clusterRow({ id: "9000000001", docket_id: "9000000002" }),
        docket: docketRow({
          id: "9000000002",
          docket_number: docketNumber,
          docket_number_raw: docketNumber,
        }),
        opinions: [opinionRow({ cluster_id: "9000000001" })],
        citations: [
          citationRow({
            volume: "2025",
            reporter: "NY Slip Op",
            page: "51750(U)",
            type: "2",
            cluster_id: "9000000001",
          }),
        ],
      }),
    });
    if (planned.type !== "admitted") {
      throw new Error(
        `expected a planned decision, got ${planned.record.reason}`,
      );
    }
    expect(
      planned.record.identifierRows.map(({ type, value }) => ({ type, value })),
    ).toEqual([
      { type: "reporter-citation", value: "2025 NY Slip Op 51750(U)" },
    ]);
  }
});
