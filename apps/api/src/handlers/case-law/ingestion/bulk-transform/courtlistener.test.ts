import { panic } from "better-result";
import { expect, test } from "bun:test";

import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import { rejectionOf } from "@stll/property-testing/rejection";

import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  citationRow,
  clusterRow,
  courtListenerRecord,
  courtRow,
  docketRow,
  opinionRow,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { BULK_LOAD_ADAPTERS } from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import { planBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { toSafeId } from "@/api/lib/branded-types";
import { PACKED_WITHOUT_FILES_ADAPTER_KEYS } from "@/api/lib/legal-search/case-law-raw-key-columns";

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

test("a source whose packs the raw sweep does not open names no files in them", async () => {
  // The sweep trusts exactly the sources a bulk load admits, and the load's
  // planner takes no files beside an envelope that names none.
  expect([...PACKED_WITHOUT_FILES_ADAPTER_KEYS].map(String)).toEqual([
    ...BULK_LOAD_ADAPTERS,
  ]);
  const mapped = courtListenerImport.mapRecord(courtListenerRecord()).unwrap();
  const envelope = mapped.sourceRaw ?? panic("The record has no envelope");
  expect(decodeSourceRawEnvelope(envelope)).not.toBeNull();
  expect(JSON.parse(envelope)).not.toHaveProperty("objects");
  for (const adapterKey of PACKED_WITHOUT_FILES_ADAPTER_KEYS) {
    const planned = planBulkDecision({
      adapterKey,
      sourceId: SOURCE_ID,
      court: { type: "known", id: "scotus" },
      result: {
        ...mapped,
        sourceRawObjects: {
          file: { bytes: new Uint8Array([1]), contentType: "application/pdf" },
        },
      },
      refusalRaw: () => panic("The record is not refused"),
    });
    expect(String(await rejectionOf(planned))).toContain("no publisher files");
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
