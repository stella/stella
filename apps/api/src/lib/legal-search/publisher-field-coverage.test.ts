import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { SourceFieldInventory } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  inspectPublisherFieldCoverage,
  PUBLISHER_FIELD_COVERAGE_EVENT,
  recordPublisherFieldCoverage,
  retainedPublisherParts,
} from "@stll/case-law-ingestion-core/publisher-field-coverage";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { assertProperty } from "@stll/property-testing";

import type { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";

const knownField = {
  disposition: "stored",
  target: {
    type: "raw",
    part: "record",
    path: ["known"],
    reason: "Source value",
  },
} as const;

const inventory = {
  status: "declared",
  fields: { known: knownField },
  listSourceFields: (parts) => {
    const value: unknown = JSON.parse(parts["record"] ?? "null");
    return isRecord(value) ? Object.keys(value) : [];
  },
} satisfies SourceFieldInventory;

const captureReports = () => {
  const reports: Parameters<typeof logger.error>[] = [];
  const report: typeof logger.error = (...args) => {
    reports.push(args);
  };
  return { reports, report };
};

describe("publisher field retention", () => {
  test("publisher-field-retention: every unmapped field is archived unchanged and counted once", async () => {
    await assertProperty(
      "publisher-field-retention: every unmapped field is archived unchanged and counted once",
      fc.asyncProperty(
        fc.dictionary(fc.string(), fc.jsonValue()),
        async (extra) => {
          const payload = { ...extra, known: "stored" };
          const record = JSON.stringify(payload);
          const sourceRaw = encodeSourceRawEnvelope({ record });
          const result = Object.freeze({
            sourceRaw,
            sourceDocumentId: "12345",
          });
          const { reports, report } = captureReports();
          await inspectPublisherFieldCoverage({
            adapterKey: ADAPTER_KEYS.CZ_NSS,
            inventory,
            result,
            report,
          });
          expect(result.sourceRaw).toBe(sourceRaw);
          expect(decodeSourceRawEnvelope(result.sourceRaw)?.["record"]).toBe(
            record,
          );
          const count = Object.keys(payload).filter(
            (field) => field !== "known",
          ).length;
          expect(reports).toEqual(
            count === 0
              ? []
              : [
                  [
                    PUBLISHER_FIELD_COVERAGE_EVENT.UNMAPPED,
                    {
                      adapterKey: ADAPTER_KEYS.CZ_NSS,
                      sourceDocumentId: "12345",
                      recordCount: 1,
                      unmappedFieldCount: count,
                      unmappedFields: Object.keys(extra)
                        .filter((key) => key !== "known")
                        .map((key) =>
                          /\s/u.test(key)
                            ? `<label:${key.length}>`
                            : key.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ""),
                        )
                        .toSorted(),
                      retainedRaw: true,
                    },
                  ],
                ],
          );
        },
      ),
    );
  });

  test("publisher-field-retention: empty observations alert and preserve every raw payload", async () => {
    await assertProperty(
      "publisher-field-retention: empty observations alert and preserve every raw payload",
      fc.asyncProperty(fc.jsonValue(), async (value) => {
        const record = JSON.stringify(value);
        const sourceRaw = encodeSourceRawEnvelope({ record });
        const result = Object.freeze({ sourceRaw, sourceDocumentId: "12345" });
        const { reports, report } = captureReports();
        await inspectPublisherFieldCoverage({
          adapterKey: ADAPTER_KEYS.CZ_NSS,
          inventory: { ...inventory, listSourceFields: () => [] },
          result,
          report,
        });
        expect(result.sourceRaw).toBe(sourceRaw);
        expect(decodeSourceRawEnvelope(result.sourceRaw)?.["record"]).toBe(
          record,
        );
        expect(reports).toEqual([
          [
            PUBLISHER_FIELD_COVERAGE_EVENT.READER_FAILED,
            {
              adapterKey: ADAPTER_KEYS.CZ_NSS,
              sourceDocumentId: "12345",
              recordCount: 1,
              retainedRaw: true,
              readerFailure: "no-observed-fields",
            },
          ],
        ]);
      }),
    );
  });

  test("deleting a mapping and adding a publisher field both produce drift", () => {
    const { reports, report } = captureReports();
    expect(
      recordPublisherFieldCoverage({
        adapterKey: ADAPTER_KEYS.CZ_NSS,
        inventory,
        observedFields: ["known"],
        report,
      }),
    ).toMatchObject({ status: "audited", unmappedFields: [] });
    expect(
      recordPublisherFieldCoverage({
        adapterKey: ADAPTER_KEYS.CZ_NSS,
        inventory: { fields: {} },
        observedFields: ["known"],
        report,
      }),
    ).toMatchObject({ status: "audited", unmappedFields: ["known"] });
    expect(
      recordPublisherFieldCoverage({
        adapterKey: ADAPTER_KEYS.CZ_NSS,
        inventory,
        observedFields: ["known", "new", "new"],
        report,
      }),
    ).toMatchObject({ status: "audited", unmappedFields: ["new"] });
    expect(
      reports.map(([, attributes]) => attributes?.["unmappedFieldCount"]),
    ).toEqual([1, 1]);
  });

  test("a reader failure alerts without discarding its retained response", async () => {
    const sourceRaw = encodeSourceRawEnvelope({
      record: "publisher changed format",
    });
    const result = Object.freeze({ sourceRaw, sourceDocumentId: "12345" });
    const { reports, report } = captureReports();
    await inspectPublisherFieldCoverage({
      adapterKey: ADAPTER_KEYS.CZ_NSS,
      inventory,
      result,
      report,
    });
    expect(result.sourceRaw).toBe(sourceRaw);
    expect(reports).toEqual([
      [
        PUBLISHER_FIELD_COVERAGE_EVENT.READER_FAILED,
        {
          adapterKey: ADAPTER_KEYS.CZ_NSS,
          sourceDocumentId: "12345",
          recordCount: 1,
          retainedRaw: true,
          readerFailure: "SyntaxError",
        },
      ],
    ]);
  });

  test("reader errors with publisher text in their name report only the record and failure category", async () => {
    const { reports, report } = captureReports();
    const sourceRaw = encodeSourceRawEnvelope({ record: "private" });
    await inspectPublisherFieldCoverage({
      adapterKey: ADAPTER_KEYS.CZ_NSS,
      inventory: {
        ...inventory,
        listSourceFields: async ({ record }) =>
          await Promise.reject(
            Object.assign(new TypeError(record), { name: record }),
          ),
      },
      result: { sourceRaw, sourceDocumentId: "12345" },
      report,
    });
    expect(reports.at(0)?.[1]).toMatchObject({
      readerFailure: "UnknownError",
      sourceDocumentId: "12345",
    });
    expect(JSON.stringify(reports)).not.toContain("private");
  });

  test("limits sorted identifiers without splitting Unicode or counting duplicates", () => {
    const { reports, report } = captureReports();
    const names = Array.from({ length: 21 }, (_, index) =>
      String(index).padStart(2, "0"),
    );
    recordPublisherFieldCoverage({
      adapterKey: ADAPTER_KEYS.CZ_NSS,
      inventory,
      observedFields: [
        ...names.toReversed(),
        "00",
        `!\u0007\u0085\u202e${"𐐀".repeat(80)}`,
      ],
      report,
    });
    expect(reports.at(0)?.[1]).toMatchObject({
      unmappedFieldCount: 22,
      unmappedFields: [`!${"𐐀".repeat(79)}`, ...names.slice(0, 19)],
    });
  });

  test("registry and detail labels keep their scope without page text", () => {
    for (const [adapterKey, field, shape] of [
      [ADAPTER_KEYS.CZ_NSS, "registry:private", "registry:<label:7>"],
      [ADAPTER_KEYS.PL_UOKIK, "detail.private", "detail.<label:7>"],
    ] as const) {
      const { reports, report } = captureReports();
      recordPublisherFieldCoverage({
        adapterKey,
        inventory,
        observedFields: [field],
        report,
      });
      expect(reports.at(0)?.[1]?.["unmappedFields"]).toEqual([shape]);
      expect(JSON.stringify(reports)).not.toContain("private");
    }
  });

  test("an absent envelope or a main binary that would overwrite it cannot pass live capture", () => {
    for (const result of [{}, { sourceRaw: "publisher text" }]) {
      expect(() =>
        retainedPublisherParts({ adapterKey: "fixture", result }),
      ).toThrow("fixture: publisher record has no retained raw envelope");
    }
    expect(() =>
      retainedPublisherParts({
        adapterKey: "fixture",
        result: {
          sourceRaw: encodeSourceRawEnvelope({ record: "metadata" }),
          sourceRawBytes: new Uint8Array([1]),
        },
      }),
    ).toThrow(
      "publisher responses must use an envelope with named binary objects",
    );
  });
});
