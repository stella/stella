import type {
  RecordCellState,
  RecordProvenance,
  RecordResult,
} from "@stll/api-contract/record-cell";
import type { RecordScalar } from "@stll/api-contract/record-schema";

import type { FieldContent } from "@/api/db/schema-validators";
import { type Filled, filledRecord } from "@/api/tests/helpers/filled";

/**
 * One cell of every column type, record state and record result, with all it
 * can hold; a new one, or a new part of one at any depth, does not compile
 * without a value here.
 */
export const cellsOfEveryType = (seed: () => string): FieldContent[] => {
  const provenance = () =>
    ({
      url: `https://example.com/${seed()}`,
      retrievedAt: "2026-01-01T00:00:00.000Z",
      sha256: "1".repeat(64),
      sourceDataAsOf: seed(),
    }) satisfies Filled<RecordProvenance>;
  const records = () =>
    [
      filledRecord<RecordScalar>(seed, seed(), 2),
      filledRecord<RecordScalar>(seed, seed()),
    ] satisfies Filled<Extract<RecordResult, { kind: "many" }>["records"]>;
  const results = {
    one: { kind: "one", record: filledRecord(seed, seed()) },
    many: { kind: "many", records: records(), selected: 0 },
    candidates: { kind: "candidates", records: records(), selected: 1 },
  } satisfies {
    [TKind in RecordResult["kind"]]: Filled<
      Extract<RecordResult, { kind: TKind }>
    >;
  };
  const states = {
    "input-needs-review": {
      status: "input-needs-review",
      input: filledRecord(seed, seed()),
      issues: [{ key: seed(), code: "invalid", message: seed() }],
    },
    "not-found": {
      status: "not-found",
      input: filledRecord(seed, seed()),
      provenance: provenance(),
    },
    resolved: {
      status: "resolved",
      input: filledRecord(seed, seed()),
      provenance: provenance(),
      result: results.one,
    },
  } satisfies {
    [TStatus in RecordCellState["status"]]: Filled<
      Extract<RecordCellState, { status: TStatus }>
    >;
  };
  const recordCell = (state: RecordCellState): FieldContent => ({
    version: 1,
    type: "record",
    schemaVersion: 1,
    state,
  });
  const byType = {
    text: { version: 1, type: "text", value: seed() },
    "single-select": { version: 1, type: "single-select", value: seed() },
    "multi-select": {
      version: 1,
      type: "multi-select",
      value: [seed(), seed()],
    },
    clip: {
      version: 1,
      type: "clip",
      url: `https://example.com/${seed()}`,
      snippet: seed(),
      citation: seed(),
      jurisdiction: seed(),
      sourceType: seed(),
    },
    file: {
      version: 1,
      type: "file",
      id: "00000000-0000-4000-8000-0000000f0001",
      fileName: seed(),
      uploadedFileName: seed(),
      mimeType: "application/pdf",
      sizeBytes: 1,
      encrypted: false,
      sha256Hex: "0".repeat(64),
      pdfFileId: "00000000-0000-4000-8000-0000000f0002",
      pdfDerivative: {
        status: "failed",
        reason: "processing",
        conversionRefusal: { kind: "unsupported_field", fieldType: seed() },
      },
      thumbnailFileId: "00000000-0000-4000-8000-0000000f0003",
      placeholder: seed(),
      thumbnailDerivative: { status: "not-required" },
      scanWarnings: [seed()],
    },
    person: {
      version: 1,
      type: "person",
      userId: "user_2",
      name: seed(),
      image: `https://example.com/${seed()}.png`,
    },
    record: {
      version: 1,
      type: "record",
      schemaVersion: 1,
      state: states.resolved,
    },
    date: { version: 1, type: "date", value: seed() },
    int: { version: 1, type: "int", value: 1, currency: "EUR" },
    money: { version: 1, type: "money", amountCents: 1, currency: "EUR" },
    error: { version: 1, type: "error" },
    pending: { version: 1, type: "pending" },
    unsupported: { version: 1, type: "unsupported" },
  } satisfies {
    [TType in FieldContent["type"]]: Filled<
      Extract<FieldContent, { type: TType }>
    >;
  };
  return [
    ...Object.values(byType),
    recordCell(states["input-needs-review"]),
    recordCell(states["not-found"]),
    recordCell({ status: "resolved", result: results.many }),
    recordCell({ status: "resolved", result: results.candidates }),
  ];
};
