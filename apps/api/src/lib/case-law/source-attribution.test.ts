import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { publisherCredit } from "@stll/case-law-adapters/publisher-credits";
import {
  ADAPTER_MANIFESTS,
  APP_READER_TEXT,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { appReaderTextForSource } from "@/api/lib/case-law/app-reader-text";
import {
  decisionIdentityPage,
  decisionSourceAttribution,
  decisionSourceAttributionUrl,
} from "@/api/lib/case-law/source-attribution";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";

const isHttpsUrl = (value: string): boolean =>
  URL.canParse(value) && new URL(value).protocol === "https:";

let analytics: RecordingAnalytics;

beforeEach(() => {
  analytics = installRecordingAnalytics();
});

afterEach(() => {
  analytics.restore();
});

describe("decision reader source policy", () => {
  test("registered sources use their reader policy without reporting a defect", () => {
    expect(appReaderTextForSource(ADAPTER_KEYS.CZ_NS)).toBe(
      APP_READER_TEXT.FULL,
    );
    expect(analytics.exceptions()).toEqual([]);
  });

  test("unregistered sources report a defect and keep reader text withheld", () => {
    expect(appReaderTextForSource("cz-unregistered-reader")).toBe(
      APP_READER_TEXT.METADATA_ONLY,
    );
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.class": "DatabaseError",
        source: "case-law-app-reader-text",
        adapterKey: "cz-unregistered-reader",
      },
    ]);
  });
});

test.each([
  [ADAPTER_KEYS.SK_COURTS, "/download", false],
  [ADAPTER_KEYS.ES_TC_BOE, "/decision.pdf", false],
  [ADAPTER_KEYS.CZ_NS, "/detail", true],
  [ADAPTER_KEYS.CZ_US, "/Search/GetText.aspx?id=1", true],
  [ADAPTER_KEYS.CZ_US, "/Search/Results.aspx", false],
  [ADAPTER_KEYS.BR_TJDFT, "/acordaos/ruling", true],
  [ADAPTER_KEYS.BR_TJDFT, "/api/v1/pesquisa", false],
  ["unregistered", "/download", false],
] as const)("identity link for %s at %s", (adapterKey, path, keep) => {
  const sourceUrl = `https://example.test${path}`;
  expect(decisionIdentityPage({ adapterKey, sourceUrl })).toBe(
    keep ? sourceUrl : null,
  );
});

describe("decisionSourceAttributionUrl", () => {
  test("attributes a decision to its own source page", () => {
    expect(
      decisionSourceAttributionUrl({
        adapterKey: ADAPTER_KEYS.CZ_NS,
        sourceUrl: "https://rozhodnuti.nsoud.cz/detail/123",
      }),
    ).toBe("https://rozhodnuti.nsoud.cz/detail/123");
  });

  test("falls back to the publisher's landing page without one", () => {
    expect(
      decisionSourceAttributionUrl({
        adapterKey: ADAPTER_KEYS.CZ_NS,
        sourceUrl: null,
      }),
    ).toBe(ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_NS].publicHomeUrl);
  });

  test.each([
    ["empty", ""],
    ["blank", "   "],
    ["not a URL", "detail/123"],
    ["not browsable", "ftp://example.test/decision.pdf"],
  ])("falls back when the stored source page is %s", (_label, sourceUrl) => {
    expect(
      decisionSourceAttributionUrl({
        adapterKey: ADAPTER_KEYS.SK_US,
        sourceUrl,
      }),
    ).toBe(ADAPTER_MANIFESTS[ADAPTER_KEYS.SK_US].publicHomeUrl);
  });

  test("every registered source resolves to an https landing page", () => {
    const unattributed = Object.values(ADAPTER_KEYS).filter((adapterKey) => {
      const url = decisionSourceAttributionUrl({ adapterKey, sourceUrl: null });
      return url === null || !isHttpsUrl(url);
    });

    expect(unattributed).toEqual([]);
  });

  // A key the manifest map does not hold costs the decision its attribution
  // line, so the miss is reported rather than rendered around: the row and the
  // registry have drifted, and nothing downstream can tell from a null.
  test("reports a source that names an unregistered adapter key", () => {
    expect(
      decisionSourceAttributionUrl({
        adapterKey: "cz-unregistered",
        sourceUrl: null,
      }),
    ).toBeNull();

    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.class": "DatabaseError",
        source: "case-law-source-attribution",
        adapterKey: "cz-unregistered",
      },
    ]);
  });

  test("reports nothing when the manifest answers", () => {
    decisionSourceAttributionUrl({
      adapterKey: ADAPTER_KEYS.CZ_NS,
      sourceUrl: null,
    });

    expect(analytics.exceptions()).toEqual([]);
  });
});

describe("decision source credits", () => {
  test("Italian archive credits retain the publisher, share-alike licence and adaptation status", () => {
    const adapterKey = ADAPTER_KEYS.IT_CONSTITUTIONAL;
    const stored = publisherCredit(adapterKey, { type: "adapted" });
    const read = decisionSourceAttribution({
      adapterKey,
      stored,
      listingOnly: false,
    });
    expect(read).toEqual({
      type: "structured",
      credit: {
        publisher: "Corte costituzionale",
        licence: "CC-BY-SA-3.0",
        adaptation: { type: "adapted" },
      },
    });
    expect(analytics.exceptions()).toEqual([]);
  });

  test.each([true, false])(
    "reads only the historical shapes for listingOnly=%s",
    (listingOnly) => {
      const adaptation = listingOnly
        ? ({ type: "unmodified" } as const)
        : ({ type: "adapted" } as const);
      const publisher =
        "System Informacji Skarbowej EUREKA, Ministerstwo Finansów";
      expect(
        decisionSourceAttribution({
          adapterKey: ADAPTER_KEYS.AT_UVS,
          stored: "RIS, Austrian Federal Chancellery, CC BY 4.0",
          listingOnly,
        }),
      ).toEqual({
        type: "legacy",
        credit: {
          publisher: "RIS, Austrian Federal Chancellery",
          licence: "CC-BY-4.0",
          adaptation,
        },
      });
      expect(
        decisionSourceAttribution({
          adapterKey: ADAPTER_KEYS.PL_KIS,
          stored: publisher,
          listingOnly,
        }),
      ).toEqual({
        type: "legacy",
        credit: { publisher, licence: null, adaptation },
      });
    },
  );
  test.each([
    { stored: "Archived credit" },
    { stored: { publisher: "Archiv", licence: "invalid" } },
    { stored: 4 },
  ])(
    "invalid credit %# reports only the adapter and leaves the source link readable",
    ({ stored }) => {
      const adapterKey = ADAPTER_KEYS.AT_FINDOK;
      expect(
        decisionSourceAttribution({ adapterKey, stored, listingOnly: false }),
      ).toEqual({ type: "invalid" });
      const sourceUrl = "https://findok.bmf.gv.at/";
      expect(decisionSourceAttributionUrl({ adapterKey, sourceUrl })).toBe(
        sourceUrl,
      );
      expect(analytics.exceptions()).toHaveLength(1);
      expect(JSON.stringify(analytics.exceptions())).not.toContain(
        "Archived credit",
      );
    },
  );
  test("retains a stated exception without assigning a default licence", () => {
    const stored = {
      publisher: "Archiv",
      licence: null,
      adaptation: { type: "unmodified" },
      exceptionNote: "Keine Freigabe",
    } as const;
    expect(
      decisionSourceAttribution({
        adapterKey: ADAPTER_KEYS.AT_FINDOK,
        stored,
        listingOnly: true,
      }),
    ).toEqual({ type: "structured", credit: stored });
  });
});
