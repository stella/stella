import { panic, Result } from "better-result";
/**
 * What the row keeps from the Cellar branch notice, and the two query shapes
 * that reach it.
 *
 * Driven from the committed captures of one decision in two languages. That
 * pairing is the point: a row is one expression, and the tests below are what
 * hold the notice to being read per expression rather than per work.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { Param, SQL } from "drizzle-orm";

import {
  CASE_LAW_WORK_EXPRESSIONS_METADATA_KEY,
  caseLawSourceLanguagesOf,
} from "@stll/api-contract/case-law-source-languages";
import { readPublisherCooldown } from "@stll/case-law-adapters/publisher-policy";
import { PublisherRateLimitRefusalError } from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { withDocumentStageWindow } from "@stll/case-law-ingestion-core/document-stage-observation";
import type {
  IngestionResult,
  StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";
import { parseFormexBibliography } from "@stll/case-law-parsers/eu-ecj-formex-bibliography";
import { parseEcjNotice } from "@stll/case-law-parsers/eu-ecj-notice";
import { ZipArchive } from "@stll/docx-core/zip";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import type { Element } from "@stll/html/nodes";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DocumentStageObservation } from "@stll/legal-atlas/document-fetch-diagnostics";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
} from "@/api/db/schema";
import {
  buildDecision,
  buildListingQuery,
  ecjRawParts,
  euEcjAdapter,
  readDecisionsByCelex,
  readEcjFormexArchive,
  readNotice,
  refreshEcjStoredFormex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import type { EcjSparqlBinding } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { protectEcjFormexParts } from "@/api/handlers/case-law/ingestion/eu-completion-protection";
import { resolveExistingDecisionPolicy } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId } from "@/api/lib/branded-types";
import { splitStoredDecisionTextMetadata } from "@/api/lib/case-law/decision-text";
import {
  NOTICE_MODIFIED_AT_METADATA_KEY,
  type NoticeDate,
} from "@/api/lib/case-law/notice-modified-at";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { caseLawProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";
import {
  partialObservationFromMetadata,
  sanitizeResult,
} from "@/api/lib/legal-search/ingestion-normalization";
import { isRecord } from "@/api/lib/type-guards";
import {
  CASE_LAW_FINGERPRINT_VARIANTS,
  euEcjFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { publisherRefusalFixture } from "@/api/tests/helpers/publisher-read";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import { resetPublisherGateFixtures } from "./publisher-request-gate";

const testFetchState = createTestFetch();

const CELEX = "62022CJ0128";
const EXPRESSION = "cc021804-9350-11ee-8aa6-01aa75ed71a1.0011";

const gunzipText = async (url: URL): Promise<string> =>
  new TextDecoder().decode(Bun.gunzipSync(await Bun.file(url).bytes()));

const noticeEn = await gunzipText(
  new URL("__fixtures__/eu-ecj-notice-en.xml.gz", import.meta.url),
);
const noticeEl = await gunzipText(
  new URL("__fixtures__/eu-ecj-notice-el.xml.gz", import.meta.url),
);
const documentEn = await gunzipText(
  new URL(
    `../parsers/__fixtures__/eu-ecj/${CELEX}.en.html.gz`,
    import.meta.url,
  ),
);
const formexEn = await gunzipText(
  new URL(
    `../parsers/__fixtures__/eu-ecj/${CELEX}.en.fmx.xml.gz`,
    import.meta.url,
  ),
);

const formexOriginalZip = await Bun.file(
  new URL("__fixtures__/eu-ecj-62022CJ0128.en.formex.zip", import.meta.url),
).arrayBuffer();

const binding = {
  ecli: { type: "literal", value: "ECLI:EU:C:2023:951" },
  date: { type: "literal", value: "2023-12-05" },
  celex: { type: "literal", value: CELEX },
  type: {
    type: "uri",
    value: "http://publications.europa.eu/ontology/cdm#judgement",
  },
  language: {
    type: "uri",
    value: "http://publications.europa.eu/resource/authority/language/ENG",
  },
  manifestation: {
    type: "uri",
    value: `http://publications.europa.eu/resource/cellar/${EXPRESSION}.05`,
  },
} as const satisfies EcjSparqlBinding;

const reparse = euEcjAdapter.reparseStoredRaw;
if (!reparse) {
  throw new TypeError("Expected eu-ecj to implement reparseStoredRaw");
}

const storedFrom = (
  raw: string,
  overrides: Partial<StoredRawReparseInput> = {},
): StoredRawReparseInput => ({
  raw: new TextEncoder().encode(raw),
  contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  caseNumber: "C-128/22",
  sourceDocumentId: `${CELEX}:en`,
  language: "en",
  court: "",
  ecli: binding.ecli.value,
  decisionDate: binding.date.value,
  decisionType: "judgment",
  sourceUrl: `https://eur-lex.europa.eu/legal-content/EN/ALL/?uri=CELEX:${CELEX}`,
  documentUrl: `https://publications.europa.eu/resource/cellar/${EXPRESSION}.05`,
  metadata: { celex: CELEX },
  ...overrides,
});

const storedEnvelope = (notice: string | undefined): string =>
  encodeSourceRawEnvelope(
    ecjRawParts({
      binding: { ...binding },
      html: documentEn,
      notice,
      formex: formexEn,
    }),
  );

const decisionFrom = async (notice: string | undefined) => {
  const outcome = await reparse(storedFrom(storedEnvelope(notice)));
  if (outcome.type !== "parsed") {
    throw new TypeError(`Expected parsed, got ${outcome.type}`);
  }
  return outcome.result;
};

describe("notice publication outcomes", () => {
  const originalSleep = Bun.sleep;
  beforeEach(() => {
    resetPublisherGateFixtures();
    Bun.sleep = async () => {};
  });
  afterEach(() => {
    setSystemTime();
    testFetchState.restore();
    Bun.sleep = originalSleep;
  });

  test("an unavailable notice page keeps the main text and marks the notice pending", async () => {
    let noticeRequests = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        if (
          (input instanceof Request ? input.url : String(input)).includes(
            "/resource/celex/",
          )
        ) {
          noticeRequests += 1;
          return noticeRequests === 1
            ? new Response("<html><body></body></html>", {
                headers: { "Content-Type": "text/html" },
              })
            : new Response(null, { status: 404 });
        }
        return new Response(documentEn, {
          headers: { "Content-Type": "application/xhtml+xml" },
        });
      }),
    );

    const initial = await buildDecision(binding, AbortSignal.timeout(5000));
    expect(initial?.observationDetail).toBe("secondary-pending");
    const retried = await buildDecision(binding, AbortSignal.timeout(5000));
    expect(noticeRequests).toBe(2);
    expect(retried?.fulltext?.length).toBeGreaterThan(100);
    expect(initial?.fulltext).toBe(retried?.fulltext);
    expect(retried?.judges).toBeUndefined();
  });
  const readNoticeStatus = async (status: number) =>
    readNotice({
      celex: CELEX,
      languageUri: binding.language.value,
      signal: AbortSignal.timeout(1000),
      fetch: async () =>
        new Response(status === 200 ? noticeEn : null, { status }),
    });

  test("a notice container without a work and expression is not a served branch", async () => {
    const read = await readNotice({
      celex: CELEX,
      languageUri: binding.language.value,
      signal: AbortSignal.timeout(1000),
      fetch: async () =>
        new Response("<NOTICE/>", {
          headers: { "Content-Type": "application/xml" },
        }),
    });
    expect(read.status).toBe("error");
    if (read.status === "error") {
      expect(read.error).toMatchObject({
        reason: "invalid-shape",
        classification: "unusable",
        refusalScope: "part",
      });
    }
  });

  for (const status of [404, 410] as const) {
    test(`HTTP ${status} states the notice is not published`, async () => {
      expect((await readNoticeStatus(status)).unwrap()).toEqual({
        type: "not-published",
        status,
      });
    });
  }

  for (const status of [408, 429, 500, 502, 503, 504]) {
    test(`HTTP ${status} propagates a notice read failure`, async () => {
      const result = await readNoticeStatus(status);
      expect(Result.isError(result)).toBe(true);
      if (!Result.isError(result)) {
        throw new TypeError("Expected a notice read failure");
      }
      expect(result.error).toBeInstanceOf(AdapterFetchError);
      expect(result.error.message).toContain(`Cellar notice HTTP ${status}`);
    });
  }

  test.each([400, 401, 403, 405, 422])(
    "HTTP %s makes the notice's disposition explicit",
    async (status) => {
      const startedAt = new Date("2023-12-12T12:00:00Z");
      setSystemTime(startedAt);
      const read = await readNoticeStatus(status);
      if (status === 401 || status === 403) {
        expect(read.isErr() ? read.error : undefined).toBeInstanceOf(
          PublisherRateLimitRefusalError,
        );
        expect(read.isErr() ? read.error : undefined).toMatchObject({
          status,
          stopKind: "publisher_refusal",
        });
        expect(await readPublisherCooldown("cellar-eu")).toBeGreaterThan(
          startedAt.getTime(),
        );
      } else {
        expect(read.unwrap()).toEqual({ type: "refused", status });
      }
    },
  );

  test.each([400, 401, 403, 405, 422])(
    "an unavailable notice %s retains the row and a later publication changes its hash",
    async (status) => {
      const pending = status === 401 || status === 403;
      let noticeStatus: number = status;
      let noticeRequests = 0;
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input);
            if (url.includes("/resource/celex/")) {
              noticeRequests++;
              return new Response(noticeStatus === 200 ? noticeEn : null, {
                status: noticeStatus,
              });
            }
            if (new Headers(init?.headers).get("Accept")?.includes("fmx4")) {
              return new Response(formexEn, {
                headers: { "Content-Type": "application/xml" },
              });
            }
            return new Response(documentEn, {
              headers: { "Content-Type": "application/xhtml+xml" },
            });
          },
        ),
      );
      const startedAt = new Date("2023-12-12T12:00:00Z");
      setSystemTime(startedAt);
      const refused = await buildDecision(binding, AbortSignal.timeout(5000));
      expect(refused?.fulltext?.length).toBeGreaterThan(100);
      expect(refused?.judges).toBeUndefined();
      expect(
        decodeSourceRawEnvelope(refused?.sourceRaw ?? "")?.["notice-state"],
      ).toBe(pending ? "notice:pending" : `notice:refused:${status}`);
      const unread = {
        type: "unread",
        reason: pending ? "pending" : "refused",
      };
      expect(refused?.metadata).toHaveProperty(
        NOTICE_MODIFIED_AT_METADATA_KEY,
        unread,
      );
      expect(noticeRequests).toBe(1);
      if (pending) {
        expect(refused?.metadata["readOutcome"]).toMatchObject({
          type: "unavailable",
          scope: "part",
          cause: { kind: "status", status },
        });
        expect(await readPublisherCooldown("cellar-eu")).toBeGreaterThan(
          startedAt.getTime(),
        );
        resetPublisherGateFixtures();
      }
      noticeStatus = 404;
      const absent = await buildDecision(binding, AbortSignal.timeout(5000));
      expect(refused?.rawHash).not.toBe(absent?.rawHash);
      expect(absent?.metadata).toHaveProperty(NOTICE_MODIFIED_AT_METADATA_KEY, {
        type: "unread",
        reason: "absent",
      });
      noticeStatus = 200;
      const present = await buildDecision(binding, AbortSignal.timeout(5000));
      expect(present?.rawHash).not.toBe(refused?.rawHash);
      expect(present?.judges?.length).toBeGreaterThan(0);
      if (!refused) {
        throw new TypeError("Expected a refused-notice decision");
      }
      const replayed = await reparse(storedFrom(refused.sourceRaw ?? ""));
      expect(replayed.type).toBe("parsed");
      if (replayed.type === "parsed") {
        expect(replayed.result.rawHash).toBe(refused.rawHash);
        expect(replayed.result.metadata).toHaveProperty(
          NOTICE_MODIFIED_AT_METADATA_KEY,
          unread,
        );
        expect(replayed.result.observationDetail).toBe(
          pending ? "secondary-pending" : "secondary-refused",
        );
      }
    },
  );

  test.each([400, 401, 403, 404, 410, 408, 429, 500, 503])(
    "Formex HTTP %s retains the stated outcome and later Formex changes the hash",
    async (status) => {
      let formexStatus: number = status;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("/resource/celex/")) {
            return new Response(noticeEn, {
              headers: { "Content-Type": "application/xml" },
            });
          }
          if (url.endsWith("/DOC_1")) {
            return new Response(formexStatus === 200 ? formexEn : null, {
              status: formexStatus,
              headers: { "Content-Type": "application/xml" },
            });
          }
          return new Response(documentEn, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }),
      );
      const startedAt = new Date("2023-12-12T12:00:00Z");
      setSystemTime(startedAt);
      const incomplete = await buildDecision(
        binding,
        AbortSignal.timeout(5000),
      );
      expect(incomplete?.metadata["formexCelex"]).toBeUndefined();
      const incompleteParts = decodeSourceRawEnvelope(
        incomplete?.sourceRaw ?? "",
      );
      if ([401, 403, 408, 429, 500, 503].includes(status)) {
        expect(incompleteParts?.["formex-state"]).toBe("formex:pending");
        expect(incomplete?.observationDetail).toBe("secondary-pending");
        expect(incomplete?.metadata["readOutcome"]).toMatchObject({
          type: "unavailable",
          scope: "part",
          cause: { kind: "status", status },
        });
        if (status === 401 || status === 403 || status === 429) {
          expect(await readPublisherCooldown("cellar-eu")).toBeGreaterThan(
            startedAt.getTime(),
          );
          resetPublisherGateFixtures();
        }
      } else {
        expect(incompleteParts?.["formex-state"]).toBe(
          status === 400 ? "formex:refused:400" : "formex:gone",
        );
      }
      formexStatus = 200;
      const complete = await buildDecision(binding, AbortSignal.timeout(5000));
      expect(complete?.fulltext).toBe(incomplete?.fulltext);
      expect(complete?.metadata["formexCelex"]).toBeDefined();
      expect(complete?.rawHash).not.toBe(incomplete?.rawHash);
      if (!incomplete) {
        throw new TypeError("Expected an incomplete Formex decision");
      }
      const replayed = await reparse(storedFrom(incomplete.sourceRaw ?? ""));
      expect(replayed.type).toBe("parsed");
      if (replayed.type === "parsed") {
        expect(replayed.result.rawHash).toBe(incomplete.rawHash);
        expect(replayed.result.observationDetail).toBe(
          incomplete.observationDetail,
        );
      }
      const repeated = await buildDecision(binding, AbortSignal.timeout(5000));
      expect(repeated?.rawHash).toBe(complete?.rawHash);
      formexStatus = 404;
      const gone = await buildDecision(binding, AbortSignal.timeout(5000));
      if (![404, 410].includes(status)) {
        expect(gone?.rawHash).not.toBe(incomplete.rawHash);
      }
    },
  );

  test.each(
    [
      { part: "notice", status: 401 },
      { part: "notice", status: 403 },
      { part: "notice", status: 429 },
      { part: "formex", status: 401 },
      { part: "formex", status: 403 },
      { part: "formex", status: 429 },
    ].flatMap((fault) =>
      (["crawl", "CELEX lookup"] as const).map((walk) => ({ ...fault, walk })),
    ),
  )(
    "$walk keeps a decision pending after HTTP $status on its $part and stops its suffix",
    async ({ part, status, walk }) => {
      const second = {
        ...binding,
        language: {
          ...binding.language,
          value: binding.language.value.replace("ENG", "FRA"),
        },
        manifestation: {
          ...binding.manifestation,
          value: binding.manifestation.value.replace(".05", ".06"),
        },
      };
      const requests: string[] = [];
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("sparql")) {
            requests.push("listing");
            return Response.json({ results: { bindings: [binding, second] } });
          }
          if (url.includes("/resource/celex/")) {
            requests.push("notice");
            return part === "notice"
              ? new Response(null, { status, headers: { "Retry-After": "60" } })
              : new Response(noticeEn, {
                  headers: { "Content-Type": "application/xml" },
                });
          }
          if (url.endsWith("/DOC_1")) {
            requests.push("formex");
            return new Response(null, {
              status,
              headers: { "Retry-After": "60" },
            });
          }
          requests.push("document");
          return new Response(documentEn, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }),
      );
      const now = Temporal.Now.instant().epochMilliseconds;
      const cursor = binding.date.value.slice(0, 10);
      const page =
        walk === "crawl"
          ? (await euEcjAdapter.fetchPage(cursor, {})).unwrap()
          : undefined;
      const decisions =
        page?.decisions ??
        (await readDecisionsByCelex({
          celexNumbers: [CELEX],
          signal: new AbortController().signal,
        }));
      const decision = decisions.at(0);
      expect(decisions).toHaveLength(1);
      if (page !== undefined) {
        expect(page.publisherRequest).toBe(PUBLISHER_REQUEST.ANSWERED);
        expect(page.nextCursor).toContain(cursor);
        expect(page.nextCursor).not.toBe(cursor);
      }
      expect(decision?.sourceDocumentId).toBe(`${CELEX}:en`);
      expect(decision?.observationDetail).toBe("secondary-pending");
      expect(decision?.metadata["readOutcome"]).toMatchObject({
        type: "unavailable",
        scope: "part",
        cause: { kind: "status", status },
      });
      expect(await readPublisherCooldown("cellar-eu")).toBeGreaterThanOrEqual(
        now + 60_000,
      );
      expect(requests).toEqual([
        "listing",
        "document",
        "notice",
        ...(part === "formex" ? ["formex"] : []),
      ]);
    },
  );

  test.each(["crawl", "crawl from recent window", "CELEX lookup"] as const)(
    "%s stops after a live notice refusal even when its manifestation assembles no decision",
    async (walk) => {
      const fallback = {
        ...binding,
        manifestation: {
          ...binding.manifestation,
          value: binding.manifestation.value.replace(".05", ".06"),
        },
      };
      const next = {
        ...fallback,
        language: {
          ...binding.language,
          value: binding.language.value.replace("ENG", "FRA"),
        },
      };
      const requested: string[] = [];
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("sparql")) {
            requested.push("listing");
            return Response.json({
              results: { bindings: [binding, fallback, next] },
            });
          }
          if (url.includes("/resource/celex/")) {
            requested.push("notice");
            return new Response(null, {
              status: 403,
              headers: { "Retry-After": "60" },
            });
          }
          requested.push("manifestation");
          return new Response(
            `<html><body><!--${" ".repeat(150)}--></body></html>`,
            {
              headers: { "Content-Type": "application/xhtml+xml" },
            },
          );
        }),
      );
      const cursor = binding.date.value.slice(0, 10);
      if (walk === "crawl from recent window") {
        // The recent window starts seven days before this fixture clock.
        setSystemTime(new Date("2023-12-12T12:00:00Z"));
      }
      const page =
        walk === "CELEX lookup"
          ? undefined
          : (
              await euEcjAdapter.fetchPage(walk === "crawl" ? cursor : null, {})
            ).unwrap();
      const decisions =
        page?.decisions ??
        (await readDecisionsByCelex({
          celexNumbers: [CELEX],
          signal: new AbortController().signal,
        }));
      expect(decisions).toEqual([]);
      if (page !== undefined) {
        expect(page.nextCursor).toContain(cursor);
        expect(page.nextCursor).not.toBe(cursor);
        expect(page.unreadItems).toMatchObject([
          {
            listing: { sourceDocumentId: `${CELEX}:en`, isListingOnly: true },
            outcome: {
              type: "deferred-part",
              cause: { kind: "status", status: 403 },
            },
          },
        ]);
      }
      expect(requested).toEqual(["listing", "manifestation", "notice"]);
      expect(await readPublisherCooldown("cellar-eu")).not.toBeNull();
    },
  );

  test.each([
    {
      name: "HTML instead of XML",
      body: '<html><script src="/_Incapsula_Resource"></script></html>',
      headers: new Headers({ "Content-Type": "application/xml" }),
    },
    {
      name: "HTML instead of ZIP",
      body: '<html><script src="/_Incapsula_Resource"></script></html>',
      headers: new Headers({ "Content-Type": "application/zip" }),
    },
    {
      name: "challenge header without a body",
      body: null,
      headers: new Headers({
        "Content-Type": "application/xml",
        "cf-mitigated": "challenge",
      }),
    },
  ])(
    "ends the live crawl on a Formex refusal for $name",
    async ({ body, headers }) => {
      let formexRequests = 0;
      let documentRequests = 0;
      const second = {
        ...binding,
        celex: { ...binding.celex, value: "62022CJ0129" },
        ecli: { ...binding.ecli, value: "ECLI:EU:C:2024:200" },
      };
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("sparql")) {
            return Response.json({ results: { bindings: [binding, second] } });
          }
          if (url.includes("/resource/celex/")) {
            return new Response(noticeEn, {
              headers: { "Content-Type": "application/xml" },
            });
          }
          if (url.endsWith("/DOC_1")) {
            formexRequests += 1;
            const refusalHeaders = new Headers(headers);
            refusalHeaders.set("Retry-After", "259200");
            return new Response(body, { status: 200, headers: refusalHeaders });
          }
          documentRequests += 1;
          return new Response(documentEn, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }),
      );

      const now = Temporal.Now.instant().epochMilliseconds;
      const cursor = binding.date.value.slice(0, 10);
      const page = (await euEcjAdapter.fetchPage(cursor, {})).unwrap();
      expect(page.decisions).toHaveLength(1);
      expect(page.decisions[0]).toMatchObject({
        sourceDocumentId: `${CELEX}:en`,
        observationDetail: "secondary-pending",
        metadata: { readOutcome: { type: "unavailable", scope: "part" } },
      });
      expect(page.nextCursor).toContain(cursor);
      expect(page.nextCursor).not.toBe(cursor);
      expect(formexRequests).toBe(1);
      expect(documentRequests).toBe(1);
      expect(await readPublisherCooldown("cellar-eu")).toBeGreaterThanOrEqual(
        now + 259_200_000,
      );
      const parked = await euEcjAdapter.fetchPage(cursor, {});
      expect(parked.isErr() ? parked.error : undefined).toMatchObject({
        stopKind: "publisher_refusal",
        message: expect.stringContaining(
          "Publisher refusal holds the session until",
        ),
      });
      expect(formexRequests).toBe(1);
      expect(documentRequests).toBe(1);
    },
  );

  test("records an unknown XML root as an unread Formex part", async () => {
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/resource/celex/")) {
          return new Response(noticeEn, {
            headers: { "Content-Type": "application/xml" },
          });
        }
        if (url.endsWith("/DOC_1")) {
          return new Response("<NEW.DECISION />", {
            headers: { "Content-Type": "application/xml" },
          });
        }
        return new Response(documentEn, {
          headers: { "Content-Type": "application/xhtml+xml" },
        });
      }),
    );

    const decision = await buildDecision(binding, AbortSignal.timeout(5000));
    const parts = decodeSourceRawEnvelope(decision?.sourceRaw ?? "");
    expect(decision?.observationDetail).toBe("secondary-refused");
    expect(parts?.["document"]).toBe(documentEn);
    expect(parts?.["formex"]).toBeUndefined();
    expect(parts?.["formex-state"]).toBe("formex:unreadable");
  });

  test.each(["DECISION.ECR", "OPINION", "RULING", "SUMMARY.JUDGMENT"])(
    "accepts the schema's %s document root",
    async (root) => {
      const xml = `<${root} />`;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("/resource/celex/")) {
            return new Response(noticeEn, {
              headers: { "Content-Type": "application/xml" },
            });
          }
          if (url.endsWith("/DOC_1")) {
            return new Response(xml, {
              headers: { "Content-Type": "application/xml" },
            });
          }
          return new Response(documentEn, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }),
      );
      const decision = await buildDecision(binding, AbortSignal.timeout(5000));
      expect(
        decodeSourceRawEnvelope(decision?.sourceRaw ?? "")?.["formex"],
      ).toBe(xml);
    },
  );

  const storedDecision = (result: IngestionResult) =>
    ({
      id: createSafeId<"caseLawDecision">(),
      sourceId: createSafeId<"caseLawSource">(),
      caseNumber: result.caseNumber,
      caseNumberType: parsePrimaryReferenceType(result.caseNumberType),
      citationKey: null,
      country: result.country,
      decisionDate: result.decisionDate ?? null,
      decisionType: result.decisionType ?? null,
      sourceDocumentId: result.sourceDocumentId ?? null,
      ecli: result.ecli ?? null,
      sheetNumber: result.sheetNumber ?? null,
      metadata: result.metadata,
      sourceHash: result.rawHash,
      sourceHashVersion: 0,
      sourceObservedAt: new Date("2026-10-01T00:00:00Z"),
      sourceObservationHash: result.rawHash,
      redactedAt: null,
      textWithdrawnToken: null,
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      fulltext: result.fulltext ?? null,
      sections: result.sections ?? null,
      documentAst: result.documentAst,
      contentHash: "stored-complete-document",
      fallbackContentHash: null,
      fallbackIdentityKey: null,
      fallbackCohortKey: null,
      fallbackPublicationHash: null,
      fallbackDocumentHash: null,
      textS3Key: "stored/text",
      normalizedS3Key: "stored/normalized",
      astS3Key: "stored/ast",
      sourceRawS3Key: "stored/raw",
      sourceRawContentType: result.sourceRawContentType ?? null,
      sourceUrl: result.sourceUrl ?? null,
      citationExtractionVersion: null,
      reviewExtractionVersion: null,
      hasStoredDocument: true,
    }) satisfies ExistingDecision;

  test.each(["notice", "formex"] as const)(
    "a refused %s observation preserves complete metadata and raw; complete reads enrich earlier refusals",
    async (refusedPart) => {
      let status = 200;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("/resource/celex/")) {
            const noticeStatus = refusedPart === "notice" ? status : 200;
            return new Response(noticeStatus === 200 ? noticeEn : null, {
              status: noticeStatus,
            });
          }
          if (url.endsWith("/DOC_1")) {
            const formexStatus = refusedPart === "formex" ? status : 200;
            return new Response(formexStatus === 200 ? formexEn : null, {
              status: formexStatus,
            });
          }
          return new Response(documentEn, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }),
      );
      const read = async () => {
        const result = await buildDecision(binding, AbortSignal.timeout(5000));
        if (result === undefined) {
          throw new TypeError("Expected a decision from the captured HTML");
        }
        return sanitizeResult(result).unwrap();
      };
      const complete = await read();
      expect(complete.metadata["noticeCelex"]).toBeDefined();
      expect(complete.metadata["publisherCaseNumber"]).toBeDefined();
      expect(complete.metadata["formexCelex"]).toBeDefined();
      expect(
        decodeSourceRawEnvelope(complete.sourceRaw ?? "")?.["notice"],
      ).toBeDefined();
      expect(
        decodeSourceRawEnvelope(complete.sourceRaw ?? "")?.["formex"],
      ).toBeDefined();
      const existing = storedDecision(complete);
      const persisted = { ...existing, sourceRaw: complete.sourceRaw };
      const before = structuredClone(persisted);
      status = 400;
      const refused = await read();
      expect(refused.rawHash).not.toBe(complete.rawHash);
      const refusedParts = decodeSourceRawEnvelope(refused.sourceRaw ?? "");
      expect(refusedParts?.[refusedPart]).toBeUndefined();
      expect(refusedParts?.[`${refusedPart}-state`]).toBe(
        `${refusedPart}:refused:${status}`,
      );
      expect(partialObservationFromMetadata(refused.metadata).detail).toBe(
        "secondary-refused",
      );
      expect(
        partialObservationFromMetadata(refused.metadata).detail ===
          "listing-only",
      ).toBe(false);
      const projection = deriveCorpusIndexProjectionDescriptor(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
        caseLawProjectionInputFromCanonical({
          documentId: createSafeId<"caseLawDecision">(),
          sourceId: createSafeId<"caseLawSource">(),
          jurisdiction: refused.country,
          language: refused.language,
          documentType: "judgment",
          contentHash: "refused-secondary-with-complete-primary-text",
          redactedAt: null,
          retiredAt: null,
          caseNumber: refused.caseNumber,
          caseNumberType:
            refused.caseNumberType ?? DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          identifiers: [],
          court: refused.court,
          courtId: null,
          decisionDate: refused.decisionDate ?? null,
          ecli: refused.ecli ?? null,
          metadata: refused.metadata,
          sourceDescriptor: null,
          provisionKeys: [],
          rankingSignals: {
            citationAuthorityBucket: 0,
            languageGroupKey: null,
            languageGroupShared: false,
          },
          vacatedFrom: null,
        }),
      );
      expect(projection.action).toBe("upsert");
      const observations: DocumentStageObservation[] = [];
      await withDocumentStageWindow({
        source: ADAPTER_KEYS.EU_ECJ,
        now: () => 0,
        observe: (event) => {
          observations.push(event);
        },
        fetchPage: async () =>
          Result.ok({
            decisions: [refused],
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            nextCursor: null,
          }),
      });
      expect(observations.at(-1)).toMatchObject({
        filled: 1,
        backlog: 0,
        failed: 0,
      });
      const shape = classifyObservation({ result: refused, existing });
      expect(shape.preservesExistingDetail).toBe(true);
      const writes: Record<string, unknown>[] = [];
      const tx = {
        select: () => ({
          from: (table: unknown) => {
            if (table === caseLawSources) {
              return {
                innerJoin: () => ({
                  where: () => ({
                    limit: () => ({
                      for: async () => [
                        {
                          sourceId: createSafeId<"caseLawSource">(),
                          sourceDescriptor: {},
                        },
                      ],
                    }),
                  }),
                }),
              };
            }
            expect(table).toBe(corpusIndexGenerations);
            return {
              where: () => ({ orderBy: () => ({ limit: async () => [] }) }),
            };
          },
        }),
        update: (table: unknown) => {
          expect(table).toBe(caseLawDecisions);
          return {
            set: (values: Record<string, unknown>) => {
              writes.push(values);
              Object.assign(
                persisted,
                Object.fromEntries(
                  Object.entries(values).flatMap(([key, value]) => {
                    if (!(value instanceof SQL)) {
                      return [[key, value]];
                    }
                    const parameter = value.queryChunks.find(
                      (chunk) => chunk instanceof Param,
                    );
                    if (parameter instanceof Param) {
                      return [[key, parameter.value]];
                    }
                    expect(key).toBe("updatedAt");
                    expect(value.queryChunks).toContain(
                      caseLawDecisions.updatedAt,
                    );
                    return [];
                  }),
                ),
              );
              return {
                where: () => ({ returning: async () => [{ id: existing.id }] }),
              };
            },
          };
        },
      };
      const scopedDb: ScopedDb = async (work) =>
        await work(transactionDouble(tx));
      const observedAt = new Date("2026-10-03T00:00:00Z");
      const outcome = await resolveExistingDecisionPolicy({
        scopedDb,
        sourceId: existing.sourceId,
        existing,
        result: refused,
        shape,
        observedAt,
        observationOrder: 2n,
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        sourceFingerprintVersion: 0,
        sourceFingerprintFromStoredRaw: async () => Result.ok(refused.rawHash),
      });
      expect(outcome?.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect(writes).toHaveLength(1);
      expect(Object.keys(writes.at(0) ?? {}).toSorted()).toEqual(
        [
          "sourceObservedAt",
          "sourceObservationOrder",
          "sourceObservationHash",
          "updatedAt",
        ].toSorted(),
      );
      expect(persisted.metadata).toEqual(before.metadata);
      expect(persisted.sourceRaw).toBe(before.sourceRaw);
      expect(persisted.sourceRawS3Key).toBe(before.sourceRawS3Key);
      expect(persisted.sourceHash).toBe(before.sourceHash);
      expect(persisted.decisionDate).toBe(before.decisionDate);
      expect(persisted.sourceObservationHash).toBe(refused.rawHash);
      expect(persisted.sourceObservedAt).toBe(observedAt);

      const partialExisting = storedDecision(refused);
      for (const stored of [existing, partialExisting]) {
        const listingOnly = sanitizeResult({
          ...refused,
          ...splitStoredDecisionTextMetadata(refused.metadata),
          observationDetail: "listing-only",
        }).unwrap();
        expect(
          classifyObservation({ result: listingOnly, existing: stored })
            .preservesExistingDetail,
        ).toBe(true);
      }

      expect(
        classifyObservation({ result: refused, existing: undefined })
          .preservesExistingDetail,
      ).toBe(false);
      expect(
        classifyObservation({ result: refused, existing: partialExisting })
          .preservesExistingDetail,
      ).toBe(false);
      status = 200;
      const enriched = await read();
      expect(enriched.metadata).toEqual(complete.metadata);
      expect(enriched.sourceRaw).toBe(complete.sourceRaw);
      expect(
        partialObservationFromMetadata(enriched.metadata).detail ===
          "listing-only",
      ).toBe(false);
      const enrichmentShape = classifyObservation({
        result: enriched,
        existing: partialExisting,
      });
      expect(enrichmentShape.preservesExistingDetail).toBe(false);
      expect(
        await resolveExistingDecisionPolicy({
          scopedDb,
          sourceId: partialExisting.sourceId,
          existing: partialExisting,
          result: enriched,
          shape: enrichmentShape,
          observedAt,
          observationOrder: 3n,
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          sourceFingerprintVersion: 0,
          sourceFingerprintFromStoredRaw: async () =>
            Result.ok(enriched.rawHash),
        }),
      ).toBeNull();

      for (const goneStatus of [404, 410]) {
        status = goneStatus;
        const gone = await read();
        expect(gone.rawHash).not.toBe(complete.rawHash);
        expect(
          partialObservationFromMetadata(gone.metadata).detail ===
            "listing-only",
        ).toBe(false);
        const goneShape = classifyObservation({ result: gone, existing });
        expect(goneShape.preservesExistingDetail).toBe(false);
        expect(
          gone.metadata[
            refusedPart === "notice" ? "noticeCelex" : "formexCelex"
          ],
        ).toBeUndefined();
        // Confirmed absence is authoritative: the pipeline proceeds to replace
        // metadata and raw, removing the notice or Formex content that is gone.
        expect(
          await resolveExistingDecisionPolicy({
            scopedDb,
            sourceId: existing.sourceId,
            existing,
            result: gone,
            shape: goneShape,
            observedAt,
            observationOrder: 4n,
            refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
            sourceFingerprintVersion: 0,
            sourceFingerprintFromStoredRaw: async () => Result.ok(gone.rawHash),
          }),
        ).toBeNull();
        expect(
          decodeSourceRawEnvelope(gone.sourceRaw ?? "")?.[refusedPart],
        ).toBeUndefined();
      }
      expect(writes).toHaveLength(1);
    },
  );

  test("a published notice retains its bytes", async () => {
    expect((await readNoticeStatus(200)).unwrap()).toEqual({
      type: "present",
      xml: noticeEn,
    });
  });

  test("Formex publication and content changes alter the source hash without changing fulltext", async () => {
    const decisions = [];
    for (const formex of [undefined, formexEn, `${formexEn}\n`, formexEn]) {
      const outcome = await reparse(
        storedFrom(
          encodeSourceRawEnvelope(
            ecjRawParts({
              binding,
              html: documentEn,
              notice: noticeEn,
              formex,
            }),
          ),
        ),
      );
      if (outcome.type !== "parsed") {
        throw new TypeError(`Expected parsed, got ${outcome.type}`);
      }
      decisions.push(outcome.result);
    }
    expect(new Set(decisions.map((decision) => decision.fulltext)).size).toBe(
      1,
    );
    expect(new Set(decisions.map((decision) => decision.rawHash)).size).toBe(3);
    expect(decisions.at(1)?.rawHash).toBe(decisions.at(3)?.rawHash);
  });

  test("notice publication and content changes alter the source hash", async () => {
    const absent = await decisionFrom(undefined);
    const present = await decisionFrom(noticeEn);
    const changed = await decisionFrom(noticeEn.replace("<NOTICE", "<NOTICE "));

    expect(present.fulltext).toBe(absent.fulltext);
    expect(changed.fulltext).toBe(present.fulltext);
    expect(present.rawHash).not.toBe(absent.rawHash);
    expect(changed.rawHash).not.toBe(present.rawHash);
    expect((await decisionFrom(noticeEn)).rawHash).toBe(present.rawHash);
  });
});

describe("the branch notice is read per expression", () => {
  test("the translated fields differ between two notices of one work", () => {
    const english = parseEcjNotice(noticeEn);
    const greek = parseEcjNotice(noticeEl);

    // Both notices are of the same work, so everything keyed on the work is
    // identical and everything the Office renders into the negotiated
    // language is not. A row storing its neighbour's notice would carry the
    // second column under the first row's identity.
    expect(english.celex).toEqual(greek.celex);
    expect(english.rapporteur).toEqual(greek.rapporteur);
    expect(english.caseIdentifier).toContain("Case C-128/22");
    expect(greek.caseIdentifier).toContain("Υπόθεση C-128/22");
    expect(greek.title).not.toEqual(english.title);
  });

  test("the court is read from the authority code, not the rendered label", () => {
    // `PREFLABEL` is translated, so a court read from it would file this one
    // judgment under twenty-four different courts.
    const greek = parseEcjNotice(noticeEl);

    expect(greek.courtCode).toContain("CJ");
  });

  test("retains every repeated work and expression value in source order", () => {
    const $ = load(noticeEn, { xml: true });
    const work = $("NOTICE > WORK").first();
    const expression = $("NOTICE > EXPRESSION").first();
    const dossierEvent = work
      .find("WORK_PART_OF_DOSSIER > EMBEDDED_NOTICE > EVENT")
      .first();
    const appendCopy = (
      parent: cheerio.Cheerio<Element>,
      tag: string,
      update: (copy: cheerio.Cheerio<Element>) => void,
    ) => {
      const original = parent.children(tag).first();
      expect(original).toHaveLength(1);
      const copy = original.clone();
      update(copy);
      parent.append(copy);
    };

    appendCopy(work, "CASE-LAW_NATIONAL-JUDGEMENT", (copy) => {
      copy
        .children("VALUE")
        .text(
          "<national_judgement><p>Second referring court.</p></national_judgement>",
        );
    });
    appendCopy(work, "CASE-LAW_ORIGINATES_IN_COUNTRY", (copy) => {
      copy.children("IDENTIFIER").text("LUX");
      copy.children("PREFLABEL").text("Luxembourg");
    });
    appendCopy(work, "CASE-LAW_USES_PROCEDURE_LANGUAGE", (copy) => {
      copy.children("IDENTIFIER").text("FRA");
      copy.children("PREFLABEL").text("French");
    });
    appendCopy(
      work,
      "CASE-LAW_HAS_TYPE_PROCEDURE_CONCEPT_TYPE_PROCEDURE",
      (copy) => {
        copy.children("IDENTIFIER").text("APPEAL");
        copy.children("PREFLABEL").text("Appeal");
      },
    );
    appendCopy(work, "CASE-LAW_DELIVERED_BY_JUDGE", (copy) => {
      copy.find("AGENT_NAME > VALUE").first().text("Second Rapporteur");
    });
    appendCopy(work, "CASE-LAW_DELIVERED_BY_ADVOCATE-GENERAL", (copy) => {
      copy.find("AGENT_NAME > VALUE").first().text("Second Advocate General");
    });
    appendCopy(work, "VERSION", (copy) => {
      copy.children("VALUE").text("Second record version");
    });
    appendCopy(work, "WORK_DATE_DOCUMENT", (copy) => {
      copy.children("VALUE").text("2023-12-06");
    });
    appendCopy(expression, "EXPRESSION_TITLE", (copy) => {
      copy.children("VALUE").text("Second expression title");
    });
    appendCopy(expression, "EXPRESSION_CASE-LAW_IDENTIFIER_CASE", (copy) => {
      copy.children("VALUE").text("Second case identifier");
    });
    appendCopy(dossierEvent, "EVENT_CONTAINS_WORK", (copy) => {
      copy.find("SAMEAS URI IDENTIFIER").first().text("62000CJ0001");
      copy
        .find("SAMEAS")
        .append(
          "<URI><TYPE>celex</TYPE><IDENTIFIER>62000CJ0002</IDENTIFIER></URI>",
        );
    });
    const zip = $("NOTICE > MANIFESTATION").first().clone();
    zip.attr("manifestation-type", "zip");
    zip.children("MANIFESTATION_TYPE").children("VALUE").text("zip");
    zip.children("URI").children("VALUE").text("https://example.test/all.zip");
    $("NOTICE").append(zip);

    const facts = parseEcjNotice($.xml());

    expect(facts.nationalJudgment).toHaveLength(2);
    expect(facts.nationalJudgment[1]).toContain("Second referring court.");
    expect(facts.referringCountry.map(({ code }) => code)).toContain("LUX");
    expect(facts.procedureLanguage.map(({ code }) => code)).toContain("FRA");
    expect(facts.procedureType.map(({ code }) => code)).toContain("APPEAL");
    expect(facts.rapporteur).toContain("Second Rapporteur");
    expect(facts.advocateGeneral).toContain("Second Advocate General");
    expect(facts.recordVersion).toContain("Second record version");
    expect(facts.decisionDate).toEqual(["2023-12-05", "2023-12-06"]);
    expect(facts.title).toContain("Second expression title");
    expect(facts.caseIdentifier).toContain("Second case identifier");
    expect(facts.caseEventWorks).toContain("62000CJ0001");
    expect(facts.caseEventWorks).toContain("62000CJ0002");
    expect(facts.manifestations).toContainEqual({
      type: "zip",
      uri: "https://example.test/all.zip",
    });
  });
});

describe("notice date", () => {
  const modifiedAt = (...values: string[]) =>
    parseEcjNotice(
      `<NOTICE type="branch"><WORK>${values
        .map(
          (value) =>
            `<LASTMODIFICATIONDATE type="date"><VALUE>${value}</VALUE></LASTMODIFICATIONDATE>`,
        )
        .join(
          "",
        )}</WORK><EXPRESSION><LASTMODIFICATIONDATE type="date"><VALUE>2001-01-01T00:00:00.000Z</VALUE></LASTMODIFICATIONDATE></EXPRESSION></NOTICE>`,
    ).modifiedAt;

  test("is the work's date in UTC, so the texts sort by time across offsets", () => {
    expect(modifiedAt("2025-08-21T23:30:18.794+02:00")).toBe(
      "2025-08-21T21:30:18.794Z",
    );
    // The hour the clocks go back prints twice; the later one prints lower.
    const earlier = modifiedAt("2026-10-25T02:45:00+02:00") ?? "";
    const later = modifiedAt("2026-10-25T02:15:00.000+01:00") ?? "";
    expect([earlier, later]).toEqual([
      "2026-10-25T00:45:00.000Z",
      "2026-10-25T01:15:00.000Z",
    ]);
    expect(earlier < later).toBe(true);
  });

  test("is absent when the work states none, several or an unreadable one", () => {
    expect(modifiedAt()).toBeUndefined();
    expect(modifiedAt("2026-02-30T00:00:00Z")).toBeUndefined();
    expect(modifiedAt("2026-02-03")).toBeUndefined();
    expect(
      modifiedAt("2026-02-03T00:00:00Z", "2026-02-04T00:00:00Z"),
    ).toBeUndefined();
  });

  test("is absent for a year outside 0001 to 9999, which neither sorts nor casts as the others do", () => {
    expect(modifiedAt("+010000-01-01T00:00:00Z")).toBeUndefined();
    expect(modifiedAt("-000001-12-31T00:00:00Z")).toBeUndefined();
    expect(modifiedAt("0000-06-01T00:00:00Z")).toBeUndefined();
    // Four digits as printed, an extended year or the year 0 in UTC.
    expect(modifiedAt("9999-12-31T23:30:00-01:00")).toBeUndefined();
    expect(modifiedAt("0001-01-01T00:30:00+01:00")).toBeUndefined();
    expect(modifiedAt("9999-12-31T23:30:00Z")).toBe("9999-12-31T23:30:00.000Z");
  });

  const noticeOf = (celex: string) =>
    `<NOTICE type="branch"><WORK><RESOURCE_LEGAL_ID_CELEX type="data"><VALUE>${celex}</VALUE></RESOURCE_LEGAL_ID_CELEX><LASTMODIFICATIONDATE type="date"><VALUE>2026-03-03T00:00:00Z</VALUE></LASTMODIFICATIONDATE></WORK></NOTICE>`;

  test("a damaged notice dates nothing, wherever it is cut", () => {
    const whole = noticeOf(CELEX);
    expect(parseEcjNotice(whole).modifiedAt).toBe("2026-03-03T00:00:00.000Z");
    const damaged = [
      whole.replace(` type="branch"`, ""),
      whole.replace(` type="branch"`, ` type="identifier"`),
      whole.replace("</NOTICE>", "<WORK/></NOTICE>"),
      `${whole}trailing`,
      `${whole}${whole}`,
      whole.replace("</WORK>", "<BROKEN attr=1></WORK>"),
      ...Array.from({ length: whole.length }, (_, end) => whole.slice(0, end)),
    ];
    for (const xml of damaged) {
      expect({ xml, at: parseEcjNotice(xml).modifiedAt }).toEqual({
        xml,
        at: undefined,
      });
    }
  });

  test("a payload without a notice is unread, whatever date the stored row held", async () => {
    const payloads = [
      storedFrom(storedEnvelope(undefined)),
      storedFrom(documentEn, { contentType: "text/html" }),
    ];
    for (const payload of payloads) {
      const outcome = await reparse({
        ...payload,
        metadata: {
          celex: CELEX,
          [NOTICE_MODIFIED_AT_METADATA_KEY]: {
            type: "dated",
            at: "2026-03-03T00:00:00.000Z",
          },
        },
      });
      if (outcome.type !== "parsed") {
        throw new TypeError(`Expected parsed, got ${outcome.type}`);
      }
      expect(outcome.result.metadata).toHaveProperty(
        NOTICE_MODIFIED_AT_METADATA_KEY,
        { type: "unread", reason: "absent" },
      );
    }
  });

  test("the parser fingerprint covers a dated, an undated and each kind of unread notice", async () => {
    const variants =
      CASE_LAW_FINGERPRINT_VARIANTS[ADAPTER_KEYS.EU_ECJ] ??
      panic("No fingerprint variants");
    const stored: unknown[] = [];
    for (const fixture of [euEcjFixture, ...variants]) {
      const { metadata } = await fixture().buildDecision();
      stored.push(metadata[NOTICE_MODIFIED_AT_METADATA_KEY]);
    }
    expect(stored).toEqual([
      { type: "dated", at: "2026-06-11T11:44:43.869Z" },
      { type: "undated" },
      // The crawl takes no damaged notice; it asks for it again.
      { type: "unread", reason: "pending" },
      { type: "unread", reason: "foreign" },
    ]);
  });

  test("a row keeps the date of its own whole notice, and records any other notice as unread", async () => {
    const own = noticeOf(CELEX);
    const stored = [
      [own, { type: "dated", at: "2026-03-03T00:00:00.000Z" }],
      [
        own.replace("2026-03-03T00:00:00Z", "+010000-01-01T00:00:00Z"),
        { type: "undated" },
      ],
      [noticeOf("62021CJ9999"), { type: "unread", reason: "foreign" }],
      // Cut after the date: the lenient reader still sees the CELEX and it.
      [
        own.replace("</WORK></NOTICE>", ""),
        { type: "unread", reason: "damaged" },
      ],
    ] as const satisfies readonly (readonly [string, NoticeDate])[];
    for (const [notice, date] of stored) {
      expect((await decisionFrom(notice)).metadata).toHaveProperty(
        NOTICE_MODIFIED_AT_METADATA_KEY,
        date,
      );
    }
  });
});

describe("stored Formex refresh", () => {
  const signal = new AbortController().signal;
  const refreshStored = (parts: Record<string, string>) =>
    storedFrom(encodeSourceRawEnvelope(parts));
  const response = (
    body: string | Uint8Array,
    status = 200,
    type = "application/xml",
  ) => new Response(body, { status, headers: { "content-type": type } });

  test("replaces only Formex while retaining unknown Unicode parts and rebuilding the decision", async () => {
    const before = {
      ...ecjRawParts({
        binding: { ...binding },
        html: documentEn,
        notice: noticeEn,
        formex: "<old-formex />",
      }),
      "future-part": "Zażółć gęślą jaźń 🧑🏽‍⚖️",
    };
    const outcome = await refreshEcjStoredFormex({
      stored: refreshStored(before),
      signal,
      fetchFormex: async () => response("<JUDGMENT />"),
    });

    expect(outcome.type).toBe("refreshed");
    if (outcome.type !== "refreshed") {
      throw new TypeError(`Expected refreshed, got ${outcome.type}`);
    }
    expect(outcome.formexShape).toBe("xml");
    expect(outcome.bytes).toBe(Buffer.byteLength("<JUDGMENT />", "utf-8"));
    const after = decodeSourceRawEnvelope(outcome.decision.sourceRaw ?? "");
    expect(after).not.toBeNull();
    expect(after?.["formex"]).toBe("<JUDGMENT />");
    expect(after?.["future-part"]).toBe(before["future-part"]);
    for (const [key, value] of Object.entries(before)) {
      if (key !== "formex") {
        expect(after?.[key]).toBe(value);
      }
    }
    expect(outcome.decision.fulltext).not.toBe("");
  });

  test("a successful Formex refresh preserves prior refusal provenance without marking the recovered document incomplete", async () => {
    const outcome = await refreshEcjStoredFormex({
      stored: refreshStored({
        ...ecjRawParts({
          binding,
          html: documentEn,
          notice: noticeEn,
          formex: undefined,
        }),
        "formex-state": "formex:refused:403",
      }),
      signal,
      fetchFormex: async () => response(formexEn),
    });
    if (outcome.type !== "refreshed") {
      throw new TypeError(`Expected refreshed, got ${outcome.type}`);
    }
    const parts = decodeSourceRawEnvelope(outcome.decision.sourceRaw ?? "");
    expect(parts?.["formex"]).toBe(formexEn);
    expect(parts?.["formex-state"]).toBe("formex:refused:403");
    expect(outcome.decision.observationDetail).toBe("complete");
  });

  test("stores a fetched ZIP as the adapter's Formex archive shape", async () => {
    const archive = new ZipArchive();
    archive.set("FORMEX/main.xml", "<JUDGMENT />");
    const bytes = await archive.generate({ compression: "store" });
    const outcome = await refreshEcjStoredFormex({
      stored: refreshStored({
        ...ecjRawParts({
          binding: { ...binding },
          html: documentEn,
          notice: noticeEn,
          formex: "<old-formex />",
        }),
      }),
      signal,
      fetchFormex: async () => response(bytes, 200, "application/zip"),
    });

    expect(outcome.type).toBe("refreshed");
    if (outcome.type !== "refreshed") {
      throw new TypeError(`Expected refreshed, got ${outcome.type}`);
    }
    expect(outcome.formexShape).toBe("archive");
    expect(outcome.bytes).toBeGreaterThan(0);
    const after = decodeSourceRawEnvelope(outcome.decision.sourceRaw ?? "");
    expect(after?.["formex"]?.startsWith("formex-archive:")).toBe(true);
    expect(Buffer.from(after?.["formex-original-zip"] ?? "", "base64")).toEqual(
      Buffer.from(bytes),
    );
  });

  test("a ZIP without a Formex document is a part-scoped unreadable response", async () => {
    const archive = new ZipArchive();
    archive.set("FORMEX/main.xml", "<service />");
    const bytes = await archive.generate({ compression: "store" });
    const outcome = await refreshEcjStoredFormex({
      stored: refreshStored(
        ecjRawParts({
          binding,
          html: documentEn,
          notice: noticeEn,
          formex: "<old-formex />",
        }),
      ),
      signal,
      fetchFormex: async () => response(bytes, 200, "application/zip"),
    });
    expect(outcome).toEqual({ type: "formex-unreadable" });
  });

  test("rejects a refreshed decision whose source identity differs from the stored row", async () => {
    const mismatched = await refreshEcjStoredFormex({
      stored: {
        ...refreshStored(
          ecjRawParts({
            binding: { ...binding },
            html: documentEn,
            notice: noticeEn,
            formex: "<old-formex />",
          }),
        ),
        sourceDocumentId: `${CELEX}:fr`,
      },
      signal,
      fetchFormex: async () => response("<JUDGMENT />"),
    });
    expect(mismatched).toEqual({
      type: "write-rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    });
  });

  test("returns typed outcomes for missing notice, missing manifestation, gone and exhausted responses", async () => {
    const withoutNotice = ecjRawParts({
      binding: { ...binding },
      html: documentEn,
      notice: undefined,
      formex: "<old-formex />",
    });
    expect(
      await refreshEcjStoredFormex({
        stored: refreshStored(withoutNotice),
        signal,
        fetchFormex: async () =>
          await Promise.reject(new Error("must not fetch")),
      }),
    ).toEqual({ type: "notice-missing" });

    const $notice = load(noticeEn, { xml: true });
    $notice("NOTICE > MANIFESTATION").remove();
    expect(
      await refreshEcjStoredFormex({
        stored: refreshStored({
          ...ecjRawParts({
            binding: { ...binding },
            html: documentEn,
            notice: $notice.xml(),
            formex: "<old-formex />",
          }),
        }),
        signal,
        fetchFormex: async () =>
          await Promise.reject(new Error("must not fetch")),
      }),
    ).toEqual({ type: "formex-not-located" });

    for (const [status, expected] of [
      [404, "formex-gone"],
      [410, "formex-gone"],
      [408, "retryable-exhausted"],
      [429, "retryable-exhausted"],
      [503, "retryable-exhausted"],
    ] as const) {
      const outcome = await refreshEcjStoredFormex({
        stored: refreshStored({
          ...ecjRawParts({
            binding: { ...binding },
            html: documentEn,
            notice: noticeEn,
            formex: "<old-formex />",
          }),
        }),
        signal,
        fetchFormex: async () => response("", status),
      });
      expect(outcome).toEqual({ type: expected });
    }

    const refusal = await publisherRefusalFixture({
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      retryAfter: "60",
    });
    const unreadable = await refreshEcjStoredFormex({
      stored: refreshStored(
        ecjRawParts({
          binding: { ...binding },
          html: documentEn,
          notice: noticeEn,
          formex: "<old-formex />",
        }),
      ),
      signal,
      fetchFormex: async () => response("<service />", 200),
    });
    expect(unreadable).toEqual({ type: "formex-unreadable" });
    const rateLimited = await refreshEcjStoredFormex({
      stored: refreshStored({
        ...ecjRawParts({
          binding: { ...binding },
          html: documentEn,
          notice: noticeEn,
          formex: "<old-formex />",
        }),
      }),
      signal,
      fetchFormex: async () => await Promise.reject(refusal),
    });
    expect(rateLimited).toEqual({
      type: "rate-limited",
      publisherKey: "cellar-eu",
      status: 429,
      cooldownUntilEpochMs: refusal.cooldownUntilEpochMs,
    });
  });

  test("a pending Formex part is retried and completed without replacing the main text", async () => {
    const before = {
      ...ecjRawParts({
        binding: { ...binding },
        html: documentEn,
        notice: noticeEn,
        formex: undefined,
      }),
      "formex-state": "formex:pending",
      "formex-pending-cause": JSON.stringify({
        type: "unavailable",
        scope: "part",
        cause: { kind: "status", status: 503 },
        consecutiveCycles: 1,
      }),
    };
    const prior = refreshStored(before);
    const stored = {
      ...prior,
      metadata: {
        ...prior.metadata,
        readOutcome: {
          type: "unavailable",
          scope: "part",
          cause: { kind: "status", status: 503 },
          consecutiveCycles: 1,
        },
      },
    };
    expect(
      await refreshEcjStoredFormex({
        stored,
        signal,
        fetchFormex: async () => new Response(null, { status: 204 }),
      }),
    ).toEqual({ type: "retryable-exhausted" });
    const candidate = await refreshEcjStoredFormex({
      stored,
      signal,
      fetchFormex: async () => response("<JUDGMENT />"),
    });
    expect(candidate.type).toBe("refreshed");
    if (candidate.type !== "refreshed") {
      expect.unreachable();
    }
    const refreshed = decodeSourceRawEnvelope(
      candidate.decision.sourceRaw ?? "",
    );
    expect(refreshed).toEqual({
      ...before,
      formex: "<JUDGMENT />",
      "formex-state": "formex:completed",
    });
    expect(candidate.decision.observationDetail).toBe("complete");
    expect(candidate.decision.isListingOnly).toBeUndefined();
    expect(candidate.decision.metadata["readOutcome"]).toBeUndefined();
    expect(
      protectEcjFormexParts({
        storedRaw: stored.raw,
        storedRawContentType: stored.contentType,
        candidate: candidate.decision,
      }),
    ).toEqual({ type: "accepted" });
  });

  test("reports a 72-hour refusal from a Formex stand-in with a successful HTTP status", async () => {
    const before = Temporal.Now.instant().epochMilliseconds;
    const outcome = await refreshEcjStoredFormex({
      stored: refreshStored(
        ecjRawParts({
          binding: { ...binding },
          html: documentEn,
          notice: noticeEn,
          formex: "<old-formex />",
        }),
      ),
      signal,
      fetchFormex: async () =>
        new Response(null, { headers: { "Retry-After": "259200" } }),
    });
    if (outcome.type !== "rate-limited") {
      expect.unreachable();
    }
    expect(outcome).toMatchObject({
      publisherKey: "cellar-eu",
      status: 200,
      type: "rate-limited",
    });
    expect(outcome.cooldownUntilEpochMs).toBeGreaterThanOrEqual(
      before + 72 * 3_600_000,
    );
  });

  test("treats a stored archive as current without contacting Cellar", async () => {
    const currentFormex = await readEcjFormexArchive(formexOriginalZip);

    const outcome = await refreshEcjStoredFormex({
      stored: refreshStored({
        ...ecjRawParts({
          binding: { ...binding },
          html: documentEn,
          notice: undefined,
          formex: currentFormex,
          formexOriginalZip: Buffer.from(formexOriginalZip).toBase64(),
        }),
      }),
      signal,
      fetchFormex: async () =>
        await Promise.reject(new Error("current row must not fetch")),
    });
    expect(outcome).toEqual({ type: "unchanged-already-current" });
  });
});

describe("original Formex ZIP retention", () => {
  test("retains the publisher archive byte for byte through capture and replay", async () => {
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/resource/celex/")) {
          return new Response(noticeEn, {
            headers: { "content-type": "application/xml" },
          });
        }
        return url.endsWith("/DOC_1")
          ? new Response(formexOriginalZip, {
              headers: { "content-type": "application/zip" },
            })
          : new Response(documentEn, {
              headers: { "content-type": "application/xhtml+xml" },
            });
      }),
    );
    const crawled = await buildDecision(binding, AbortSignal.timeout(5000));
    expect(crawled).toBeDefined();
    if (crawled === undefined) {
      return;
    }
    const parts = decodeSourceRawEnvelope(crawled.sourceRaw ?? "");
    expect(Buffer.from(parts?.["formex-original-zip"] ?? "", "base64")).toEqual(
      Buffer.from(formexOriginalZip),
    );
    const replayed = await reparse(storedFrom(crawled.sourceRaw ?? ""));
    expect(replayed.type).toBe("parsed");
    if (replayed.type === "parsed") {
      expect(replayed.result.sourceRaw).toBe(crawled.sourceRaw);
      expect(replayed.result.rawHash).toBe(crawled.rawHash);
    }
  });

  test("container-only archive changes cannot be deduplicated as unchanged", async () => {
    // The member projection loses how the archive was packed, so it cannot
    // identify the original response.
    const archive = new ZipArchive();
    archive.set("FORMEX/main.xml", formexEn);
    const originalZip = (await archive.generate({ compression: "store" }))
      .buffer;
    const changedZip = (await archive.generate({ compression: "deflate" }))
      .buffer;
    const formex = await readEcjFormexArchive(originalZip);
    expect(await readEcjFormexArchive(changedZip)).toBe(formex);
    const results = await Promise.all(
      [undefined, originalZip, changedZip, originalZip].map(
        async (zip) =>
          await reparse(
            storedFrom(
              encodeSourceRawEnvelope(
                ecjRawParts({
                  binding,
                  html: documentEn,
                  notice: noticeEn,
                  formex,
                  formexOriginalZip:
                    zip === undefined ? undefined : Buffer.from(zip).toBase64(),
                }),
              ),
            ),
          ),
      ),
    );
    const hashes = results.map((result) => {
      expect(result.type).toBe("parsed");
      if (result.type !== "parsed") {
        throw new TypeError(`Expected parsed, got ${result.type}`);
      }
      return result.result.rawHash;
    });
    expect(new Set(hashes).size).toBe(3);
    expect(hashes.at(1)).toBe(hashes.at(3));
  });

  test("refreshes a normalized-only archive to retain the publisher ZIP", async () => {
    const formex = await readEcjFormexArchive(formexOriginalZip);
    const old = storedFrom(
      encodeSourceRawEnvelope(
        ecjRawParts({ binding, html: documentEn, notice: noticeEn, formex }),
      ),
    );
    const before = await reparse(old);
    const refreshed = await refreshEcjStoredFormex({
      stored: old,
      signal: AbortSignal.timeout(5000),
      fetchFormex: async () =>
        new Response(formexOriginalZip, {
          headers: { "content-type": "application/zip" },
        }),
    });
    expect(refreshed.type).toBe("refreshed");
    if (refreshed.type !== "refreshed" || before.type !== "parsed") {
      return;
    }
    const parts = decodeSourceRawEnvelope(refreshed.decision.sourceRaw ?? "");
    expect(parts?.["formex"]).toBe(formex);
    expect(Buffer.from(parts?.["formex-original-zip"] ?? "", "base64")).toEqual(
      Buffer.from(formexOriginalZip),
    );
    expect(refreshed.decision.rawHash).not.toBe(before.result.rawHash);
  });
});

describe("what the notice adds to a stored row", () => {
  test("names the court outright instead of inferring it from the ECLI", async () => {
    const decision = await decisionFrom(noticeEn);

    expect(decision.court === "Court of Justice").toBe(true);
  });

  test("files a Civil Service Tribunal decision under that court", async () => {
    // `ECLI:EU:F` is the Tribunal's own court code; a row filed before the
    // ECLI was read says "Court of Justice", and the record wins.
    const outcome = await reparse(
      storedFrom(storedEnvelope(undefined), {
        ecli: "ECLI:EU:F:2006:112",
        court: "Court of Justice",
      }),
    );
    if (outcome.type !== "parsed") {
      throw new TypeError(`Expected parsed, got ${outcome.type}`);
    }
    expect(outcome.result.court === "Civil Service Tribunal").toBe(true);
  });

  test("states the docket as the publisher does, without a letter it never had", async () => {
    // Cases lodged before 1989 carry no `C-`; the notice's wording is the
    // statement the CELEX alone cannot make.
    const stated = noticeEn.replace(
      "<VALUE>Case C-128/22</VALUE>",
      "<VALUE>Case 128/22.</VALUE>",
    );
    expect(stated).not.toBe(noticeEn);
    const outcome = await reparse(
      storedFrom(
        encodeSourceRawEnvelope(
          ecjRawParts({
            binding: { ...binding },
            html: documentEn,
            notice: stated,
            formex: undefined,
          }),
        ),
      ),
    );
    if (outcome.type !== "parsed") {
      throw new TypeError(`Expected parsed, got ${outcome.type}`);
    }
    expect(outcome.result.caseNumber === "128/22").toBe(true);
    // A row an earlier release stored under the CELEX reading is still found.
    expect(outcome.result.legacyCaseNumber === "C-128/22").toBe(true);
    const lettered = await decisionFrom(noticeEn);
    expect(lettered.caseNumber === "C-128/22").toBe(true);
    expect(lettered.legacyCaseNumber).toBeUndefined();
  });

  test("emits the rapporteur and the Advocate General as the bench", async () => {
    const decision = await decisionFrom(noticeEn);

    expect(
      Bun.deepEquals(decision.judges, [
        { role: DECISION_JUDGE_ROLE.RAPPORTEUR, nameAsPrinted: "Safjan" },
        {
          role: DECISION_JUDGE_ROLE.ADVOCATE_GENERAL,
          nameAsPrinted: "Emiliou",
        },
      ]),
    ).toBe(true);
  });

  test("keeps the publisher's own cited-works list", async () => {
    const decision = await decisionFrom(noticeEn);

    // The ground truth citation extraction is measured against, which is why
    // it is carried beside the row rather than stored on it.
    expect(
      decision.publisherCitedCases?.some((value) => value === "62015CJ0601"),
    ).toBe(true);
    expect(decision.publisherCitedCases?.length).toBeGreaterThan(40);
  });

  test("keeps both classification trees, the referral and the case file", async () => {
    const decision = await decisionFrom(noticeEn);

    expect(decision.metadata).toMatchObject({
      procedureLanguage: [{ code: "NLD", label: "Dutch" }],
      dossier: ["case:C-128/22"],
      publishedInReports: [true],
    });
    const directory = decision.metadata["caseLawDirectory"];
    expect(
      Array.isArray(directory) &&
        directory.some((value) =>
          Bun.deepEquals(value, {
            code: "1.09.03.02",
            label:
              "Restrictions justified on grounds of public policy, public security or public health",
          }),
        ),
    ).toBe(true);
    const directoryNew = decision.metadata["caseLawDirectoryNew"];
    expect(
      Array.isArray(directoryNew) &&
        directoryNew.some((value) =>
          Bun.deepEquals(value, {
            code: "4.06.01.02",
            label: "Crossing of external borders",
          }),
        ),
    ).toBe(true);
    expect(decision.metadata["nationalJudgment"]).toContainEqual(
      expect.stringContaining(
        "Nederlandstalige rechtbank van eerste aanleg Brussel",
      ),
    );
  });

  test("a row without one keeps its document and states no bench", async () => {
    // The notice is one request of three, and the Office does not serve one
    // for every work. An absent bench is not an empty one: the pipeline
    // replaces a decision's judges only where an observation carries the
    // field, so an empty list would erase what an earlier pass recovered.
    const decision = await decisionFrom(undefined);

    expect(decision.judges).toBeUndefined();
    expect(decision.publisherCitedCases).toBeUndefined();
    expect(decision.fulltext?.length).toBeGreaterThan(100);
  });
});

describe("the work's language manifest", () => {
  test("a stored row states every language expression of its work", async () => {
    // A row is one expression; the list of the others is what makes a
    // missing translation checkable, and a replay of the stored notice is
    // how rows written before it was kept come to state it.
    const decision = await decisionFrom(noticeEn);
    const expressions =
      decision.metadata[CASE_LAW_WORK_EXPRESSIONS_METADATA_KEY];

    expect(Array.isArray(expressions)).toBe(true);
    const languages = Array.isArray(expressions)
      ? expressions.map((expression: unknown) =>
          isRecord(expression) ? expression["authorityCode"] : undefined,
        )
      : [];
    const stated: unknown[] = Array.isArray(expressions) ? expressions : [];
    expect(stated).toContainEqual({
      authorityCode: "GLE",
      language: "ga",
      formats: ["fmx4", "pdfa2a", "xhtml", "xml"],
    });
    // What the decision read serves: the tags rows of this corpus carry, so
    // the held versions compare against the publisher's list directly.
    const served = caseLawSourceLanguagesOf(decision.metadata);
    expect(served).toHaveLength(24);
    expect(served).toContain("en");
    expect(served).toContain("cs");
    expect(languages).toHaveLength(24);
    expect(new Set(languages).size).toBe(24);
    expect(languages).toEqual(
      // Authority codes, compared by code unit as the parser orders them.
      languages.toSorted((left, right) =>
        String(left) < String(right) ? -1 : 1,
      ),
    );
    expect(languages).toContain("ENG");
    expect(languages).toContain("GLE");
    // Stated alike in every row of the work, whatever language it holds.
    expect(parseEcjNotice(noticeEl).workExpressions).toEqual(
      parseEcjNotice(noticeEn).workExpressions,
    );
  });

  test("states translations published only as the Court's HTML", async () => {
    const notice = await gunzipText(
      new URL(
        "__fixtures__/eu-ecj-notice-62026CO0122-cs.xml.gz",
        import.meta.url,
      ),
    );
    const expressions = parseEcjNotice(notice).workExpressions;
    const htmlOnly = expressions.filter(
      ({ formats }) => formats.includes("html") && !formats.includes("xhtml"),
    );

    expect(expressions).toHaveLength(20);
    // The languages a listing limited to XHTML could not see: everything but
    // the four the Office had converted when this notice was recorded.
    expect(htmlOnly.map(({ language }) => language)).toContain("CES");
    expect(htmlOnly.length).toBe(16);
    expect(
      expressions
        .filter(({ formats }) => formats.includes("xhtml"))
        .map(({ language }) => language),
    ).toEqual(["DAN", "ENG", "FRA", "RON"]);
  });

  test("a row stored without a notice states no manifest rather than an empty one", async () => {
    const decision = await decisionFrom(undefined);

    expect(
      Object.hasOwn(decision.metadata, CASE_LAW_WORK_EXPRESSIONS_METADATA_KEY),
    ).toBe(false);
    expect(caseLawSourceLanguagesOf(decision.metadata)).toBeNull();
  });
});

describe("the Formex bibliography", () => {
  test("states the docket and the court without a language", () => {
    // Both are rendered into the negotiated language by the notice, so this
    // is the only surface that states them the same way in all 24 rows.
    const bibliography = parseFormexBibliography(formexEn);

    expect(bibliography.caseNumber).toEqual(["C-128/22"]);
    expect(bibliography.author).toEqual(["CJ"]);
  });
});

describe("a row stored before the envelope", () => {
  test("re-parses from the bare manifestation it holds", async () => {
    // Every row this adapter wrote before it had an envelope holds the XHTML
    // and nothing else, under the content type of the day. Dropping that
    // reader would make the whole stored corpus unreplayable.
    const outcome = await reparse(
      storedFrom(documentEn, {
        contentType: "application/xhtml+xml; stella-storage=verbatim",
      }),
    );

    if (outcome.type !== "parsed") {
      throw new TypeError(`Expected parsed, got ${outcome.type}`);
    }
    expect(outcome.result.fulltext?.length).toBeGreaterThan(100);
    // Nothing the notice would have stated, because no notice was kept.
    expect(outcome.result.judges).toBeUndefined();
  });
});

describe("the listing query binds CELEX the way the endpoint answers", () => {
  test("binds the CELEX as a typed string literal", () => {
    // `cdm:resource_legal_id_celex` holds `xsd:string`-typed literals. A plain
    // literal is a different RDF term, so the endpoint answers 200 with no
    // rows and a decision it holds reads as one it never published.
    const query = buildListingQuery({
      dateFrom: "1952-01-01",
      dateTo: "2026-01-01",
      celexFilter: [CELEX],
    });

    expect(query).toContain(`VALUES ?celex { "${CELEX}"^^xsd:string }`);
    expect(query).toContain("PREFIX xsd:");
  });

  test("never filters an unbound CELEX through STR()", () => {
    // That shape puts the whole CELEX index inside the filter and the
    // endpoint stops answering, which is indistinguishable from an outage.
    const query = buildListingQuery({
      dateFrom: "1952-01-01",
      dateTo: "2026-01-01",
      celexFilter: [CELEX],
    });

    expect(query).not.toContain("STR(?celex)");
  });

  test("emits no CELEX clause when no CELEX was asked for", () => {
    // An empty clause would turn a lookup for named decisions into a sweep of
    // the whole corpus, so the date range has to be the only bound left.
    const query = buildListingQuery({
      dateFrom: "2024-01-01",
      dateTo: "2024-01-31",
    });

    expect(query).not.toContain("VALUES ?celex");
    expect(query).toContain('FILTER(STR(?date) >= "2024-01-01")');
  });
});

for (const candidate of [
  " https://example.org/manifestation?a=1&amp;b=2#part ",
  "https://example.org/%26amp%3B?a=1&b=2",
  "//example.org/manifestation",
  "/manifestation",
  "ftp://example.org/document",
  "data:text/plain,manifestation",
  "mailto:publisher@example.org",
]) {
  test(`notice manifestation URI provenance: ${candidate}`, async () => {
    const $ = load(noticeEn, { xml: true });
    const manifestations = $("NOTICE > MANIFESTATION");
    expect(manifestations.length).toBeGreaterThan(0);
    manifestations.each((_, element) => {
      $(element).children("URI").children("VALUE").text(candidate);
    });
    const decision = await decisionFrom($.xml());
    const listed = decision.metadata["manifestations"];
    expect(Array.isArray(listed) ? listed.length : 0).toBe(
      manifestations.length,
    );
    if (candidate.trim().startsWith("https://")) {
      expect(
        Array.isArray(listed)
          ? listed.map((item: unknown) =>
              isRecord(item) ? item["uri"] : undefined,
            )
          : [],
      ).toEqual(
        Array.from({ length: manifestations.length }, () => candidate.trim()),
      );
      expect(decision.metadata["metadataUrlDiagnostics"]).toBeUndefined();
    } else {
      expect(
        Array.isArray(listed) &&
          listed.every(
            (item: unknown) => isRecord(item) && !Object.hasOwn(item, "uri"),
          ),
      ).toBe(true);
      expect(decision.metadata).toHaveProperty("metadataUrlDiagnostics", {
        entries: Array.from({ length: manifestations.length }, (_, index) => ({
          address: `manifestations[${index}].uri`,
          reason: candidate.startsWith("/") ? "invalid-url" : "unsafe-protocol",
        })),
        overflowCount: 0,
      });
    }
  });
}
