import { panic, Result } from "better-result";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  assemblePlKisDecision,
  plKisAdapter,
} from "@stll/case-law-adapters/pl-kis";
import {
  assemblePlSnDecision,
  plSnAdapter,
} from "@stll/case-law-adapters/pl-sn";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { STORED_RAW_REPARSE_REJECTION } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { READ_OUTCOME_METADATA_KEY } from "@stll/case-law-ingestion-core/read-outcome";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import {
  courtPdfEngine,
  courtPdfEngineLoader,
} from "@stll/case-law-parsers/court-pdf-text";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { sha256Hex } from "@stll/sha256/bun";

import { CZ_UOHS_SYNTHETIC_LISTING } from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import { getSourceRegistration } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import {
  czIsirFetchPage,
  readCzIsirDocumentParagraphs,
} from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import { czNssAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import {
  buildCzUohsDecision as uncheckedBuildCzUohsDecision,
  czUohsAdapter,
  parseCzUohsListing,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { skCourtsAdapter } from "@/api/handlers/case-law/ingestion/adapters/sk-courts";
import {
  classifyReplayFailure,
  replayAdapterError,
  replayAdapterFailureOrigin,
  replayFailure,
} from "@/api/handlers/case-law/ingestion/replay-failure";
import {
  plUokikFixture,
  skCourtsFixture,
  skNssIndexFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  buildCzIsirFixtureDecision,
  CZ_ISIR_FIXTURE_CURSOR,
  czIsirFixtureDocuments,
  czIsirTransport,
} from "@/api/tests/helpers/cz-isir-fixture";
import { nssRecoveryFixture } from "@/api/tests/helpers/cz-nss-recovery";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const buildCzUohsDecision = guardParser(uncheckedBuildCzUohsDecision);
const testFetchState = createTestFetch();

/** A page whose drawing does not settle its five letters. */
const unsettledPdf = () => {
  const fixture = new PdfFixture();
  const page = fixture.addPage();
  page.drawText("WYROK", { x: 72, y: 700, size: 24 });
  page.drawRectangle({ x: 70, y: 707, width: 120, height: 20, gray: 1 });
  return fixture.bytes();
};
const REFUSAL = "The drawing does not settle the text of page 1 (5 letters)";

const rejectPublisherReads = () => {
  testFetchState.set(
    asFetchMock(async () => panic("A replay cannot ask the publisher")),
  );
};

const unsettledReplay = {
  type: "rejected",
  rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
  detail: REFUSAL,
} as const;

const readablePdf = (text = "Reasoning") => {
  const fixture = new PdfFixture();
  fixture.addPage().drawText(text, { x: 72, y: 700, size: 12 });
  return fixture.bytes();
};

/** The row as stored, its files beside the envelope. */
const storedInput = (
  decision: IngestionResult,
  objects = decision.sourceRawObjects ?? {},
) => {
  const refs = Object.fromEntries(
    Object.entries(objects).map(([part, { bytes, contentType }]) => [
      part,
      {
        location: part,
        sha256: sha256Hex(bytes),
        byteLength: bytes.byteLength,
        contentType,
      },
    ]),
  );
  const parts =
    decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
    panic("Missing source envelope");
  return {
    raw: new TextEncoder().encode(encodeSourceRawEnvelope(parts, refs)),
    contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    caseNumber: decision.caseNumber,
    sourceDocumentId: decision.sourceDocumentId ?? null,
    language: decision.language,
    court: decision.court,
    ecli: decision.ecli ?? null,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    documentUrl: decision.documentUrl ?? null,
    metadata: decision.metadata,
    readObject: async (key: string) => Result.ok(objects[key]?.bytes ?? null),
  } as const satisfies StoredRawReparseInput;
};

const czUohsRecord = () =>
  parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
  panic("Missing test record");

const assemblePlSn = async (pdf: Uint8Array) => {
  const item = { id: "TEST-1", sygnatura_sprawy: "I CSK 1/24" };
  const raw = Buffer.from(pdf).toString("base64");
  const built = await assemblePlSnDecision({
    item,
    detail: null,
    documentBytes: pdf,
    rawParts: {
      listing: JSON.stringify(item),
      document: JSON.stringify({ data: [{ data: { raw } }] }),
    },
  });
  return built.type === "built"
    ? built.decision
    : panic("Expected the record to build");
};

const assemblePlKis = async (pdf: Uint8Array) => {
  const row = {
    ID_INFORMACJI: "700050",
    KATEGORIA_INFORMACJI: ["Interpretacja indywidualna"],
    SYG: "0114-KDIP1-2.4012.700050.2024.1.AB",
    DT_WYD: "2010-03-05",
    AUTOR: ["Dyrektor Krajowej Informacji Skarbowej"],
  };
  const { decision } = await assemblePlKisDecision({
    row,
    rawParts: { listing: JSON.stringify(row) },
    pdfBytes: pdf,
  });
  return decision;
};

/**
 * What each source makes of a file whose pages do not settle its text. A new
 * decision is stored without a text and says so on its row; a stored one stays
 * as it is, because the replay is rejected.
 */
describe("a court PDF that needs a person", () => {
  test("cz-nss: the new row states the unread document, the replay is rejected", async () => {
    const decision = await nssRecoveryFixture(
      () => new Response(unsettledPdf()),
    ).buildDecision();
    expect(decision.fulltext).toBeUndefined();
    expect(decision.isListingOnly).toBe(true);
    expect(decision.metadata[READ_OUTCOME_METADATA_KEY]).toMatchObject({
      type: "unavailable",
      scope: "document",
    });

    rejectPublisherReads();
    expect(
      await czNssAdapter.reparseStoredRaw?.(storedInput(decision)),
    ).toEqual({
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
      detail: REFUSAL,
    });
  });

  test("cz-uohs: the new row states the failed file, the replay is rejected", async () => {
    const record = czUohsRecord();
    testFetchState.set(asFetchMock(async () => new Response(unsettledPdf())));
    const decision = (await buildCzUohsDecision(record)).unwrap();
    const failed = {
      type: "failed",
      failures: [
        { type: "parse-failed", reason: expect.stringContaining(REFUSAL) },
      ],
    };
    expect(decision.fulltext).toBeUndefined();
    expect(decision.metadata["documentExtraction"]).toMatchObject(failed);

    rejectPublisherReads();
    expect(
      await czUohsAdapter.reparseStoredRaw?.(storedInput(decision)),
    ).toEqual(unsettledReplay);
  });

  test.each([
    { refused: 0, text: undefined },
    { refused: 1, text: "Reasoning" },
  ])(
    "cz-uohs: no other file stands in for file $refused of two",
    async ({ refused, text }) => {
      const listed = czUohsRecord();
      const file = listed.dokument.at(0) ?? panic("Missing test document");
      const second = file.url.replace(/(?=\.[a-z]+$)/u, "-2");
      const record = {
        ...listed,
        dokument: [file, { ...file, url: second }],
      };
      const refusedUrl = refused === 0 ? file.url : second;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          return new Response(
            url === refusedUrl ? unsettledPdf() : readablePdf(),
          );
        }),
      );
      const decision = (await buildCzUohsDecision(record)).unwrap();
      expect(decision.fulltext).toBe(text);
      expect(decision.metadata["documentExtraction"]).toMatchObject({
        failures: [{ index: refused, type: "parse-failed" }],
      });

      rejectPublisherReads();
      expect(
        await czUohsAdapter.reparseStoredRaw?.(storedInput(decision)),
      ).toEqual(unsettledReplay);
    },
  );

  test("sk-courts: the replay is rejected", async () => {
    const decision = await skCourtsFixture().buildDecision();
    const objects = {
      "document-pdf": { bytes: unsettledPdf(), contentType: "application/pdf" },
    };
    rejectPublisherReads();
    expect(
      await skCourtsAdapter.reparseStoredRaw?.(storedInput(decision, objects)),
    ).toEqual({
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
      detail: REFUSAL,
    });
  });

  test("cz-isir: the build fails by name", async () => {
    const read = await readCzIsirDocumentParagraphs(unsettledPdf());
    expect(Result.isError(read) ? read.error : undefined).toBe("unreadable");
  });

  test("pl-sn: the new row is marked, the replay is rejected", async () => {
    const decision = await assemblePlSn(unsettledPdf());
    expect(decision.fulltext).toBeUndefined();
    expect(decision.metadata["documentStatus"] === "unreadable").toBe(true);
    expect(await plSnAdapter.reparseStoredRaw?.(storedInput(decision))).toEqual(
      unsettledReplay,
    );
  });

  test("pl-kis: the new row is marked, the replay is rejected", async () => {
    const decision = await assemblePlKis(unsettledPdf());
    expect(decision.fulltext).toBeUndefined();
    expect(decision.metadata["documentStatus"] === "unreadable").toBe(true);
    expect(
      await plKisAdapter.reparseStoredRaw?.(storedInput(decision)),
    ).toEqual(unsettledReplay);
  });
});

/** The next load fails; the one after it loads the engine. */
const failNextEngineLoad = () =>
  spyOn(courtPdfEngine, "load").mockImplementationOnce(
    courtPdfEngineLoader(async () => {
      throw new RangeError("fixture: no memory for the engine");
    }),
  );
afterEach(() => {
  mock.restore();
});

/** How a replay classes and names what a read threw, or that it threw nothing. */
const thrownBy = async (read: () => Promise<unknown>) => {
  const attempted = await Result.tryPromise({
    try: read,
    catch: (cause) =>
      replayAdapterError({ stage: "reparse", message: "fixture", cause }),
  });
  return Result.isOk(attempted)
    ? "nothing"
    : {
        failure: classifyReplayFailure(attempted.error),
        errorName: replayAdapterFailureOrigin(attempted.error)?.errorName,
      };
};
const ENGINE_OUTAGE = {
  failure: replayFailure("unexpected"),
  errorName: "CourtPdfEngineError",
} as const;

const serveFile = (pdf: Uint8Array) => {
  testFetchState.set(asFetchMock(async () => new Response(pdf)));
};

type PdfSource = {
  /** A row as stored, and whether its re-parse opens the PDF. */
  stored: () => Promise<StoredRawReparseInput>;
  reparseOpensPdf: boolean;
  /** The build its crawl and reconciliation share, where they read the PDF. */
  build?: () => Promise<unknown>;
};

/** Every registered source that can reach the PDF engine. */
const PDF_SOURCES = {
  [ADAPTER_KEYS.CZ_NSS]: {
    stored: async () => storedInput(await nssRecoveryFixture().buildDecision()),
    reparseOpensPdf: true,
    build: async () => await nssRecoveryFixture().buildDecision(),
  },
  [ADAPTER_KEYS.CZ_UOHS]: {
    stored: async () => {
      serveFile(readablePdf());
      return storedInput((await buildCzUohsDecision(czUohsRecord())).unwrap());
    },
    reparseOpensPdf: true,
    build: async () => {
      serveFile(readablePdf());
      return await buildCzUohsDecision(czUohsRecord());
    },
  },
  [ADAPTER_KEYS.CZ_ISIR]: {
    stored: async () => storedInput(await buildCzIsirFixtureDecision()),
    // The row keeps the paragraphs its crawl read.
    reparseOpensPdf: false,
    build: async () => await readCzIsirDocumentParagraphs(readablePdf()),
  },
  // Its documents are read by a walk of their own, never by the crawl.
  [ADAPTER_KEYS.SK_COURTS]: {
    stored: async () =>
      storedInput(await skCourtsFixture().buildDecision(), {
        "document-pdf": {
          bytes: readablePdf(),
          contentType: "application/pdf",
        },
      }),
    reparseOpensPdf: true,
  },
  // Imported from files, never crawled.
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: {
    stored: async () => storedInput(await skNssIndexFixture().buildDecision()),
    reparseOpensPdf: true,
    build: async () => await skNssIndexFixture().buildDecision(),
  },
  [ADAPTER_KEYS.PL_SN]: {
    stored: async () => storedInput(await assemblePlSn(readablePdf())),
    reparseOpensPdf: true,
    build: async () => await assemblePlSn(readablePdf()),
  },
  [ADAPTER_KEYS.PL_KIS]: {
    stored: async () => storedInput(await assemblePlKis(readablePdf())),
    reparseOpensPdf: true,
    build: async () => await assemblePlKis(readablePdf()),
  },
  [ADAPTER_KEYS.PL_UOKIK]: {
    stored: async () => storedInput(await plUokikFixture().buildDecision()),
    reparseOpensPdf: true,
    build: async () => await plUokikFixture().buildDecision(),
  },
} as const satisfies Record<string, PdfSource>;

/** What the registry carries beside the sources, for callers outside it. */
const REGISTRY_COMPANIONS = [
  "deferred-document-processors",
  "document-fetch-budget",
];

const API_SOURCE = path.resolve(import.meta.dirname, "../../../..");
const importScanner = new Bun.Transpiler({ loader: "ts" });

/** The modules of the case-law sources one module imports for their values. */
const importedModules = (file: string): string[] =>
  importScanner
    .scanImports(readFileSync(file, "utf-8"))
    .flatMap(({ path: specifier }) => {
      if (specifier.startsWith("@/api/")) {
        return [
          `${path.join(API_SOURCE, specifier.slice("@/api/".length))}.ts`,
        ];
      }
      return specifier.startsWith(".") ||
        specifier.startsWith("@stll/case-law-")
        ? [Bun.resolveSync(specifier, path.dirname(file))]
        : [];
    })
    .filter((imported) => imported.endsWith(".ts"));

const reaches = (from: string, target: string): boolean => {
  const seen = new Set([from]);
  for (const file of seen) {
    for (const imported of importedModules(file)) {
      seen.add(imported);
    }
  }
  return seen.has(target);
};

describe("a court PDF engine that does not load", () => {
  test("every registered source that reaches the engine has a case", () => {
    const engine = Bun.resolveSync(
      "@stll/case-law-parsers/court-pdf-text",
      import.meta.dirname,
    );
    const registry = path.join(import.meta.dirname, "adapter-registry.ts");
    const reaching = importedModules(registry)
      .filter((file) => reaches(file, engine))
      .map((file) => path.basename(file, ".ts"));
    // A source's module is named by its key; any other name turns this red.
    expect(reaching.toSorted()).toEqual(
      [...Object.keys(PDF_SOURCES), ...REGISTRY_COMPANIONS].toSorted(),
    );
  });

  for (const [key, source] of Object.entries<PdfSource>(PDF_SOURCES)) {
    const { stored, reparseOpensPdf, build } = source;
    test(`${key}: a re-parse it stops is an outage, and the next one reads the file`, async () => {
      const input = await stored();
      const reparse =
        getSourceRegistration(key)?.source.reparseStoredRaw ??
        panic("The source re-parses its stored rows");
      rejectPublisherReads();
      const load = failNextEngineLoad();
      expect(await thrownBy(async () => await reparse(input))).toEqual(
        reparseOpensPdf ? ENGINE_OUTAGE : "nothing",
      );
      expect(load.mock.calls.length > 0).toBe(reparseOpensPdf);
      load.mockRestore();
      const outcome = await reparse(input);
      expect(
        outcome.type === "parsed" ? outcome.result.fulltext : outcome,
      ).toEqual(expect.any(String));
    });

    if (build !== undefined) {
      test(`${key}: a build it stops gives no decision`, async () => {
        failNextEngineLoad();
        expect(await thrownBy(build)).toEqual(ENGINE_OUTAGE);
      });
    }
  }

  test("cz-uohs: the second file never stands in for the first", async () => {
    const listed = czUohsRecord();
    const file = listed.dokument.at(0) ?? panic("Missing test document");
    const second = file.url.replace(/(?=\.[a-z]+$)/u, "-2");
    const record = { ...listed, dokument: [file, { ...file, url: second }] };
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        return new Response(readablePdf(url === second ? "Annex" : "Decision"));
      }),
    );
    failNextEngineLoad();
    expect(
      await thrownBy(async () => await buildCzUohsDecision(record)),
    ).toEqual(ENGINE_OUTAGE);
    const decision = (await buildCzUohsDecision(record)).unwrap();
    expect(decision.fulltext).toBe("Decision");

    const input = storedInput(decision);
    const reparse =
      czUohsAdapter.reparseStoredRaw ?? panic("Expected a re-parse");
    failNextEngineLoad();
    expect(await thrownBy(async () => await reparse(input))).toEqual(
      ENGINE_OUTAGE,
    );
    expect(await reparse(input)).toMatchObject({
      type: "parsed",
      result: { fulltext: "Decision" },
    });
  });

  test("cz-uohs: the crawl page fails whole, and the same cursor reads it again", async () => {
    const { iri } = czUohsRecord();
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.endsWith(".pdf")
          ? new Response(readablePdf())
          : Response.json(CZ_UOHS_SYNTHETIC_LISTING);
      }),
    );
    failNextEngineLoad();
    const stopped = await czUohsAdapter.fetchPage(null, {}, undefined);
    expect(stopped.isErr()).toBe(true);
    const page = (await czUohsAdapter.fetchPage(null, {}, undefined)).unwrap();
    expect(
      page.decisions.find(({ sourceDocumentId }) => sourceDocumentId === iri)
        ?.fulltext,
    ).toBe("Reasoning");
  });

  test("cz-isir: the crawl page fails whole, and the same cursor reads it again", async () => {
    testFetchState.set(await czIsirTransport(await czIsirFixtureDocuments()));
    failNextEngineLoad();
    const stopped = await czIsirFetchPage(CZ_ISIR_FIXTURE_CURSOR, {});
    expect(stopped.isErr()).toBe(true);
    const page = (await czIsirFetchPage(CZ_ISIR_FIXTURE_CURSOR, {})).unwrap();
    expect(page.decisions.length).toBeGreaterThan(0);
    expect(page.itemBuildFailures ?? []).toEqual([]);
  });
});
