import { panic, Result } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import fc from "fast-check";
import { deflateSync } from "node:zlib";

import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
import {
  PdfFixture,
  pdfObjects,
  pdfStream,
} from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";
import { waitFor } from "@stll/test-kit";
import { Temporal } from "@stll/time";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { PdfPage } from "@/api/lib/files/pdf-worker-protocol";
import { resetWorkAdmissionForTesting } from "@/api/lib/load/work-admission";
import { encodePaginationCursor } from "@/api/lib/pagination";

import { isirDocketPageHtml } from "./__fixtures__/isir-docket-page";
import { createIsirDocketReader, DOCKET_CACHE_MS } from "./isir-docket";
import {
  createIsirDocumentReader,
  ISIR_DOCUMENT_ANSWER_CHARS,
  isIsirDocumentUrl,
  readDocumentPages,
  readIsirDocument,
} from "./isir-document";
import { createIsirLookup } from "./isir-proceeding";

// timeout: one test launches the same isolated PDF worker as the API.
setDefaultTimeout(30_000);

const ORIGIN = "https://isir.justice.cz";
const DOCUMENT_URL = `${ORIGIN}/isir/doc/dokument.PDF?id=63000001`;
const ATTACHMENT_URL = `${ORIGIN}/isir/doc/dokument.PDF?id=63000002`;
const MARK = "KSPH 38 INS 1234/2024-B-7";
const REQUEST = {
  fileNumber: {
    type: "file-number",
    courtCode: "KSPH",
    senate: 38,
    serial: 1234,
    year: 2024,
  } satisfies CzInsolvencyFileNumber,
  sourceUrl: `${ORIGIN}/isir/ueu/evidence_upadcu_detail.do?id=00000000000000000000000000000001`,
  permit: grantThirdPartyOutboundPermit(),
  observer: "unobserved",
} as const;

const PAGE = isirDocketPageHtml("KSPH 38 INS 1234 / 2024", {
  B: [
    {
      number: "7",
      date: "12.09.2025",
      time: "13:56",
      titles: ["Zpráva insolvenčního správce"],
      documentId: "63000001",
      attachmentId: "63000002",
    },
  ],
  P: [
    {
      number: "P1 - 1",
      date: "10.05.2025",
      time: "08:00",
      titles: ["Přihláška pohledávky"],
      documentId: "63000003",
    },
  ],
});

const A4_SCAN_PIXELS = 2480 * 3508;

const writtenPage = (...lines: string[]): PdfPage => ({
  lines,
  imagePixels: 0,
  lacksFilledInText: false,
});

type ReadPages = NonNullable<
  Parameters<typeof createIsirDocumentReader>[0]["readPages"]
>;

/** A register serving one docket and its documents, each read as `readPages`. */
const register = (
  readPages: ReadPages | undefined,
  file: Uint8Array = new Uint8Array([1]),
) => {
  const requests: string[] = [];
  let paid = 0;
  const dependencies = {
    reservePage: async () => {
      paid += 1;
      return await Promise.resolve(Result.ok(undefined));
    },
    fetchStream: async ({ url }: { url: string | URL }) => {
      requests.push(String(url));
      const body = String(url).includes("dokument.PDF")
        ? file
        : new TextEncoder().encode(PAGE);
      return await Promise.resolve(
        Result.ok({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: new Blob([new Uint8Array(body)]).stream(),
        }),
      );
    },
    now: () => Temporal.Instant.from("2026-12-17T12:00:00Z"),
  };
  const readers = {
    readDocket: createIsirDocketReader(dependencies),
    readDocument: createIsirDocumentReader({
      ...dependencies,
      ...(readPages === undefined ? {} : { readPages }),
    }),
  };
  return {
    requests,
    paid: () => paid,
    readers,
    ask: async (documentUrl: string, cursor?: string) =>
      await readIsirDocument({ ...REQUEST, documentUrl, cursor }, readers),
  };
};

const servingPages = (pages: string[][]) =>
  register(
    async () =>
      await Promise.resolve({
        status: "read",
        value: pages.map((lines) => writtenPage(...lines)),
      }),
  );

const documentAnswer = async (
  answer: ReturnType<ReturnType<typeof register>["ask"]>,
) => {
  const read = (await answer).unwrap();
  return read.status === "document"
    ? read
    : panic(`Document unavailable: ${read.reason}`);
};

describe("readDocumentPages", () => {
  test("a page holding only file marks and its number has no text", () => {
    expect(
      readDocumentPages([
        writtenPage(
          "č. j. KSPH 38 INS 1234/2024-B-7",
          "USNESENÍ",
          "Soud rozhodl takto",
        ),
        writtenPage(MARK),
        writtenPage("KSPH 38 INS 1234 / 2024.B-7", "- 3 -"),
        writtenPage("(KSPH 38 INS 1234/2024_C1_4)", "221 ICm 7/2025-6"),
        writtenPage(),
        writtenPage("Poučení: odvolání není přípustné."),
        writtenPage(MARK),
      ]),
    ).toEqual({
      pageCount: 7,
      pagesNotFullyRead: ["2-5", "7"],
      parts: [
        {
          page: 1,
          text: "č. j. KSPH 38 INS 1234/2024-B-7\nUSNESENÍ\nSoud rozhodl takto",
        },
        { page: 6, text: "Poučení: odvolání není přípustné." },
      ],
    });
  });

  test("glyph numbers are no text, and leave their page incomplete", () => {
    expect(
      readDocumentPages([
        writtenPage(
          MARK,
          "Soud rozhodl takto:",
          "6RXG\u0003UR]KRGO",
          "\uF053\uF06F\uF075\uF064",
          "Žaloba se zamítá.",
        ),
        writtenPage(MARK, "6RXG\u0003UR]KRGO\u0003WDNWR", "ÒVWDYQtVRXG"),
        writtenPage(
          "\uF0B7",
          "\uF0B7 Seznam\tpohledávek\u00AD",
          "– příloha č. 1",
        ),
      ]),
    ).toEqual({
      pageCount: 3,
      pagesNotFullyRead: ["1-2"],
      parts: [
        {
          page: 1,
          text: `${MARK}\nSoud rozhodl takto:\nŽaloba se zamítá.`,
        },
        {
          page: 3,
          text: "\uF0B7\n\uF0B7 Seznam\tpohledávek\u00AD\n– příloha č. 1",
        },
      ],
    });
  });

  test("a page without all that was filled in on it is named", () => {
    const text = "Name of the debtor and the claim";
    expect(
      readDocumentPages([{ ...writtenPage(text), lacksFilledInText: true }]),
    ).toEqual({
      pageCount: 1,
      pagesNotFullyRead: ["1"],
      parts: [{ page: 1, text }],
    });
  });

  test("a scan with a stamp keeps the stamp's text and is named", () => {
    const stamp = "Krajský soud v Praze\nDošlo: 12.03.2024 10:32";
    const recognised = "Rozpoznaný text naskenované strany. ".repeat(10).trim();
    expect(
      readDocumentPages([
        { ...writtenPage(MARK, stamp), imagePixels: A4_SCAN_PIXELS },
        { ...writtenPage(MARK, recognised), imagePixels: A4_SCAN_PIXELS },
        writtenPage(stamp),
        writtenPage("v. r."),
      ]),
    ).toEqual({
      pageCount: 4,
      pagesNotFullyRead: ["1", "4"],
      parts: [
        { page: 1, text: `${MARK}\n${stamp}` },
        { page: 2, text: `${MARK}\n${recognised}` },
        { page: 3, text: stamp },
        { page: 4, text: "v. r." },
      ],
    });
  });
});

describe("readIsirDocument", () => {
  test("answers carry the whole text once, in order, for one request", async () => {
    await assertProperty(
      "answers carry the whole text once, in order, for one request",
      fc.asyncProperty(
        fc.array(
          fc.record({
            word: fc.constantFrom(
              "Pohledávka věřitele ",
              "𐐷 rozhodnutí soudu ",
            ),
            times: fc.integer({ min: 0, max: 2500 }),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        async (written) => {
          const texts = written.map(({ word, times }) =>
            word.repeat(times).trim(),
          );
          const { requests, ask } = servingPages(
            texts.map((text) => [text, MARK]),
          );
          const read = new Map<number, string>();
          const order: number[] = [];
          let cursor: string | undefined;
          do {
            const answer = await documentAnswer(ask(DOCUMENT_URL, cursor));
            let chars = 0;
            for (const { page, text } of answer.pages) {
              expect(text.isWellFormed()).toBe(true);
              chars += text.length;
              read.set(page, (read.get(page) ?? "") + text);
              order.push(page);
            }
            expect(chars).toBeLessThanOrEqual(ISIR_DOCUMENT_ANSWER_CHARS);
            expect(answer.pageCount).toBe(texts.length);
            expect(answer.pagesNotFullyRead.length > 0).toBe(
              texts.includes(""),
            );
            cursor = answer.nextCursor ?? undefined;
          } while (cursor !== undefined);
          expect([...read]).toEqual(
            texts.flatMap((text, index) =>
              text === "" ? [] : [[index + 1, `${text}\n${MARK}`] as const],
            ),
          );
          expect(order).toEqual(order.toSorted((left, right) => left - right));
          expect(
            requests.filter((url) => url.includes("dokument.PDF")),
          ).toEqual([DOCUMENT_URL]);
        },
      ),
    );
  });

  test("names the filing, for its attachment too", async () => {
    const { ask } = servingPages([["Příloha č. 1 ke zprávě správce"]]);
    expect(await documentAnswer(ask(ATTACHMENT_URL))).toMatchObject({
      documentUrl: ATTACHMENT_URL,
      filing: { number: "B-7", title: "Zpráva insolvenčního správce" },
    });
  });

  test.each([
    { name: "a creditor's claim", id: "63000003" },
    { name: "another proceeding's document", id: "63000009" },
  ])("$name is refused without asking for it", async ({ id }) => {
    const { requests, ask } = servingPages([["Text dokumentu jiného řízení"]]);
    expect(await ask(`${ORIGIN}/isir/doc/dokument.PDF?id=${id}`)).toMatchObject(
      { status: "error", error: { code: "validation_error" } },
    );
    expect(requests).toHaveLength(1);
  });

  test("another document's cursor is refused", async () => {
    const { ask } = servingPages([
      ["a".repeat(ISIR_DOCUMENT_ANSWER_CHARS)],
      ["b".repeat(ISIR_DOCUMENT_ANSWER_CHARS)],
    ]);
    const { nextCursor } = await documentAnswer(ask(DOCUMENT_URL));
    const own = nextCursor ?? panic("The document has a second part");
    for (const cursor of [own, encodePaginationCursor(["other", 1])]) {
      const url = cursor === own ? ATTACHMENT_URL : DOCUMENT_URL;
      expect(await ask(url, cursor)).toMatchObject({
        status: "error",
        error: { hint: "Repeat the lookup without a cursor." },
      });
    }
  });

  test.each([
    {
      read: { status: "deferred", reason: "busy", retryAfterMs: 1 },
      reason: "server_busy",
    },
    {
      read: { status: "failed", stage: "read", isFinal: false },
      reason: "read_interrupted",
    },
  ] as const)(
    "a read that ends as $reason is repeated without paying again",
    async (row) => {
      let tries = 0;
      const { requests, paid, ask } = register(async () => {
        tries += 1;
        return await Promise.resolve(
          tries === 1
            ? row.read
            : {
                status: "read",
                value: [writtenPage("Text celé zprávy správce")],
              },
        );
      });
      expect((await ask(DOCUMENT_URL)).unwrap()).toMatchObject({
        status: "unavailable",
        reason: row.reason,
      });
      expect(await documentAnswer(ask(DOCUMENT_URL))).toMatchObject({
        pageCount: 1,
      });
      expect([requests.length, paid(), tries]).toEqual([2, 2, 2]);
    },
  );

  test("a refused file is not readable, and is asked for anew", async () => {
    const { requests, ask } = register(
      async () =>
        await Promise.resolve({
          status: "failed",
          stage: "scan",
          isFinal: true,
        }),
    );
    for (const expected of [2, 3]) {
      expect((await ask(DOCUMENT_URL)).unwrap()).toMatchObject({
        reason: "document_not_readable",
      });
      expect(requests).toHaveLength(expected);
    }
  });

  test("documents asked for together are read one at a time", async () => {
    let reading = 0;
    let most = 0;
    const { ask } = register(async () => {
      reading += 1;
      most = Math.max(most, reading);
      // Long enough for the other document to reach its own read.
      let looks = 0;
      await waitFor(
        () => {
          looks += 1;
          return looks > 3 ? looks : undefined;
        },
        { description: "the other document to arrive", intervalMs: 1 },
      );
      reading -= 1;
      return { status: "read", value: [writtenPage("Text celé zprávy")] };
    });
    const answers = await Promise.all([
      documentAnswer(ask(DOCUMENT_URL)),
      documentAnswer(ask(ATTACHMENT_URL)),
    ]);
    expect(answers.map(({ documentUrl }) => documentUrl)).toEqual([
      DOCUMENT_URL,
      ATTACHMENT_URL,
    ]);
    expect(most).toBe(1);
  });

  test("a document larger than a read takes says so", async () => {
    const { ask } = register(undefined, new Uint8Array(6 * 1024 * 1024));
    expect((await ask(DOCUMENT_URL)).unwrap()).toMatchObject({
      reason: "too_large",
    });
  });

  test("a document's later parts are read after its docket is forgotten", async () => {
    const { requests, readers } = servingPages([
      ["a".repeat(ISIR_DOCUMENT_ANSWER_CHARS)],
      ["b".repeat(ISIR_DOCUMENT_ANSWER_CHARS)],
    ]);
    const clock = { ms: 0 };
    let states = 0;
    const lookup = createIsirLookup({
      lookupProceeding: async () => {
        states += 1;
        return await Promise.resolve(
          Result.ok({
            fileNumber: "38 INS 1234/2024",
            court: "Krajský soud v Praze",
            courtCode: "KSPH",
            phase: "ongoing",
            stateCode: "KONKURS",
            insolvencyDeclaredOn: "2024-05-09",
            insolvencyEndedOn: null,
            sourceDataAsOf: null,
            source_url: REQUEST.sourceUrl,
          } as const),
        );
      },
      listDocket: async () => await Promise.resolve(panic("No docket asked")),
      readDocument: async (options) => await readIsirDocument(options, readers),
      now: () => clock.ms,
    });
    const run = async (cursor?: string) =>
      (
        await lookup({
          fileNumber: "KSPH 38 INS 1234/2024",
          documentUrl: DOCUMENT_URL,
          cursor,
          permit: REQUEST.permit,
          observer: REQUEST.observer,
        })
      ).unwrap().docket;
    const first = await run();
    const cursor =
      first.status === "document" ? (first.nextCursor ?? undefined) : undefined;
    clock.ms = DOCKET_CACHE_MS + 1;
    expect(await run(cursor)).toMatchObject({
      filing: { number: "B-7" },
      pages: [{ page: 2 }],
      nextCursor: null,
    });
    expect([states, requests.length]).toEqual([1, 2]);
  });

  describe("with the PDF worker", () => {
    // Admission reads the process's real memory, which other suites share.
    beforeEach(() => {
      resetWorkAdmissionForTesting({ readRssBytes: () => 0 });
    });
    afterEach(() => {
      resetWorkAdmissionForTesting();
    });

    test("reads a PDF page by page", async () => {
      const pdf = new PdfFixture();
      for (const text of ["Notice of the trustee's report", MARK]) {
        pdf
          .addPage({ size: "letter" })
          .drawText(text, { x: 50, y: 700, size: 14 });
      }
      const { ask } = register(undefined, pdf.bytes());
      expect(await documentAnswer(ask(DOCUMENT_URL))).toMatchObject({
        pageCount: 2,
        pages: [{ page: 1, text: "Notice of the trustee's report" }],
        pagesNotFullyRead: ["2"],
        nextCursor: null,
      });
    });

    test("reads what was filled into a form", async () => {
      const bytes = pdfObjects([
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] >> >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents 4 0 R /Annots [5 0 R] >>",
        pdfStream("BT /F1 14 Tf 50 700 Td (Name of the debtor) Tj ET"),
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (debtor) /V (Bohdana Testovaci) /P 3 0 R /Rect [50 650 250 674] /AP << /N 6 0 R >> >>",
        pdfStream(
          "BT /F1 14 Tf 2 5 Td (Bohdana Testovaci) Tj ET",
          "/Type /XObject /Subtype /Form /BBox [0 0 200 24] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>",
        ),
      ]);
      const { ask } = register(undefined, bytes);
      expect(await documentAnswer(ask(DOCUMENT_URL))).toMatchObject({
        pages: [{ text: "Name of the debtor\nBohdana Testovaci" }],
        pagesNotFullyRead: [],
      });
    });

    test("counts a page's images, inside nested forms too", async () => {
      const text = "Received by the court";
      const image = deflateSync(Buffer.alloc(1000 * 1000)).toString("latin1");
      const bytes = pdfObjects([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> /XObject << /Form 5 0 R >> >> /Contents 4 0 R >>",
        pdfStream(`/Form Do BT /F1 14 Tf 50 700 Td (${text}) Tj ET`),
        pdfStream(
          "q 1000 0 0 1000 0 0 cm /Image Do Q",
          "/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /XObject << /Image 6 0 R >> >>",
        ),
        pdfStream(
          image,
          "/Type /XObject /Subtype /Image /ColorSpace /DeviceGray /Width 1000 /Height 1000 /BitsPerComponent 8 /Filter /FlateDecode",
        ),
      ]);
      const { ask } = register(undefined, bytes);
      expect(await documentAnswer(ask(DOCUMENT_URL))).toMatchObject({
        pages: [{ text }],
        pagesNotFullyRead: ["1"],
      });
    });

    test("a file that is no PDF is not readable", async () => {
      const { ask } = register(undefined, new TextEncoder().encode("<html>"));
      expect((await ask(DOCUMENT_URL)).unwrap()).toMatchObject({
        reason: "document_not_readable",
      });
    });
  });
});

describe("isIsirDocumentUrl", () => {
  test.each([
    [DOCUMENT_URL, true],
    [
      DOCUMENT_URL.replace("isir.justice.cz", "isir.justice.cz.example.test"),
      false,
    ],
    [DOCUMENT_URL.replace("https", "http"), false],
    [`${DOCUMENT_URL}&x=1`, false],
    [REQUEST.sourceUrl, false],
  ])("%s", (url, isDocument) => {
    expect(isIsirDocumentUrl(url)).toBe(isDocument);
  });
});
