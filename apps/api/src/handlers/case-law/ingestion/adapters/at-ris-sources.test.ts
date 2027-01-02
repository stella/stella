import { panic } from "better-result";
import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

import { AT_ASYLGH_SOURCE } from "@stll/case-law-adapters/at-asylgh";
import { AT_BKS_SOURCE } from "@stll/case-law-adapters/at-bks";
import { AT_BVWG_SOURCE } from "@stll/case-law-adapters/at-bvwg";
import {
  AT_COURTS_SOURCE,
  createAtRisSourceAdapter,
} from "@stll/case-law-adapters/at-courts";
import { AT_LVWG_SOURCE } from "@stll/case-law-adapters/at-lvwg";
import { readAtRisText } from "@stll/case-law-adapters/at-ris-throttle";
import { AT_UBAS_SOURCE } from "@stll/case-law-adapters/at-ubas";
import { AT_UMSE_SOURCE } from "@stll/case-law-adapters/at-umse";
import { AT_UVS_SOURCE } from "@stll/case-law-adapters/at-uvs";
import { AT_VERG_SOURCE } from "@stll/case-law-adapters/at-verg";
import { AT_VFGH_SOURCE } from "@stll/case-law-adapters/at-vfgh";
import { AT_VWGH_SOURCE } from "@stll/case-law-adapters/at-vwgh";
import { readGatedResponseText } from "@stll/case-law-adapters/publisher-read";
import { ADAPTER_TIMEOUT } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import { rejectionOf } from "@stll/property-testing/rejection";

import { resetPublisherGateFixtures } from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { planUnreadItems } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import {
  READ_OUTCOME_METADATA_KEY,
  UNAVAILABLE_CYCLES_BEFORE_MARKING,
} from "@/api/lib/errors/read-outcome";
import { requireReconciliation } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const SOURCES = [
  {
    source: AT_VFGH_SOURCE,
    id: "JFT_20260115_G00042_00",
    caseNumber: "G 42/2026",
    court: "Verfassungsgerichtshof (VfGH)",
    courtField: "Gericht",
    decisionDate: "2026-01-15",
  },
  {
    source: AT_VWGH_SOURCE,
    id: "JWT_2026010012_20260115X00",
    caseNumber: "Ra 2026/01/0012",
    court: "Verwaltungsgerichtshof (VwGH)",
    courtField: "Gericht",
    decisionDate: "2026-01-15",
  },
  {
    source: AT_BVWG_SOURCE,
    id: "BVWGT_20260115_W221_2345678_1_00",
    caseNumber: "W221 2345678-1",
    court: "Bundesverwaltungsgericht",
    courtField: "Gericht",
    decisionDate: "2026-01-15",
  },
  {
    source: AT_LVWG_SOURCE,
    id: "LVWGT_WI_20260115_VGW_001_001_2026_00",
    caseNumber: "VGW-001/001/2026",
    court: "Verwaltungsgericht Wien",
    courtField: "Gericht",
    decisionDate: "2026-01-15",
  },
  {
    source: AT_ASYLGH_SOURCE,
    id: "ASYLGHT_20131211_E1_436234_1_2013_00",
    caseNumber: "E1 436234-1/2013",
    court: "Asylgerichtshof",
    courtField: "Gericht",
    decisionDate: "2013-12-11",
  },
  {
    source: AT_UBAS_SOURCE,
    id: "UBAST_20080627_319_718_1_III_12_08_00",
    caseNumber: "319.718-1/III/12/08",
    court: "Unabhängiger Bundesasylsenat",
    courtField: "EntscheidendeBehoerde",
    decisionDate: "2008-06-27",
  },
  {
    source: AT_UVS_SOURCE,
    id: "JUT_WI_20140801_06FM463_2013_00",
    caseNumber: "06/FM/46/3/2013",
    court: "Unabhängiger Verwaltungssenat Wien",
    courtField: "EntscheidendeBehoerde",
    decisionDate: "2014-08-01",
  },
  {
    source: AT_VERG_SOURCE,
    id: "VERGT_20131219_N_0117_BVA_11_2013_00",
    caseNumber: "N/0117-BVA/11/2013",
    court: "Bundesvergabeamt",
    courtField: "EntscheidendeBehoerde",
    decisionDate: "2013-12-19",
  },
  {
    source: AT_UMSE_SOURCE,
    id: "UMSET_20131202_US_4B_2013_8_00",
    caseNumber: "US 4B/2013/8",
    court: "Umweltsenat",
    courtField: "EntscheidendeBehoerde",
    decisionDate: "2013-12-02",
  },
  {
    source: AT_BKS_SOURCE,
    id: "BKST_20131211_611_997_0001_BKS_2013_00",
    caseNumber: "611.997/0001-BKS/2013",
    court: "Bundeskommunikationssenat",
    courtField: "EntscheidendeBehoerde",
    decisionDate: "2013-12-11",
  },
] as const;

const xmlFixture = async ({
  caseNumber,
  court,
  courtField,
  decisionDate,
}: {
  caseNumber: string;
  court: string;
  courtField: string;
  decisionDate: string;
}): Promise<string> => {
  const raw = await Bun.file(
    new URL("../parsers/__fixtures__/at-ris-jjt-1925.xml", import.meta.url),
  ).text();
  const [year, month, day] = decisionDate.split("-");
  const ct = courtField === "EntscheidendeBehoerde" ? "organ" : "gericht";
  return raw
    .replace(
      /<absatz\b[^>]*\bct="gericht"[^>]*>[^<]*<\/absatz>/u,
      () => `<absatz typ="erltext" ct="${ct}" halign="j">${court}</absatz>`,
    )
    .replace(
      /<absatz\b[^>]*\bct="entscheidungsdatum"[^>]*>[^<]*<\/absatz>/u,
      () =>
        `<absatz typ="erltext" ct="entscheidungsdatum" halign="j">${day ?? "01"}.${month ?? "01"}.${year ?? "2026"}</absatz>`,
    )
    .replace(
      /<absatz\b[^>]*\bct="gz"[^>]*>[^<]*<\/absatz>/u,
      () => `<absatz typ="erltext" ct="gz" halign="j">${caseNumber}</absatz>`,
    )
    .replace(/<absatz\b[^>]*\bct="ecli"[^>]*>[^<]*<\/absatz>/u, "");
};

const documentUrl = (application: string, id: string, extension: string) =>
  `https://ogd.ris.bka.gv.at/Dokumente/${application}/${id}/${id}.${extension}`;

const listingResponse = ({
  application,
  caseNumber,
  court,
  courtField,
  decisionDate,
  embedded = [],
  id,
}: {
  application: string;
  caseNumber: string;
  court: string;
  courtField: "EntscheidendeBehoerde" | "Gericht";
  decisionDate: string;
  embedded?: readonly string[];
  id: string;
}): Response =>
  Response.json({
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { "@pageNumber": "1", "@pageSize": "100", "#text": "1" },
        OgdDocumentReference: {
          Data: {
            Metadaten: {
              Technisch: { ID: id, Applikation: application, Organ: court },
              Allgemein: {
                DokumentUrl: `https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=${application}&Dokumentnummer=${id}`,
              },
              Judikatur: {
                Dokumenttyp: "Text",
                Geschaeftszahl: { item: caseNumber },
                Entscheidungsdatum: decisionDate,
                EuropeanCaseLawIdentifier: "ECLI:AT:TEST:2026:RIS.001",
                [application]: {
                  [courtField]: court,
                  Entscheidungsart: "Erkenntnis",
                },
              },
            },
            Dokumentliste: {
              ContentReference: [
                {
                  ContentType: "MainDocument",
                  Name: "Hauptdokument",
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: "Xml",
                        Url: documentUrl(application, id, "xml"),
                      },
                      {
                        DataType: "Html",
                        Url: documentUrl(application, id, "html"),
                      },
                    ],
                  },
                },
                ...embedded.map((url) => ({
                  ContentType: "EmbeddedAttachment",
                  Name: url.split("/").at(-1),
                  Urls: { ContentUrl: { DataType: "Png", Url: url } },
                })),
              ],
            },
          },
        },
      },
    },
  });

const emptyHeadnoteListing = (application: string): Response =>
  Response.json({
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { "@pageNumber": "1", "@pageSize": "100", "#text": "0" },
      },
    },
    Applikation: application,
  });

describe("Austrian official RIS court sources", () => {
  it("uses each publisher application, identity, metadata branch, and path", async () => {
    for (const {
      source,
      id,
      caseNumber,
      court,
      courtField,
      decisionDate,
    } of SOURCES) {
      const xml = await xmlFixture({
        caseNumber,
        court,
        courtField,
        decisionDate,
      });
      const urls: string[] = [];
      const responses = [
        listingResponse({
          application: source.application,
          caseNumber,
          court,
          courtField,
          decisionDate,
          id,
        }),
        new Response(xml),
      ];
      const adapter = createAtRisSourceAdapter(source, {
        now: () => new Date("2026-02-01T00:00:00Z"),
        readText: async (url, init) =>
          await readGatedResponseText({
            request: async () => {
              urls.push(url);
              // Every decision asks for the headnotes indexed under it; these
              // fixtures are about the application, identity and document path,
              // so the answer is the one a decision without headnotes gets.
              if (
                new URL(url).searchParams.get(
                  "Dokumenttyp.SucheInRechtssaetzen",
                ) === "true"
              ) {
                return emptyHeadnoteListing(source.application);
              }
              const response = responses.shift();
              if (response === undefined) {
                throw new Error(`Unexpected RIS request: ${url}`);
              }
              return response;
            },
            signal: init.signal ?? undefined,
            refusalScope: init.refusalScope ?? "document",
          }),
        sleep: async () => {},
      });

      const result = await adapter.fetchPage(null, {});
      expect(result.isOk()).toBe(true);
      const decision = result.unwrap().decisions.at(0);
      expect(decision?.sourceDocumentId).toBe(id);
      expect(decision?.caseNumber === caseNumber).toBe(true);
      expect(decision?.court === court).toBe(true);
      expect(decision?.decisionType === "erkenntnis").toBe(true);
      expect(new URL(urls.at(0) ?? "").searchParams.get("Applikation")).toBe(
        source.application,
      );
      expect(
        urls.filter((url) => new URL(url).pathname.startsWith("/Dokumente/")),
      ).toEqual([documentUrl(source.application, id, "xml")]);
    }
  });

  it.each(SOURCES)(
    "marks and names the pictures a decision of $source.application lacks",
    async ({ source, id, caseNumber, court, courtField, decisionDate }) => {
      const fileUrl = (name: string) =>
        `https://ogd.ris.bka.gv.at/Dokumente/${source.application}/${id}/${name}`;
      const printed = (name: string) =>
        `<absatz ct="text"><binary><src>${new URL(fileUrl(name)).pathname}</src></binary></absatz>`;
      const decisionWith = async (
        embedded: readonly string[],
        pictures: string,
      ) => {
        const adapter = createAtRisSourceAdapter(source, {
          now: () => new Date("2026-02-01T00:00:00Z"),
          readText: async (url, init) =>
            await readGatedResponseText({
              request: async () => {
                const { pathname, searchParams } = new URL(url);
                if (pathname.startsWith("/Dokumente/")) {
                  return new Response(
                    `<risdok><nutzdaten><abschnitt><absatz ct="gz">${caseNumber}</absatz><absatz ct="text">Die Karte zeigt den Stand:</absatz>${pictures}<absatz ct="text">Danach folgt der Text.</absatz></abschnitt></nutzdaten></risdok>`,
                  );
                }
                return searchParams.get("Dokumenttyp.SucheInRechtssaetzen") ===
                  "true"
                  ? emptyHeadnoteListing(source.application)
                  : listingResponse({
                      application: source.application,
                      caseNumber,
                      court,
                      courtField,
                      decisionDate,
                      embedded: embedded.map(fileUrl),
                      id,
                    });
              },
              signal: init.signal ?? undefined,
              refusalScope: init.refusalScope ?? "document",
            }),
          sleep: async () => {},
        });
        return (await adapter.fetchPage(null, {})).unwrap().decisions.at(0);
      };

      const both = await decisionWith(
        ["a.png", "only-listed.png"],
        `${printed("a.png")}${printed("only-printed.png")}`,
      );
      expect(both?.fulltext).toBe(
        [
          caseNumber,
          "Die Karte zeigt den Stand:",
          IMAGE_PLACEHOLDER.text,
          IMAGE_PLACEHOLDER.text,
          "Danach folgt der Text.",
        ].join("\n\n"),
      );
      const embeddedFiles: unknown = both?.metadata["embeddedFiles"];
      expect(embeddedFiles).toEqual({
        type: "absent",
        reason: "not_collected",
        markers: 2,
        files: [
          { url: fileUrl("a.png"), listed: true, placed: true },
          { url: fileUrl("only-printed.png"), listed: false, placed: true },
          { url: fileUrl("only-listed.png"), listed: true, placed: false },
        ],
      });

      const otherHost = `https://www.ris.bka.gv.at${new URL(fileUrl("a.png")).pathname}`;
      const spelledTwice = await decisionWith(
        ["a.png"],
        `<absatz ct="text"><binary><src>${otherHost}</src></binary></absatz>`,
      );
      const oneFile: unknown = spelledTwice?.metadata["embeddedFiles"];
      expect(oneFile).toMatchObject({
        markers: 1,
        files: [{ url: fileUrl("a.png"), listed: true, placed: true }],
      });

      const none = await decisionWith([], "");
      expect(none?.metadata).not.toHaveProperty("embeddedFiles");
      expect(none?.fulltext).not.toContain(IMAGE_PLACEHOLDER.text);
    },
  );

  it("reaches each stated decision month from the archive tip in both directions", () => {
    const now = new Date("2026-02-01T00:00:00Z");
    for (const { source, decisionDate } of SOURCES) {
      const adapter = createAtRisSourceAdapter(source, { now: () => now });
      const reconciliation = requireReconciliation(adapter);
      const month = decisionDate.slice(0, 7);
      let slice = reconciliation.sliceOf(now);
      expect(reconciliation.nextSlice(slice)).toBeNull();
      while (slice > month) {
        const previous = reconciliation.previousSlice(slice);
        if (previous === null || previous >= slice) {
          panic(`Unreachable decision month for ${source.key}`);
        }
        expect(reconciliation.nextSlice(previous)).toBe(slice);
        slice = previous;
      }
      expect(slice).toBe(month);
    }
  });

  it("traverses the complete UVS extension and stops at August", () => {
    const now = new Date("2026-02-01T00:00:00Z");
    const reconciliation = requireReconciliation(
      createAtRisSourceAdapter(AT_UVS_SOURCE, { now: () => now }),
    );
    let previous = "2013-12";
    for (const month of [
      "2014-01",
      "2014-02",
      "2014-03",
      "2014-04",
      "2014-05",
      "2014-06",
      "2014-07",
      "2014-08",
    ]) {
      expect(reconciliation.nextSlice(previous)).toBe(month);
      expect(reconciliation.previousSlice(month)).toBe(previous);
      previous = month;
    }
    expect(reconciliation.sliceOf(now)).toBe(previous);
    expect(reconciliation.nextSlice(previous)).toBeNull();
  });

  it("surfaces the exact UVS discrepancy in the terminal scan without changing its date", async () => {
    const id = "JUT_VO_20010425_03202_00_00";
    const decisionDate = "3001-04-25";
    expect(AT_UVS_SOURCE.archive?.census?.discrepancies).toEqual([
      {
        type: "publisher-date-after-closure",
        sourceDocumentId: id,
        publisherDate: decisionDate,
        reason: expect.stringMatching(/\S/u),
      },
    ]);
    const adapter = createAtRisSourceAdapter(AT_UVS_SOURCE, {
      now: () => new Date("2026-02-01T00:00:00Z"),
      readText: async (url, init) => {
        const { searchParams } = new URL(url);
        expect(searchParams.get("EntscheidungsdatumVon")).toBe("2014-08-01");
        expect(searchParams.has("EntscheidungsdatumBis")).toBe(false);
        return await readGatedResponseText({
          request: async () =>
            listingResponse({
              application: AT_UVS_SOURCE.application,
              id,
              decisionDate,
              caseNumber: "03/202",
              court: "UVS",
              courtField: "EntscheidendeBehoerde",
            }),
          signal: init.signal ?? undefined,
          refusalScope: init.refusalScope ?? "document",
        });
      },
      sleep: async () => {},
    });
    const page = await adapter.reconciliation.listSlicePage({
      slice: "2014-08",
      page: 0,
    });
    expect(page.items.at(0)).toMatchObject({
      identity: { type: "document", sourceDocumentId: id },
      payload: {
        Data: {
          Metadaten: { Judikatur: { Entscheidungsdatum: decisionDate } },
        },
      },
    });
  });

  it("keeps every terminal row when a date discrepancy fails the census", async () => {
    const row = ({
      id,
      decisionDate,
    }: {
      id: string;
      decisionDate: string | undefined;
    }) => ({
      Data: {
        Metadaten: {
          Technisch: { ID: id },
          Judikatur:
            decisionDate === undefined
              ? {}
              : { Entscheidungsdatum: decisionDate },
        },
      },
    });
    for (const { decisionDate, errorTag } of [
      {
        decisionDate: "2014-09-01",
        errorTag: "unexpected-publisher-date-after-closure",
      },
      {
        decisionDate: "3001-04-25",
        errorTag: "unexpected-publisher-date-after-closure",
      },
      { decisionDate: undefined, errorTag: "missing-publisher-date" },
    ]) {
      const rows = [
        row({ id: "JUT_VO_20010425_03202_00_00", decisionDate: "3001-04-25" }),
        row({ id: "JUT_VO_20140901_00001_00_00", decisionDate }),
        row({ id: "JUT_VO_20140801_00002_00_00", decisionDate: "2014-08-01" }),
      ];
      const adapter = createAtRisSourceAdapter(AT_UVS_SOURCE, {
        now: () => new Date("2026-02-01T00:00:00Z"),
        readText: async (url, init) => {
          const { searchParams } = new URL(url);
          expect(searchParams.has("EntscheidungsdatumBis")).toBe(false);
          const isTotal = !searchParams.has("EntscheidungsdatumVon");
          expect(searchParams.get("Sortierung.SortDirection")).toBe(
            isTotal ? "Descending" : "Ascending",
          );
          return await readGatedResponseText({
            request: async () =>
              Response.json({
                OgdSearchResult: {
                  OgdDocumentResults: {
                    Hits: {
                      "@pageNumber": "1",
                      "@pageSize": "100",
                      "#text": String(rows.length),
                    },
                    OgdDocumentReference: isTotal ? rows : rows.toReversed(),
                  },
                },
              }),
            signal: init.signal ?? undefined,
            refusalScope: init.refusalScope ?? "document",
          });
        },
        sleep: async () => {},
      });
      const page = await adapter.reconciliation.listSlicePage({
        slice: "2014-08",
        page: 0,
      });
      expect(page.items.map(({ payload }) => payload)).toEqual(
        rows.toReversed(),
      );
      expect(
        await adapter.getTotalCount(new AbortController().signal),
      ).toMatchObject({ type: "probe-failed", errorTag });
    }
  });

  it("only opens terminal month bounds for archives with dated tail evidence", async () => {
    for (const item of SOURCES) {
      const { source } = item;
      if (source.archive === undefined) {
        continue;
      }
      const urls: URL[] = [];
      const adapter = createAtRisSourceAdapter(source, {
        now: () => new Date("2026-02-01T00:00:00Z"),
        readText: async (url, init) => {
          urls.push(new URL(url));
          return await readGatedResponseText({
            request: async () =>
              listingResponse({ ...item, application: source.application }),
            signal: init.signal ?? undefined,
            refusalScope: init.refusalScope ?? "document",
          });
        },
        sleep: async () => {},
      });
      const slice = source.archive.lastSlice;
      await adapter.reconciliation.listSlicePage({ slice, page: 0 });
      expect(
        await adapter.getTotalCount(new AbortController().signal),
      ).toMatchObject({ type: "count", total: 1 });
      const end = urls.at(0)?.searchParams.get("EntscheidungsdatumBis");
      const direction = urls
        .at(1)
        ?.searchParams.get("Sortierung.SortDirection");
      if (source.archive.census === undefined) {
        expect(end).toStartWith(slice);
        expect(direction).toBe("Ascending");
      } else {
        expect(source.archive.census.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
        expect(end).toBeNull();
        expect(direction).toBe("Descending");
      }
    }
  });

  it("parks the closed AsylGH archive at its publisher terminal month", () => {
    const adapter = createAtRisSourceAdapter(AT_ASYLGH_SOURCE, {
      now: () => new Date("2026-08-12T00:00:00Z"),
    });
    const reconciliation = requireReconciliation(adapter);
    expect(reconciliation.sliceOf(new Date())).toBe("2013-12");
    expect(reconciliation.nextSlice("2013-12")).toBeNull();
  });

  it.each(SOURCES)(
    "replays $source.application stored envelopes through the shared RIS reader without fetching",
    async ({ source, id, caseNumber, court, courtField, decisionDate }) => {
      const xml = await xmlFixture({
        caseNumber,
        court,
        courtField,
        decisionDate,
      });
      const responses = [
        listingResponse({
          application: source.application,
          caseNumber,
          court,
          courtField,
          decisionDate,
          embedded: [
            `https://ogd.ris.bka.gv.at/Dokumente/${source.application}/${id}/fig.png`,
          ],
          id,
        }),
        new Response(xml),
      ];
      const adapter = createAtRisSourceAdapter(source, {
        now: () => new Date("2026-02-01T00:00:00Z"),
        readText: async (url, init) =>
          await readGatedResponseText({
            request: async () => {
              if (
                new URL(url).searchParams.get(
                  "Dokumenttyp.SucheInRechtssaetzen",
                ) === "true"
              ) {
                return emptyHeadnoteListing(source.application);
              }
              return responses.shift() ?? panic(`Unexpected request: ${url}`);
            },
            signal: init.signal ?? undefined,
            refusalScope: init.refusalScope ?? "document",
          }),
        sleep: async () => {},
      });
      const reparse =
        adapter.reparseStoredRaw ??
        panic(`Expected reparseStoredRaw on ${source.key}`);
      const fetched =
        (await adapter.fetchPage(null, {})).unwrap().decisions.at(0) ??
        panic(`Expected decision for ${source.key}`);

      let fetchCalls = 0;
      const blockedFetch: typeof fetch = Object.assign(
        async (): Promise<Response> => {
          fetchCalls += 1;
          return await Promise.reject(new Error("Replay must not call fetch"));
        },
        { preconnect: globalThis.fetch.preconnect },
      );
      await withTestFetch(blockedFetch, async () => {
        const replayed = await reparse({
          raw: new TextEncoder().encode(fetched.sourceRaw ?? ""),
          contentType: fetched.sourceRawContentType ?? null,
          caseNumber: fetched.caseNumber,
          sourceDocumentId: fetched.sourceDocumentId ?? null,
          language: fetched.language,
          court: fetched.court,
          ecli: fetched.ecli ?? null,
          decisionDate: fetched.decisionDate ?? null,
          decisionType: fetched.decisionType ?? null,
          sourceUrl: fetched.sourceUrl ?? null,
          documentUrl: fetched.documentUrl ?? null,
          metadata: fetched.metadata,
        });
        expect(replayed).toEqual({ type: "parsed", result: fetched });

        const foreign = await reparse({
          raw: new TextEncoder().encode(
            encodeSourceRawEnvelope({
              listing: JSON.stringify({
                Data: {
                  Metadaten: {
                    Technisch: { ID: id, Applikation: "Justiz" },
                  },
                },
              }),
            }),
          ),
          contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          caseNumber: fetched.caseNumber,
          sourceDocumentId: id,
          language: fetched.language,
          court: fetched.court,
          ecli: null,
          decisionDate: null,
          decisionType: null,
          sourceUrl: null,
          documentUrl: null,
          metadata: {},
        });
        expect(foreign).toMatchObject({
          type: "rejected",
          rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        });
      });
      expect(fetchCalls).toBe(0);
    },
  );
});

describe("a RIS document page served damaged", () => {
  const fixtures = new URL("../parsers/__fixtures__/", import.meta.url);
  const printedPages = [
    ...new Bun.Glob("at-ris-*.xml").scanSync(fileURLToPath(fixtures)),
  ].toSorted();

  const { id, caseNumber, court, courtField, decisionDate } = {
    id: "BVWGT_20260115_W221_2345678_1_00",
    caseNumber: "W221 2345678-1",
    court: "Bundesverwaltungsgericht",
    courtField: "Gericht",
    decisionDate: "2026-01-15",
  } as const;
  const listing = () =>
    listingResponse({
      application: AT_BVWG_SOURCE.application,
      caseNumber,
      court,
      courtField,
      decisionDate,
      id,
    });
  const serving = (
    page: string | Uint8Array<ArrayBuffer>,
    headnotes = emptyHeadnoteListing(AT_BVWG_SOURCE.application),
    listingPage: () => Response = listing,
  ): typeof fetch =>
    Object.assign(
      async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.startsWith("/Dokumente/")) {
          return await Promise.resolve(new Response(page));
        }
        return await Promise.resolve(
          url.searchParams.get("Dokumenttyp.SucheInRechtssaetzen") === "true"
            ? headnotes
            : listingPage(),
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    );
  const readHeadnotes = async (body: Response) =>
    await withTestFetch(
      serving("", body),
      async () =>
        await readAtRisText(
          `https://data.bka.gv.at/ris/api/v2.6/Judikatur?Applikation=${AT_BVWG_SOURCE.application}&Dokumenttyp.SucheInRechtssaetzen=true`,
          {
            adapterKey: AT_BVWG_SOURCE.key,
            fetchStage: "listing",
            refusalScope: "part",
            timeoutMs: ADAPTER_TIMEOUT.LIST,
          },
        ),
    );
  const readPage = async (page: string | Uint8Array<ArrayBuffer>) =>
    await withTestFetch(
      serving(page),
      async () =>
        await readAtRisText(
          `https://ogd.ris.bka.gv.at/Dokumente/Bvwg/${id}/${id}.xml`,
          {
            adapterKey: AT_BVWG_SOURCE.key,
            fetchStage: "document",
            refusalScope: "document",
            timeoutMs: ADAPTER_TIMEOUT.REQUEST,
          },
        ),
    );
  const cutAt = (page: string, share: number) =>
    page.slice(0, Math.floor(page.length * share));
  const INCOMPLETE = "RIS document page ends before its closing root tag";
  const UNDECODED = "RIS document page holds characters that were not decoded";
  const unreadBecause = (message: string) => ({
    type: "unavailable",
    cause: { kind: "thrown", error: { reason: "unexpected-format", message } },
  });
  /** The page in the single-byte encoding its umlauts also fit in. */
  const inLatin1 = (page: string) =>
    Uint8Array.from(Buffer.from(page, "latin1"));

  it("reports the cut first when the page ends inside a UTF-8 character", async () => {
    const bytes = new TextEncoder().encode("<risdok><nutzdaten>Der Klä");
    const cut = bytes.slice(0, -1);
    expect(new TextDecoder().decode(cut)).toEndWith("\uFFFD");
    expect(await readPage(cut)).toMatchObject(unreadBecause(INCOMPLETE));
  });

  it("rejects an error envelope ending with the document closing tag", async () => {
    expect(
      await readPage('<?xml version="1.0"?><fehler>Fehler</fehler></risdok>'),
    ).toMatchObject({
      type: "unavailable",
      cause: { kind: "thrown", error: { reason: "unexpected-format" } },
    });
  });

  const crawlText = async (text: string, headnotes?: Response) => {
    const page = await xmlFixture({
      caseNumber,
      court,
      courtField,
      decisionDate,
    });
    const adapter = createAtRisSourceAdapter(AT_BVWG_SOURCE, {
      sleep: async () => {},
    });
    return (
      await withTestFetch(
        serving(
          page.replace("Der Kläger", () => text),
          headnotes,
        ),
        async () => await adapter.fetchPage(null, {}),
      )
    ).unwrap();
  };

  it.each([
    "&#xFFFD;",
    "&#xfffd;",
    "&#XFFFD;",
    "&#x000FfFd;",
    "&#65533;",
    "&#065533;",
    "&#0;",
    "&#xD800;",
    "&#x110000;",
  ])(
    "holds a document when %s decodes to a replacement character",
    async (reference) => {
      const result = await crawlText(`Der Kl${reference}ger`);
      expect(result.decisions).toHaveLength(0);
      expect(planUnreadItems(result.unreadItems, {})).toMatchObject({
        holding: 1,
        streaks: { [id]: 1 },
      });
    },
  );

  it("accepts a literal reference printed as text", async () => {
    const result = await crawlText("Der Kl&amp;#xFFFD;ger");
    expect(result.decisions.at(0)?.fulltext).toContain("Kl&#xFFFD;ger");
  });

  it.each(["\uFFFD", "\\uFFFD"])(
    "holds a decision for an undecoded headnote (%s)",
    async (character) => {
      const headnotes = (await listing().text()).replace(
        court,
        () => character,
      );
      const result = await crawlText("Der Kläger", new Response(headnotes));
      expect(result.decisions).toHaveLength(0);
      expect(planUnreadItems(result.unreadItems, {})).toMatchObject({
        holding: 1,
        streaks: { [id]: 1 },
      });
      expect(result.unreadItems?.at(0)?.listing.sourceRaw).not.toContain(
        character,
      );
      const kept =
        planUnreadItems(result.unreadItems, {
          [id]: UNAVAILABLE_CYCLES_BEFORE_MARKING - 1,
        }).terminal.at(0) ?? panic("Expected the listing-only row");
      expect(kept.metadata).toMatchObject({
        [READ_OUTCOME_METADATA_KEY]: {
          type: "unavailable",
          scope: "document",
          cause: { kind: "publisher-page", reason: "unexpected-format" },
          consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
        },
      });
    },
  );

  it("rejects a non-JSON headnote response instead of storing empty headnotes", async () => {
    expect(await readHeadnotes(new Response("{not json"))).toMatchObject({
      type: "unavailable",
      cause: { kind: "thrown", error: { reason: "invalid-syntax" } },
    });
    expect(await readHeadnotes(new Response("not json"))).toMatchObject({
      type: "unavailable",
      cause: { kind: "thrown", error: { reason: "unexpected-format" } },
    });
    const page = await xmlFixture({
      caseNumber,
      court,
      courtField,
      decisionDate,
    });
    const adapter = createAtRisSourceAdapter(AT_BVWG_SOURCE, {
      sleep: async () => {},
    });
    const brokenJson = await withTestFetch(
      serving(page, new Response("{not json")),
      async () => await adapter.fetchPage(null, {}),
    );
    expect(brokenJson.isErr()).toBe(true);
    const plainText = (
      await withTestFetch(
        serving(page, new Response("not json")),
        async () => await adapter.fetchPage(null, {}),
      )
    ).unwrap();
    expect(plainText.decisions).toHaveLength(0);
    expect(planUnreadItems(plainText.unreadItems, {})).toMatchObject({
      holding: 1,
      streaks: { [id]: 1 },
    });
  });

  it("stops the page on a headnote refusal interstitial instead of holding one item", async () => {
    const page = await xmlFixture({
      caseNumber,
      court,
      courtField,
      decisionDate,
    });
    const adapter = createAtRisSourceAdapter(AT_BVWG_SOURCE, {
      sleep: async () => {},
    });
    try {
      const outcome = await withTestFetch(
        serving(
          page,
          new Response(
            '<html><head><meta http-equiv="refresh" content="5"></head><body>Wait</body></html>',
          ),
        ),
        async () => await adapter.fetchPage(null, {}),
      );
      expect(outcome.isErr()).toBe(true);
      if (outcome.isErr()) {
        expect(outcome.error.cause).toMatchObject({
          classification: "refusal",
          reason: "interstitial",
        });
      }
    } finally {
      resetPublisherGateFixtures();
    }
  });

  it.each([
    {
      label: "court",
      damage: (body: string) => body.replaceAll(court, "Bundes\uFFFDgericht"),
    },
    {
      label: "caseNumber",
      damage: (body: string) => body.replace(caseNumber, "W221 \uFFFD-1"),
    },
    {
      label: "ecli",
      damage: (body: string) =>
        body.replace(
          "ECLI:AT:TEST:2026:RIS.001",
          "ECLI:AT:TEST:2026:RIS.\uFFFD",
        ),
    },
    {
      label: "decisionDate",
      damage: (body: string) => body.replace(decisionDate, "2026-01-\uFFFD"),
    },
    {
      label: "decisionType",
      damage: (body: string) => body.replace("Erkenntnis", "Erkenn\uFFFDnis"),
    },
    {
      label: "sourceUrl",
      damage: (body: string) =>
        body.replace(
          `Abfrage=Bvwg&Dokumentnummer=${id}`,
          () => `Abfrage=Bvwg&Dokumentnummer=${id}\uFFFD`,
        ),
    },
  ])(
    "keeps a clean XML when the main listing holds a replacement character in $label",
    async ({ damage }) => {
      const page = await xmlFixture({
        caseNumber,
        court,
        courtField,
        decisionDate,
      });
      const damagedListing = damage(await listing().text());
      const adapter = createAtRisSourceAdapter(AT_BVWG_SOURCE, {
        sleep: async () => {},
      });
      const result = (
        await withTestFetch(
          serving(
            page,
            emptyHeadnoteListing(AT_BVWG_SOURCE.application),
            () => new Response(damagedListing),
          ),
          async () => await adapter.fetchPage(null, {}),
        )
      ).unwrap();
      expect(result.unreadItems).toBeUndefined();
      expect(result.decisions).toHaveLength(1);
      expect(result.decisions.at(0)?.isListingOnly).not.toBe(true);
      expect(result.decisions.at(0)?.fulltext).toContain("Der Kläger");
    },
  );

  it.each([
    {
      label: "VfGH listing Leitsatz with raw replacement character",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      branchField: "Leitsatz",
      value: "Leitsatz \uFFFD aus Liste",
    },
    {
      label: "VfGH listing Leitsatz with HTML character reference",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      branchField: "Leitsatz",
      value: "Leitsatz &#xFFFD; aus Liste",
    },
    {
      label: "VwGH listing Rechtssatznummer with HTML character reference",
      source: AT_VWGH_SOURCE,
      id: "JWT_2026010012_20260115X00",
      caseNumber: "Ra 2026/01/0012",
      court: "Verwaltungsgerichtshof (VwGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      branchField: "Rechtssatznummer",
      value: "1 &#xFFFD;",
    },
  ])(
    "keeps a clean XML when $label is not provided by the XML",
    async ({
      source,
      id: docId,
      caseNumber: cn,
      court: ct,
      courtField: cf,
      decisionDate: dd,
      branchField,
      value,
    }) => {
      const page = await xmlFixture({
        caseNumber: cn,
        court: ct,
        courtField: cf,
        decisionDate: dd,
      });
      const listingBody = (
        await listingResponse({
          application: source.application,
          caseNumber: cn,
          court: ct,
          courtField: cf,
          decisionDate: dd,
          id: docId,
        }).text()
      ).replace(
        '"Entscheidungsart":"Erkenntnis"',
        () =>
          `"Entscheidungsart":"Erkenntnis",${JSON.stringify(branchField)}:${JSON.stringify(value)}`,
      );
      const adapter = createAtRisSourceAdapter(source, {
        sleep: async () => {},
      });
      const result = (
        await withTestFetch(
          serving(
            page,
            emptyHeadnoteListing(source.application),
            () => new Response(listingBody),
          ),
          async () => await adapter.fetchPage(null, {}),
        )
      ).unwrap();
      expect(result.unreadItems).toBeUndefined();
      expect(result.decisions).toHaveLength(1);
      expect(result.decisions.at(0)?.isListingOnly).not.toBe(true);
      expect(result.decisions.at(0)?.fulltext).toContain("Der Kläger");
    },
  );

  it.each([
    {
      label: "VfGH leitsatz abstract (&amp;#xFFFD;)",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="leitsatz">Printed &amp;#xFFFD; text</absatz>',
    },
    {
      label: "VfGH leitsatz abstract (&amp;amp;#65533;)",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="leitsatz">Printed &amp;amp;#65533; text</absatz>',
    },
    {
      label: "VfGH leitsatz abstract (&amp;#0;)",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="leitsatz">Printed &amp;#0; text</absatz>',
    },
    {
      label: "VfGH leitsatz abstract (&amp;#xD800;)",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="leitsatz">Printed &amp;#xD800; text</absatz>',
    },
    {
      label: "VfGH leitsatz abstract (&amp;#x110000;)",
      source: AT_VFGH_SOURCE,
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="leitsatz">Printed &amp;#x110000; text</absatz>',
    },
    {
      label: "VwGH betreff summary",
      source: AT_VWGH_SOURCE,
      id: "JWT_2026010012_20260115X00",
      caseNumber: "Ra 2026/01/0012",
      court: "Verwaltungsgerichtshof (VwGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="betreff">Betreff &amp;#xFFFD; text</absatz>',
    },
    {
      label: "Justiz rechtssatz legalSentence",
      source: AT_COURTS_SOURCE,
      id: "JJT_20260115_OGH0002_0010OB00001_26X0000_000",
      caseNumber: "1 Ob 1/26x",
      court: "OGH",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
      section:
        '<absatz typ="erltext" ct="rechtssatz">Satz &amp;#xFFFD; text</absatz>',
    },
    {
      label: "Umse kurzbezeichnung metadata",
      source: AT_UMSE_SOURCE,
      id: "UMSET_20131202_US_4B_2013_8_00",
      caseNumber: "US 4B/2013/8",
      court: "Umweltsenat",
      courtField: "EntscheidendeBehoerde" as const,
      decisionDate: "2013-12-02",
      section:
        '<absatz typ="erltext" ct="kurzbezeichnung">Kurz &amp;#xFFFD; Name</absatz>',
    },
  ])(
    "holds a live decision when plain-text decoding turns an XML section into a replacement character ($label)",
    async ({
      source,
      id: docId,
      caseNumber: cn,
      court: ct,
      courtField: cf,
      decisionDate: dd,
      section,
    }) => {
      const page = (
        await xmlFixture({
          caseNumber: cn,
          court: ct,
          courtField: cf,
          decisionDate: dd,
        })
      ).replace("</nutzdaten>", () => `${section}</nutzdaten>`);
      const docListing = () =>
        listingResponse({
          application: source.application,
          caseNumber: cn,
          court: ct,
          courtField: cf,
          decisionDate: dd,
          id: docId,
        });
      const adapter = createAtRisSourceAdapter(source, {
        sleep: async () => {},
      });
      const result = (
        await withTestFetch(
          serving(page, emptyHeadnoteListing(source.application), docListing),
          async () => await adapter.fetchPage(null, {}),
        )
      ).unwrap();
      expect(result.decisions).toHaveLength(0);
      expect(planUnreadItems(result.unreadItems, {})).toMatchObject({
        holding: 1,
        streaks: { [docId]: 1 },
      });
    },
  );

  it.each([
    "&#xFFFD;",
    "&#65533;",
    "&#0;",
    "&#xD800;",
    "&#x110000;",
    "&amp;#xFFFD;",
  ])(
    "holds a live decision when a headnote HTML character reference (%s) decodes to a replacement character",
    async (reference) => {
      const headnotes = Response.json({
        OgdSearchResult: {
          OgdDocumentResults: {
            Hits: { "@pageNumber": "1", "@pageSize": "100", "#text": "1" },
            OgdDocumentReference: {
              Data: {
                Metadaten: {
                  Technisch: {
                    ID: "BVWGR_20260115_W221_2345678_1_00",
                    Applikation: AT_BVWG_SOURCE.application,
                    Organ: court,
                  },
                  Allgemein: {
                    DokumentUrl:
                      "https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Bvwg&Dokumentnummer=BVWGR_20260115_W221_2345678_1_00",
                  },
                  Judikatur: {
                    Dokumenttyp: "Rechtssatz",
                    Geschaeftszahl: { item: `W221/${reference}2026` },
                    Entscheidungsdatum: decisionDate,
                    EntscheidungstextUrl: `https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Bvwg&Dokumentnummer=${id}`,
                  },
                },
              },
            },
          },
        },
      });
      const result = await crawlText("Der Kläger", headnotes);
      expect(result.decisions).toHaveLength(0);
      expect(planUnreadItems(result.unreadItems, {})).toMatchObject({
        holding: 1,
        streaks: { [id]: 1 },
      });
      expect(result.unreadItems?.at(0)?.listing.sourceRaw).not.toContain(
        reference,
      );
      const kept =
        planUnreadItems(result.unreadItems, {
          [id]: UNAVAILABLE_CYCLES_BEFORE_MARKING - 1,
        }).terminal.at(0) ?? panic("Expected the listing-only row");
      expect(kept.metadata).toMatchObject({
        [READ_OUTCOME_METADATA_KEY]: {
          type: "unavailable",
          scope: "document",
          cause: { kind: "publisher-page", reason: "unexpected-format" },
          consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
        },
      });
    },
  );

  it("fails the reconciliation read when plain-text decoding turns an XML section or headnote into a replacement character", async () => {
    const vfgh = {
      id: "JFT_20260115_G00042_00",
      caseNumber: "G 42/2026",
      court: "Verfassungsgerichtshof (VfGH)",
      courtField: "Gericht" as const,
      decisionDate: "2026-01-15",
    };
    const vfghListing = () =>
      listingResponse({
        application: AT_VFGH_SOURCE.application,
        ...vfgh,
      });
    const badSectionXml = (await xmlFixture(vfgh)).replace(
      "</nutzdaten>",
      '<absatz typ="erltext" ct="leitsatz">Leitsatz &amp;#xFFFD; text</absatz></nutzdaten>',
    );
    const vfghReconciliation = requireReconciliation(
      createAtRisSourceAdapter(AT_VFGH_SOURCE, { sleep: async () => {} }),
    );
    const sectionRead = withTestFetch(
      serving(
        badSectionXml,
        emptyHeadnoteListing(AT_VFGH_SOURCE.application),
        vfghListing,
      ),
      async () => {
        const listed = await vfghReconciliation.listSlicePage({
          slice: "2026-01",
          page: 0,
        });
        return await vfghReconciliation.buildDecision(
          listed.items.at(0)?.payload ?? panic("Expected the listed decision"),
        );
      },
    );
    expect(await rejectionOf(sectionRead)).toMatchObject({
      message: `RIS detail request failed: ${UNDECODED}`,
    });

    const cleanXml = await xmlFixture(vfgh);
    const badHeadnote = Response.json({
      OgdSearchResult: {
        OgdDocumentResults: {
          Hits: { "@pageNumber": "1", "@pageSize": "100", "#text": "1" },
          OgdDocumentReference: {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: "JFR_20260115_G00042_01",
                  Applikation: AT_VFGH_SOURCE.application,
                  Organ: vfgh.court,
                },
                Allgemein: {
                  DokumentUrl:
                    "https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20260115_G00042_01",
                },
                Judikatur: {
                  Dokumenttyp: "Rechtssatz",
                  Geschaeftszahl: { item: "G42/&#xFFFD;2026" },
                  Entscheidungsdatum: vfgh.decisionDate,
                  EntscheidungstextUrl: `https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=${vfgh.id}`,
                },
              },
            },
          },
        },
      },
    });
    const headnoteRead = withTestFetch(
      serving(cleanXml, badHeadnote, vfghListing),
      async () => {
        const listed = await vfghReconciliation.listSlicePage({
          slice: "2026-01",
          page: 0,
        });
        return await vfghReconciliation.buildDecision(
          listed.items.at(0)?.payload ?? panic("Expected the listed decision"),
        );
      },
    );
    expect(await rejectionOf(headnoteRead)).toMatchObject({
      message: `RIS detail request failed: ${UNDECODED}`,
    });
  });

  it("holds an undecoded identity section on an enforcing source instead of marking identity mismatch", async () => {
    const docId = "JJT_20260115_OGH0002_0010OB00001_26X0000_000";
    const cn = "1 Ob 1/26x";
    const ct = "OGH";
    const dd = "2026-01-15";
    const page = (
      await xmlFixture({
        caseNumber: cn,
        court: ct,
        courtField: "Gericht",
        decisionDate: dd,
      })
    ).replace(
      `<absatz typ="erltext" ct="gz" halign="j">${cn}</absatz>`,
      '<absatz typ="erltext" ct="gz" halign="j">1 Ob &#xFFFD;/26x</absatz>',
    );
    const adapter = createAtRisSourceAdapter(AT_COURTS_SOURCE, {
      sleep: async () => {},
    });
    const result = (
      await withTestFetch(
        serving(page, emptyHeadnoteListing(AT_COURTS_SOURCE.application), () =>
          listingResponse({
            application: AT_COURTS_SOURCE.application,
            caseNumber: cn,
            court: ct,
            courtField: "Gericht",
            decisionDate: dd,
            id: docId,
          }),
        ),
        async () => await adapter.fetchPage(null, {}),
      )
    ).unwrap();
    expect(result.decisions).toHaveLength(0);
    expect(planUnreadItems(result.unreadItems, {})).toMatchObject({
      holding: 1,
      streaks: { [docId]: 1 },
    });
  });

  it("holds a live document when an embedded binary src decodes to a replacement character", async () => {
    const result = await crawlText(
      `<binary><src>/Dokumente/Bvwg/${id}/&#xFFFD;.png</src></binary>Der Kläger`,
    );
    expect(result.decisions).toHaveLength(0);
    expect(planUnreadItems(result.unreadItems, {})).toMatchObject({
      holding: 1,
      streaks: { [id]: 1 },
    });
  });

  it.each(printedPages)("reads %s whole and never in part", async (name) => {
    const page = await Bun.file(new URL(name, fixtures)).text();
    expect(await readPage(page)).toEqual({ type: "present", value: page });
    for (const share of [0.3, 0.6, 0.9]) {
      expect(await readPage(cutAt(page, share))).toMatchObject(
        unreadBecause(INCOMPLETE),
      );
    }
  });

  it.each(printedPages)(
    "never reads %s with a character it could not decode",
    async (name) => {
      const page = await Bun.file(new URL(name, fixtures)).text();
      const middle = Math.floor(page.length / 2);
      expect(
        await readPage(
          `${page.slice(0, middle)}\uFFFD${page.slice(middle + 1)}`,
        ),
      ).toMatchObject(unreadBecause(UNDECODED));
      expect(page).toMatch(/[ÄÖÜäöüß]/u);
      expect(await readPage(inLatin1(page))).toMatchObject(
        unreadBecause(UNDECODED),
      );
    },
  );

  it.each([
    { damage: "cut", damaged: (page: string) => cutAt(page, 0.6) },
    { damage: "in another encoding", damaged: inLatin1 },
    {
      damage: "with an undecoded link address",
      damaged: (page: string) =>
        page.replace(
          "Der Kläger",
          '<link href="https://www.ris.bka.gv.at/&#xFFFD;">Der Kläger</link>',
        ),
    },
  ])(
    "keeps the listed decision of a page served $damage to be asked again and then reads it whole",
    async ({ damaged }) => {
      const page = await xmlFixture({
        caseNumber,
        court,
        courtField,
        decisionDate,
      });
      const adapter = createAtRisSourceAdapter(AT_BVWG_SOURCE, {
        now: () => new Date("2026-02-01T00:00:00Z"),
        sleep: async () => {},
      });
      const crawl = async (served: string | Uint8Array<ArrayBuffer>) =>
        (
          await withTestFetch(
            serving(served),
            async () => await adapter.fetchPage(null, {}),
          )
        ).unwrap();

      const unread = await crawl(damaged(page));
      expect(unread.decisions).toEqual([]);
      expect(unread.unreadItems).toMatchObject([
        {
          listing: {
            sourceDocumentId: id,
            isListingOnly: true,
            metadata: { detailStatus: "detail-not-fetched" },
          },
          outcome: { type: "unavailable" },
        },
      ]);
      // Held for the next cycle: nothing is stored from the damaged page.
      expect(planUnreadItems(unread.unreadItems, {})).toEqual({
        terminal: [],
        streaks: { [id]: 1 },
        holding: 1,
      });
      // The row kept once the cycles are spent names the page, not a thrown error.
      const kept =
        planUnreadItems(unread.unreadItems, {
          [id]: UNAVAILABLE_CYCLES_BEFORE_MARKING - 1,
        }).terminal.at(0) ?? panic("Expected the listing-only row");
      expect(kept.metadata).toMatchObject({
        [READ_OUTCOME_METADATA_KEY]: {
          type: "unavailable",
          scope: "document",
          cause: { kind: "publisher-page", reason: "unexpected-format" },
          consecutiveCycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
        },
      });
      const reparse =
        adapter.reparseStoredRaw ?? panic("Expected RIS reparseStoredRaw");
      expect(
        await reparse({
          raw: new TextEncoder().encode(kept.sourceRaw ?? ""),
          contentType: kept.sourceRawContentType ?? null,
          caseNumber: kept.caseNumber,
          sourceDocumentId: kept.sourceDocumentId ?? null,
          language: kept.language,
          court: kept.court,
          ecli: kept.ecli ?? null,
          decisionDate: kept.decisionDate ?? null,
          decisionType: kept.decisionType ?? null,
          sourceUrl: kept.sourceUrl ?? null,
          documentUrl: kept.documentUrl ?? null,
          metadata: kept.metadata,
        }),
      ).toEqual({ type: "parsed", result: kept });

      const whole = await crawl(page);
      expect(whole.unreadItems).toBeUndefined();
      expect(whole.decisions).toMatchObject([
        { sourceDocumentId: id, fulltext: expect.stringMatching(/\S/u) },
      ]);
    },
  );

  it.each([
    {
      damage: "cut",
      damaged: (page: string) => cutAt(page, 0.9),
      reason: INCOMPLETE,
    },
    { damage: "in another encoding", damaged: inLatin1, reason: UNDECODED },
    {
      damage: "with an undecoded section",
      damaged: (page: string) =>
        page.replace(
          "</nutzdaten>",
          '<absatz typ="erltext" ct="leitsatz">Rechtssatz &#65533;</absatz></nutzdaten>',
        ),
      reason: UNDECODED,
    },
  ])(
    "fails the reconciliation read of a page served $damage",
    async ({ damaged, reason }) => {
      const page = await xmlFixture({
        caseNumber,
        court,
        courtField,
        decisionDate,
      });
      const reconciliation = requireReconciliation(
        createAtRisSourceAdapter(AT_BVWG_SOURCE, { sleep: async () => {} }),
      );
      const read = withTestFetch(serving(damaged(page)), async () => {
        const listed = await reconciliation.listSlicePage({
          slice: "2026-01",
          page: 0,
        });
        return await reconciliation.buildDecision(
          listed.items.at(0)?.payload ?? panic("Expected the listed decision"),
        );
      });
      expect(await rejectionOf(read)).toMatchObject({
        message: `RIS detail request failed: ${reason}`,
      });
    },
  );
});
