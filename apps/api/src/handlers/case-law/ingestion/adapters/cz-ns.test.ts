import { panic } from "better-result";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  type IngestionResult,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";

import {
  buildCzNsDecision,
  czNsAdapter,
  czNsListingIdentity,
  type CzNsListingRow,
} from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { recaptureDecisionFromListing } from "@/api/handlers/case-law/ingestion/recapture";
import { isReadRefusal } from "@/api/lib/errors/read-outcome";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testFetchState = createTestFetch();

describe("Domino listings distinguish publisher refusal from an empty view", () => {
  afterEach(() => {
    testFetchState.restore();
    mock.restore();
  });

  for (const body of [
    "<html><form><input type='password'></form></html>",
    "{}",
    '{"viewentry":[]}',
    '{"@toplevelentries":"1"}',
    '{"@toplevelentries":',
    "",
  ]) {
    test(`rejects an unreadable page ${JSON.stringify(body)}`, async () => {
      testFetchState.set(
        asFetchMock(mock(asFetchMock(async () => new Response(body)))),
      );
      const page = await czNsAdapter.fetchPage("1", {});
      expect(page.isErr()).toBe(true);
      if (page.isErr()) {
        expect(page.error).toBeInstanceOf(PublisherPageError);
      }
    });
  }

  for (const member of [
    null,
    "invalid",
    { "@unid": 123 },
    { entrydata: [{ text: 42 }] },
  ]) {
    test(`isolates malformed member ${JSON.stringify(member)} from the listing envelope`, async () => {
      testFetchState.set(
        asFetchMock(
          mock(
            asFetchMock(
              async (url: string | URL | Request) =>
                new Response(
                  (url instanceof Request ? url.url : url.toString()).includes(
                    "ReadViewEntries",
                  )
                    ? JSON.stringify({
                        "@toplevelentries": "2",
                        viewentry: [
                          member,
                          {
                            "@unid": "0123456789abcdef0123456789abcdef",
                            entrydata: [
                              {
                                "@name": "znacka",
                                text: { "0": "1 Cdo 1/2026" },
                              },
                            ],
                          },
                        ],
                      })
                    : '<html><body><font face="Times New Roman">Rozhodnutí soudu.</font></body></html>',
                ),
            ),
          ),
        ),
      );
      const page = (await czNsAdapter.fetchPage("1", {})).unwrap();
      expect(page.nextCursor).toBe("3");
      expect(page.itemBuildFailures).toEqual([
        { kind: "listing_invalid", reference: null },
      ]);
      expect(page.decisions).toHaveLength(1);
      expect(page.decisions.at(0)?.sourceDocumentId).toBe(
        "0123456789ABCDEF0123456789ABCDEF",
      );
    });
  }

  test("accepts the publisher's explicit small empty view", async () => {
    testFetchState.set(
      asFetchMock(
        mock(asFetchMock(async () => new Response('{"@toplevelentries":"0"}'))),
      ),
    );
    const page = await czNsAdapter.fetchPage("1", {});
    expect(page.isOk()).toBe(true);
    if (page.isOk()) {
      expect(page.value.decisions).toEqual([]);
      expect(page.value.nextCursor).toBe("1");
    }
  });

  test("holds an empty view that carries Retry-After", async () => {
    let attempts = 0;
    testFetchState.set(
      asFetchMock(async () => {
        attempts++;
        return Response.json(
          { "@toplevelentries": "0" },
          { headers: { "Retry-After": "30" } },
        );
      }),
    );

    const page = await czNsAdapter.fetchPage("1", {});

    expect(page.isErr() && page.error).toMatchObject({
      stopKind: "publisher_refusal",
      cursor: "1",
      retryAfter: "30",
    });
    expect(attempts).toBe(1);
  });
});

describe("decision pages the publisher did not serve", () => {
  afterEach(() => {
    testFetchState.restore();
    mock.restore();
  });

  const UNID = "0123456789abcdef0123456789abcdef";
  const ROW = { unid: UNID, caseNumber: "1 Cdo 1/2026" };
  const PAGE =
    '<html><body><font face="Times New Roman">Rozhodnutí soudu.</font></body></html>';

  test("stored document build serializes detail then print and stops after refusal", async () => {
    const recover = czNsAdapter.buildStoredDocument;
    if (recover === undefined) {
      throw new TypeError("NS recovery required");
    }
    const stored = {
      raw: new TextEncoder().encode(
        encodeSourceRawEnvelope({ listing: JSON.stringify(ROW) }),
      ),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: ROW.caseNumber,
      sourceDocumentId: UNID,
      language: "cs",
      court: "Nejvyšší soud",
      ecli: null,
      decisionDate: null,
      decisionType: null,
      sourceUrl: null,
      documentUrl: null,
      metadata: {},
    } satisfies StoredRawReparseInput;
    for (const refused of [false, true]) {
      const paths: string[] = [];
      let active = 0;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          expect(active).toBe(0);
          active++;
          await Promise.resolve();
          paths.push(url.pathname);
          active--;
          return new Response(PAGE, { status: refused ? 403 : 200 });
        }),
      );
      const outcome = await recover({
        stored,
        reference: ROW.caseNumber,
        signal: AbortSignal.timeout(5000),
      });
      expect(paths).toEqual(
        refused
          ? [`/Judikatura/judikatura_ns.nsf/WebSearch/${UNID}`]
          : [
              `/Judikatura/judikatura_ns.nsf/WebSearch/${UNID}`,
              `/Judikatura/judikatura_ns.nsf/WebPrint/${UNID}`,
            ],
      );
      expect(outcome.type).toBe(refused ? "detail-unavailable" : "built");
    }
    for (const detail of [
      "<tr><td><b><font>Spisová značka:</font></b></td><td><b><font>2 Cdo 2/2026</font></b></td></tr>",
      '<tr><td class="left-part">Spisová značka:</td><td>2 Cdo 2/2026</td></tr>',
    ]) {
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = String(input instanceof Request ? input.url : input);
          return url.includes("WebPrint")
            ? new Response("", { status: 404 })
            : new Response(detail);
        }),
      );
      expect(
        (
          await recover({
            stored,
            reference: ROW.caseNumber,
            signal: AbortSignal.timeout(5000),
          })
        ).type,
      ).toBe("incomplete-locator");
    }
  });

  /** Answers that fail a read without stating that the page is absent. */
  const READ_FAILURES = {
    "a server error": () => new Response("", { status: 500 }),
    "a request timeout": () => {
      throw new DOMException("request deadline", "TimeoutError");
    },
    "an empty 204": () => new Response(null, { status: 204 }),
    "an empty 200 body": () => new Response(""),
  } as const satisfies Record<string, () => Response>;

  /**
   * Serve the listing, detail and print pages, answering every request whose
   * URL contains `failing` with `answer`.
   */
  const serveWith = (failing: string, answer: () => Response) => {
    testFetchState.set(
      asFetchMock(
        mock(
          asFetchMock(async (input: string | URL | Request) => {
            const url = input instanceof Request ? input.url : input.toString();
            if (url.includes(failing)) {
              return await Promise.resolve().then(answer);
            }
            return new Response(
              url.includes("ReadViewEntries")
                ? JSON.stringify({
                    "@toplevelentries": "1",
                    viewentry: [
                      {
                        "@unid": UNID,
                        entrydata: [
                          { "@name": "znacka", text: { "0": ROW.caseNumber } },
                        ],
                      },
                    ],
                  })
                : PAGE,
            );
          }),
        ),
      ),
    );
  };

  for (const [failure, answer] of Object.entries(READ_FAILURES)) {
    test(`a print page answering ${failure} is reported unread, never built without its AST`, async () => {
      serveWith("/WebPrint/", answer);

      const built = await buildCzNsDecision(ROW);

      expect(built).toMatchObject({
        type: "detail-unavailable",
        page: "print",
        read: { type: "unavailable" },
      });
    });
  }

  for (const failure of ["an empty 204", "an empty 200 body"] as const) {
    test(`a detail page answering ${failure} is reported unread`, async () => {
      serveWith("/WebSearch/", READ_FAILURES[failure]);

      const built = await buildCzNsDecision(ROW);

      expect(built).toMatchObject({
        type: "detail-unavailable",
        page: "detail",
        read: { type: "unavailable" },
      });
    });
  }

  test("an interrupted document resumes at its own position without a failure record", async () => {
    const controller = new AbortController();
    serveWith("/WebPrint/", () => {
      const error = new DOMException("Interrupted", "AbortError");
      controller.abort(error);
      throw error;
    });
    const page = (
      await czNsAdapter.fetchPage("1", {}, controller.signal)
    ).unwrap();
    expect(page.nextCursor).toBe("1");
    expect(page.decisions).toEqual([]);
    expect(page.itemBuildFailures).toEqual([]);
    expect(page.unreadItems).toBeUndefined();
  });

  test("the crawl hands an entry whose print read failed to the pipeline unread, listing-only", async () => {
    serveWith("/WebPrint/", READ_FAILURES["a server error"]);

    const page = (await czNsAdapter.fetchPage("1", {})).unwrap();

    expect(page.decisions).toEqual([]);
    expect(page.nextCursor).toBe("2");
    expect(page.itemBuildFailures).toEqual([]);
    expect(page.unreadItems).toHaveLength(1);
    expect(page.unreadItems?.at(0)).toMatchObject({
      listing: { sourceDocumentId: UNID.toUpperCase(), isListingOnly: true },
      outcome: { type: "unavailable" },
    });
  });

  test("a print page the publisher has none of still builds the decision", async () => {
    serveWith("/WebPrint/", () => new Response("", { status: 404 }));

    const built = await buildCzNsDecision(ROW);

    expect(built.type).toBe("built");
  });

  for (const status of [401, 403] as const) {
    test(`a print page answering ${status} is reported as the document refused`, async () => {
      serveWith("/WebPrint/", () => new Response("", { status }));

      const built = await buildCzNsDecision(ROW);

      expect(built).toMatchObject({
        type: "detail-unavailable",
        page: "print",
        read: { type: "refused", status, scope: "document" },
      });
      expect(
        built.type === "detail-unavailable" && isReadRefusal(built.read),
      ).toBe(true);
    });

    test(`a detail page answering ${status} is reported as the document refused`, async () => {
      serveWith("/WebSearch/", () => new Response("", { status }));

      expect(await buildCzNsDecision(ROW)).toMatchObject({
        type: "detail-unavailable",
        page: "detail",
        read: { type: "refused", status, scope: "document" },
      });
    });

    test(`the crawl hands an entry whose detail page answers ${status} to the pipeline unread`, async () => {
      serveWith("/WebSearch/", () => new Response("", { status }));

      const page = (await czNsAdapter.fetchPage("1", {})).unwrap();

      expect(page.decisions).toEqual([]);
      expect(page.nextCursor).toBe("2");
      expect(page.itemBuildFailures).toEqual([]);
      expect(page.unreadItems?.at(0)).toMatchObject({
        listing: { sourceDocumentId: UNID.toUpperCase(), isListingOnly: true },
        outcome: { type: "refused", status, scope: "document" },
      });
    });

    test(`a listing answering ${status} stops the source as a publisher refusal`, async () => {
      serveWith("ReadViewEntries", () => new Response("", { status }));

      const page = await czNsAdapter.fetchPage("1", {});

      expect(page.isErr()).toBe(true);
      expect(
        page.isErr() &&
          page.error instanceof AdapterFetchError &&
          page.error.stopKind,
      ).toBe("publisher_refusal");
    });
  }

  test("a detail page the publisher has none of is reported as absent", async () => {
    serveWith("/WebSearch/", () => new Response("", { status: 404 }));

    expect(await buildCzNsDecision(ROW)).toEqual({
      type: "detail-unavailable",
      page: "detail",
      read: { type: "absent", evidence: "http-404" },
    });
  });
});

describe("the source hash fingerprints every stored part", () => {
  afterEach(() => {
    testFetchState.restore();
    mock.restore();
  });

  const UNID = "fedcba9876543210fedcba9876543210";
  const PAGE =
    '<html><body><font face="Times New Roman">Rozhodnutí soudu.</font></body></html>';

  const built = async (row: CzNsListingRow) => {
    testFetchState.set(
      asFetchMock(
        mock(
          asFetchMock(async () => await Promise.resolve(new Response(PAGE))),
        ),
      ),
    );
    const result = await buildCzNsDecision(row);
    testFetchState.restore();
    mock.restore();
    if (result.type !== "built") {
      throw new TypeError("Expected the served pages to build a decision");
    }
    return result.decision;
  };

  test("the hash is the fingerprint of the detail, print and listing parts", async () => {
    const decision = await built({ unid: UNID, caseNumber: "1 Cdo 1/2026" });
    const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");

    expect(Object.keys(parts ?? {}).toSorted()).toEqual([
      "detail",
      "listing",
      "print",
    ]);
    expect(decision.rawHash).toBe(
      sourceFingerprint({ sourceRaw: decision.sourceRaw ?? "" }),
    );
  });

  test("a docket the publisher adds to the same document moves the hash", async () => {
    const alone = await built({ unid: UNID, caseNumber: "1 Cdo 1/2026" });
    const joined = await built({
      unid: UNID,
      caseNumber: "1 Cdo 1/2026",
      additionalCaseNumbers: ["1 Cdo 2/2026"],
    });

    expect(joined.rawHash).not.toBe(alone.rawHash);
  });

  test("a listing row parked through JSONB keeps the hash", async () => {
    const direct = await built({
      unid: UNID,
      caseNumber: "1 Cdo 1/2026",
      additionalCaseNumbers: ["1 Cdo 2/2026"],
    });
    const reordered = await built({
      additionalCaseNumbers: ["1 Cdo 2/2026"],
      caseNumber: "1 Cdo 1/2026",
      unid: UNID,
    });

    expect(reordered.rawHash).toBe(direct.rawHash);
  });

  test("a replay of the stored payload reproduces the crawl's hash", async () => {
    const decision = await built({ unid: UNID, caseNumber: "1 Cdo 1/2026" });
    const reparse = czNsAdapter.reparseStoredRaw;
    if (reparse === undefined) {
      throw new TypeError("Expected cz-ns to implement stored-raw replay");
    }
    testFetchState.set(
      asFetchMock(
        mock(
          asFetchMock(() => {
            throw new TypeError(
              "Stored-raw replay must not contact the publisher",
            );
          }),
        ),
      ),
    );

    const replayed = await reparse({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: decision.sourceRawContentType ?? null,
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
    } satisfies StoredRawReparseInput);

    expect(replayed.type).toBe("parsed");
    if (replayed.type !== "parsed") {
      return;
    }
    expect(replayed.result.rawHash).toBe(decision.rawHash);
  });
});

describe("the judge a decision is signed by", () => {
  afterEach(() => testFetchState.restore());

  const recordedPrint = async (name: string) =>
    new TextDecoder().decode(
      Bun.gunzipSync(
        await Bun.file(
          new URL(
            `../parsers/__fixtures__/${name}.print.html.gz`,
            import.meta.url,
          ),
        ).bytes(),
      ),
    );

  /** The recorded print's layout around other body paragraphs. */
  const printOf = async (paragraphs: readonly string[]) => {
    const recorded = await recordedPrint("cz-ns-29-odo-231-2002");
    const bodyStart = "<br><p><br>";
    const body = paragraphs
      .map((text) => `<font face="Times New Roman">${text}</font><br>\n<br>\n`)
      .join("");
    return `${recorded.slice(0, recorded.indexOf(bodyStart) + bodyStart.length)}\n${body}</p></body>\n</html>`;
  };

  const metadataOf = async (print: string) => {
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        return await Promise.resolve(
          new Response(
            url.includes("/WebPrint/")
              ? print
              : '<html><body><font face="Times New Roman">Rozhodnutí soudu.</font></body></html>',
          ),
        );
      }),
    );
    const built = await buildCzNsDecision({
      unid: "0123456789abcdef0123456789abcdef",
      caseNumber: "29 Odo 231/2002",
    });
    if (built.type !== "built") {
      return panic(`Expected a built decision, got ${built.type}`);
    }
    return built.decision.metadata;
  };

  // A recusal decision: its reasons name the challenged judge as
  // "předsedy senátu 23 Cdo" long before the judge who decided it signs.
  const RECUSAL_BODY = [
    "24 Nd 229/2024-225",
    "U S N E S E N Í",
    "Nejvyšší soud rozhodl v senátě složeném z předsedy JUDr. Romana Fialy a soudců JUDr. Lubomíra Ptáčka, Ph.D., a JUDr. Davida Vláčila v právní věci oprávněné, o námitce podjatosti soudce Nejvyššího soudu JUDr. Ing. Pavla Horáka, Ph.D., takto:",
    "2. Podáním doručeným Nejvyššímu soudu dne 28. 3. 2024 uplatnila povinná námitku podjatosti soudce JUDr. Ing. Pavla Horáka, Ph.D., předsedy senátu 23 Cdo v předmětném dovolacím řízení.",
    "V Brně dne 30. 4. 2024",
  ];

  test("is the name, without the layout spaces and the signature mark the print prints", async () => {
    expect(
      await metadataOf(await recordedPrint("cz-ns-29-odo-231-2002")),
    ).toMatchObject({ judge: "JUDr. Zdeněk Krčmář" });
  });

  test("is read where the print puts the name and the office on one line", async () => {
    expect(
      await metadataOf(await recordedPrint("cz-ns-22-cdo-4223-2018")),
    ).toMatchObject({ judge: "Mgr. Michal Králík, Ph.D." });
  });

  test.each([
    ["on two lines", ["\tJUDr. Roman Fiala", "\tpředseda senátu"]],
    ["on one line", ["\tJUDr. Roman Fiala\tpředseda senátu"]],
    [
      "on one line with the signature mark",
      ["JUDr. Roman Fiala, v. r. předseda senátu"],
    ],
    [
      "on one line with the signature mark behind the office",
      ["JUDr. Roman Fiala, předseda senátu, v. r."],
    ],
    ["on one line with a colon", ["JUDr. Roman Fiala, předseda senátu:"]],
    [
      "on one line with a dash and the mark in brackets",
      ["JUDr. Roman Fiala - předseda senátu (v. r.)"],
    ],
    [
      "above the docket the print repeats",
      ["JUDr. Roman Fiala", "předseda senátu", "29 Odo 231/2002"],
    ],
    [
      "on one line behind several degrees",
      ["Ing. Doc. JUDr. Roman Fiala předseda senátu"],
    ],
    [
      "on one line with an engineer's degree first",
      ["Ing. JUDr. Roman Fiala předseda senátu"],
    ],
    [
      "below sentences that name other presiding judges",
      [
        "JUDr. Ing. Pavla Horáka, Ph.D., předsedy senátu",
        "JUDr. Ing. Pavla Horáka, Ph.D.,",
        "předsedy senátu 23 Cdo v předmětném dovolacím řízení.",
        "JUDr. Jany Novákové, Ph.D., předsedkyně senátu.",
        "JUDr. Jany Novákové, Ph.D.,",
        "předsedkyně senátu v předmětném dovolacím řízení.",
        "JUDr. Jany Novákové, Ph.D., předsedkyně senátu",
        "23 Cdo v předmětném dovolacím řízení.",
        "JUDr. Jany Novákové, Ph.D.,",
        "předsedkyně senátu 23 Cdo v předmětném dovolacím řízení.",
        "JUDr. Pavel Horák byl jmenován do funkce předsedy senátu",
        "JUDr. Pavel Horák vykonává funkci předseda senátu",
        "V Brně dne 30. 4. 2024",
        "\tJUDr. Roman Fiala",
        "\tpředseda senátu",
      ],
    ],
  ])(
    "is the signer %s, not a judge a sentence names as presiding another senate",
    async (_layout, signature) => {
      expect(
        await metadataOf(await printOf([...RECUSAL_BODY, ...signature])),
      ).toMatchObject({ judge: "JUDr. Roman Fiala" });
    },
  );

  test("is read from a text without line breaks closed without dne", async () => {
    expect(
      await metadataOf(
        await printOf([
          `${RECUSAL_BODY.slice(0, -1).join(" ")} V Brně 13. září  2006 JUDr. Roman Fiala předseda senátu`,
        ]),
      ),
    ).toMatchObject({ judge: "JUDr. Roman Fiala" });
  });

  test.each([
    [
      "the genitive on the name's line",
      ["JUDr. Ing. Pavla Horáka, Ph.D., předsedy senátu"],
    ],
    [
      "the genitive on its own line",
      ["JUDr. Ing. Pavla Horáka, Ph.D.,", "předsedy senátu"],
    ],
    [
      "an office with its senate number",
      ["JUDr. Jany Novákové, Ph.D.,", "předsedkyně senátu 23 Cdo"],
    ],
    [
      "an office the sentence goes on behind",
      ["JUDr. Jany Novákové, Ph.D.,", "předsedkyně senátu v tomto řízení."],
    ],
    [
      "an office at the end of a sentence",
      ["Námitku podjatosti soudkyně JUDr. Jany Novákové, předsedkyně senátu."],
    ],
  ])("is not read from %s", async (_layout, paragraphs) => {
    expect(
      (await metadataOf(await printOf(paragraphs)))["judge"],
    ).toBeUndefined();
  });

  test.each([
    ["the numbered date", "30. 4. 2024 JUDr. Roman Fiala předseda senátu"],
    [
      "the written date, above the copy's certification",
      "30. dubna 2024 JUDr. Roman Fiala předseda senátu Za správnost vyhotovení: soudní kancelář",
    ],
    [
      "a degree before the title",
      "30. 4. 2024 Ing. JUDr. Roman Fiala předseda senátu",
    ],
    [
      "a wide gap before the name",
      `30. 4. 2024${"\u00a0".repeat(40)}JUDr. Roman Fiala${"\u00a0".repeat(40)}předseda senátu`,
    ],
    [
      "the docket repeated below",
      "30. 4. 2024 JUDr. Roman Fiala předseda senátu 29 Odo 231/2002",
    ],
  ])(
    "is read from a text without line breaks with %s",
    async (_layout, closing) => {
      expect(
        await metadataOf(
          await printOf([
            `${RECUSAL_BODY.slice(0, -1).join(" ")} V Brně dne ${closing}`,
          ]),
        ),
      ).toMatchObject({ judge: "JUDr. Roman Fiala" });
    },
  );
});

describe("a row the court lists without its stored identity is recaptured by docket", () => {
  afterEach(() => testFetchState.restore());

  const DOCKET = "29 Odo 231/2002";
  const LISTED_ROW: CzNsListingRow = {
    unid: "D4CD5035BC65D179C1257A4E0066A9A2",
    caseNumber: DOCKET,
  };
  const fixture = async (path: string): Promise<string> =>
    new TextDecoder().decode(
      Bun.gunzipSync(await Bun.file(new URL(path, import.meta.url)).bytes()),
    );
  const pages = async () => ({
    web: await fixture("__fixtures__/cz-ns-29-odo-231-2002.web.html.gz"),
    print: await fixture(
      "../parsers/__fixtures__/cz-ns-29-odo-231-2002.print.html.gz",
    ),
    docket: await fixture("__fixtures__/cz-ns-docket-29-odo-231-2002.html.gz"),
  });
  type Pages = Awaited<ReturnType<typeof pages>>;

  /** The recorded publisher: the docket search, the detail and the print page. */
  const servePublisher = async (): Promise<Pages> => {
    const served = await pages();
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.includes("WebSearch1")) {
          return await Promise.resolve(new Response(served.docket));
        }
        return await Promise.resolve(
          new Response(url.includes("/WebPrint/") ? served.print : served.web),
        );
      }),
    );
    return served;
  };

  const recapture = czNsAdapter.reconciliation.recapture;

  /** The decision a crawl of the listed row stores. */
  const crawled = async (): Promise<IngestionResult> => {
    const built = await buildCzNsDecision(LISTED_ROW);
    if (built.type !== "built") {
      throw new TypeError("Expected the recorded pages to build a decision");
    }
    return built.decision;
  };

  /** A row stored the old way: both pages, under the old media type. */
  const legacyRow = (
    decision: IngestionResult,
    served: Pages,
    overrides: Partial<StoredRawReparseInput>,
  ): StoredRawReparseInput => ({
    raw: new TextEncoder().encode(
      JSON.stringify({ webHtml: served.web, printHtml: served.print }),
    ),
    contentType: "text/html",
    caseNumber: decision.caseNumber,
    sourceDocumentId: decision.sourceDocumentId ?? null,
    language: decision.language,
    court: decision.court,
    ecli: decision.ecli ?? null,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    documentUrl: decision.documentUrl ?? null,
    metadata: {},
    ...overrides,
  });

  test("the docket search lists the decision's own row", async () => {
    await servePublisher();

    const listed = await recapture.listLookup({ slice: DOCKET, page: 0 });

    expect(listed.items.map(({ payload }) => payload)).toEqual([LISTED_ROW]);
  });

  for (const [name, overrides] of [
    [
      "stored without its universal id anywhere",
      { sourceDocumentId: null, sourceUrl: null, documentUrl: null },
    ],
    [
      "stored with a malformed docket list",
      { metadata: { additionalCaseNumbers: DOCKET } },
    ],
  ] as const) {
    test(`a row ${name} replays to the crawled decision once recaptured`, async () => {
      const served = await servePublisher();
      const decision = await crawled();
      const stored = legacyRow(decision, served, overrides);

      expect(await czNsAdapter.reparseStoredRaw?.(stored)).toMatchObject({
        type: "rejected",
        rejection: "incomplete-metadata",
      });
      const outcome = await recaptureDecisionFromListing({
        adapter: czNsAdapter,
        stored,
      });

      expect(outcome).toMatchObject({ type: "recaptured", lookup: DOCKET });
      expect(outcome.type === "recaptured" ? outcome.result : null).toEqual(
        decision,
      );
    });
  }

  test("a row holding another universal id is not the listed one", async () => {
    const served = await servePublisher();
    const decision = await crawled();

    expect(
      await recaptureDecisionFromListing({
        adapter: czNsAdapter,
        stored: legacyRow(decision, served, {
          sourceDocumentId: "0123456789abcdef0123456789abcdef",
        }),
      }),
    ).toEqual({ type: "not-listed", lookup: DOCKET });
  });

  test("a row without its id column is still the document its URLs name", async () => {
    const served = await servePublisher();
    const decision = await crawled();
    const other = "0123456789abcdef0123456789abcdef";
    const urlOf = (url: string | undefined) =>
      (url ?? "").replace(LISTED_ROW.unid, () => other);
    const elsewhere = legacyRow(decision, served, {
      sourceDocumentId: null,
      sourceUrl: urlOf(decision.sourceUrl),
      documentUrl: urlOf(decision.documentUrl),
    });
    expect(elsewhere.sourceUrl).toContain(other);

    // The docket matches, but the row's URLs name another document.
    expect(
      await recaptureDecisionFromListing({
        adapter: czNsAdapter,
        stored: elsewhere,
      }),
    ).toEqual({ type: "not-listed", lookup: DOCKET });
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: LISTED_ROW,
        stored: elsewhere,
      }),
    ).toMatchObject({ type: "identity-mismatch" });
    // A row whose column and URLs disagree names no single document.
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: LISTED_ROW,
        stored: { ...elsewhere, sourceDocumentId: LISTED_ROW.unid },
      }),
    ).toMatchObject({ type: "identity-mismatch" });
  });

  test("a row spelling its id in another case is reported, not rebuilt", async () => {
    const served = await servePublisher();
    const decision = await crawled();

    expect(
      recapture.recaptureStoredRaw({
        listingPayload: LISTED_ROW,
        stored: legacyRow(decision, served, {
          sourceDocumentId: LISTED_ROW.unid.toLowerCase(),
        }),
      }),
    ).toMatchObject({
      type: "identity-mismatch",
      detail: expect.stringContaining("canonical uppercase spelling"),
    });
  });

  test("a row naming no id anywhere is found by its docket alone", async () => {
    const served = await servePublisher();
    const decision = await crawled();

    const outcome = await recaptureDecisionFromListing({
      adapter: czNsAdapter,
      stored: legacyRow(decision, served, {
        sourceDocumentId: null,
        sourceUrl: null,
        documentUrl: null,
      }),
    });

    expect(outcome).toMatchObject({ type: "recaptured", lookup: DOCKET });
  });

  test("a listing row stating another docket is reported, not merged", async () => {
    const served = await servePublisher();
    const decision = await crawled();

    expect(
      recapture.recaptureStoredRaw({
        listingPayload: { unid: LISTED_ROW.unid, caseNumber: "30 Cdo 1/2020" },
        stored: legacyRow(decision, served, { sourceDocumentId: null }),
      }),
    ).toMatchObject({ type: "identity-mismatch" });
  });

  test("an enveloped row replays from its own listing row, columns or not", async () => {
    await servePublisher();
    const decision = await crawled();

    const replayed = await czNsAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: decision.sourceRawContentType ?? null,
      caseNumber: decision.caseNumber,
      sourceDocumentId: null,
      language: decision.language,
      court: decision.court,
      ecli: decision.ecli ?? null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
      metadata: {},
    });

    const expectedId = decision.sourceDocumentId ?? "";
    expect(replayed).toEqual({
      type: "parsed",
      result: decision,
      adoptedSourceDocumentId: expectedId,
    });
  });

  test("random mixed-case 32-hex ids canonicalize to uppercase across crawl, listing identity, and replay while fetches keep publisher spelling", async () => {
    const served = await servePublisher();
    const decision = await crawled();
    const baseHex = LISTED_ROW.unid.toLowerCase();
    // Deterministic PRNG over 12 mixed-case spellings of all 32 characters.
    let state = 1_592_594_996;
    const nextBit = (): boolean => {
      state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
      return state % 2 === 1;
    };
    const canonical = LISTED_ROW.unid.toUpperCase();

    for (let trial = 0; trial < 12; trial += 1) {
      const mixed = baseHex
        .split("")
        .map((ch) => (nextBit() ? ch.toUpperCase() : ch))
        .join("");
      const fetchedUrls: string[] = [];
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : input.toString();
          fetchedUrls.push(url);
          return await Promise.resolve(
            new Response(
              url.includes("/WebPrint/") ? served.print : served.web,
            ),
          );
        }),
      );
      expect(
        czNsListingIdentity({ unid: mixed, caseNumber: LISTED_ROW.caseNumber }),
      ).toEqual({ type: "document", sourceDocumentId: canonical });

      const built = await buildCzNsDecision({
        unid: mixed,
        caseNumber: LISTED_ROW.caseNumber,
      });
      expect(built.type).toBe("built");
      if (built.type !== "built") {
        throw new TypeError("Expected built decision");
      }
      expect(built.decision.sourceDocumentId).toBe(canonical);
      expect(
        fetchedUrls.some((url) => url.includes(`/WebSearch/${mixed}?`)),
      ).toBe(true);
      expect(
        fetchedUrls.some((url) => url.includes(`/WebPrint/${mixed}?`)),
      ).toBe(true);

      const mixedUrl = (url: string | undefined) =>
        (url ?? "").replace(LISTED_ROW.unid, () => mixed);
      const replayed = await czNsAdapter.reparseStoredRaw?.(
        legacyRow(decision, served, {
          sourceDocumentId: null,
          sourceUrl: mixedUrl(decision.sourceUrl),
          documentUrl: mixedUrl(decision.documentUrl),
        }),
      );
      expect(replayed).toMatchObject({
        type: "parsed",
        adoptedSourceDocumentId: canonical,
        result: { sourceDocumentId: canonical },
      });
    }
  });

  test("a stored id column in non-canonical spelling is refused as identity-mismatch", async () => {
    const served = await servePublisher();
    const decision = await crawled();
    const nonCanonical = LISTED_ROW.unid.toLowerCase();

    const replayed = await czNsAdapter.reparseStoredRaw?.(
      legacyRow(decision, served, {
        sourceDocumentId: nonCanonical,
      }),
    );

    expect(replayed).toMatchObject({
      type: "rejected",
      rejection: "identity-mismatch",
    });
  });

  test("a legacy row with a lowercase id in its stored URL adopts the crawl's uppercase spelling", async () => {
    const served = await servePublisher();
    const decision = await crawled();
    const lowerUnid = LISTED_ROW.unid.toLowerCase();
    const lowerUrl = (url: string | undefined) =>
      (url ?? "").replace(LISTED_ROW.unid, () => lowerUnid);

    const replayed = await czNsAdapter.reparseStoredRaw?.(
      legacyRow(decision, served, {
        sourceDocumentId: null,
        sourceUrl: lowerUrl(decision.sourceUrl),
        documentUrl: lowerUrl(decision.documentUrl),
      }),
    );

    expect(replayed).toMatchObject({
      type: "parsed",
      adoptedSourceDocumentId: LISTED_ROW.unid.toUpperCase(),
      result: { sourceDocumentId: LISTED_ROW.unid.toUpperCase() },
    });
  });

  test("a legacy row with an empty id column adopts the id from its stored URLs", async () => {
    const served = await servePublisher();
    const decision = await crawled();
    const withId = legacyRow(decision, served, {});
    const withoutId = legacyRow(decision, served, { sourceDocumentId: null });

    const fromColumn = await czNsAdapter.reparseStoredRaw?.(withId);
    const fromUrl = await czNsAdapter.reparseStoredRaw?.(withoutId);

    if (fromColumn?.type !== "parsed") {
      throw new TypeError("Expected legacy row with id to parse");
    }
    expect("adoptedSourceDocumentId" in fromColumn).toBe(false);
    expect(fromUrl).toEqual({
      ...fromColumn,
      adoptedSourceDocumentId: LISTED_ROW.unid,
    });
  });

  test("a legacy row naming two different ids is refused as an identity mismatch", async () => {
    const served = await servePublisher();
    const decision = await crawled();
    const other = "0123456789abcdef0123456789abcdef";
    const otherUrl = (decision.sourceUrl ?? "").replace(
      LISTED_ROW.unid,
      () => other,
    );

    expect(
      await czNsAdapter.reparseStoredRaw?.(
        legacyRow(decision, served, {
          sourceDocumentId: null,
          sourceUrl: decision.sourceUrl ?? null,
          documentUrl: otherUrl,
        }),
      ),
    ).toMatchObject({
      type: "rejected",
      rejection: "identity-mismatch",
    });

    expect(
      await czNsAdapter.reparseStoredRaw?.(
        legacyRow(decision, served, {
          sourceDocumentId: LISTED_ROW.unid,
          sourceUrl: otherUrl,
          documentUrl: otherUrl,
        }),
      ),
    ).toMatchObject({
      type: "rejected",
      rejection: "identity-mismatch",
    });

    // Enveloped null-id row whose URL names another document is also refused.
    expect(
      await czNsAdapter.reparseStoredRaw?.({
        raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
        contentType: decision.sourceRawContentType ?? null,
        caseNumber: decision.caseNumber,
        sourceDocumentId: null,
        language: decision.language,
        court: decision.court,
        ecli: decision.ecli ?? null,
        decisionDate: decision.decisionDate ?? null,
        decisionType: decision.decisionType ?? null,
        sourceUrl: otherUrl,
        documentUrl: decision.documentUrl ?? null,
        metadata: {},
      }),
    ).toMatchObject({
      type: "rejected",
      rejection: "identity-mismatch",
    });
  });

  test("a legacy row naming no id anywhere is refused as incomplete metadata", async () => {
    const served = await servePublisher();
    const decision = await crawled();

    expect(
      await czNsAdapter.reparseStoredRaw?.(
        legacyRow(decision, served, {
          sourceDocumentId: null,
          sourceUrl: null,
          documentUrl: null,
        }),
      ),
    ).toEqual({
      type: "rejected",
      rejection: "incomplete-metadata",
      detail: "missing source document id",
    });
  });
});
