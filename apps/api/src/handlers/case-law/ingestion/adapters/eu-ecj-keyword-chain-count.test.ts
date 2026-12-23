import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { ORDERED_DOCUMENT_HOLD_KEY } from "@stll/case-law-ingestion-core/ordered-document-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { caseLawSources } from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import {
  ecjRawParts,
  euEcjAdapter,
  readDecisionsByCelex,
  refreshEcjStoredFormex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import type { EcjSparqlBinding } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  isHeldPublisherPartDeferral,
  withPublisherPartSource,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  registerSharedPublisherGate,
  resetPublisherGateFixtures,
} from "./publisher-request-gate";

registerSharedPublisherGate();

const testFetchState = createTestFetch();

afterEach(() => {
  mock.restore();
});

const KEPT_WHOLE = "case_law.ingestion.keyword_chain_kept_whole";

const JOINING_WORD = "case_law.ingestion.keyword_chain_joining_word";

/** The historical bare type, whose no-break spaces may have been flattened. */
const BARE_CONTENT_TYPE = "application/xhtml+xml";

const reparseChain = async (
  chain: string,
  storage: "envelope" | "bare" = "envelope",
) => {
  const html = `<body><p class="C71Indicateur">${chain}</p><p class="C01PointnumeroteAltN"><a name="point1">1</a> The application is dismissed.</p></body>`;
  const reparse = euEcjAdapter.reparseStoredRaw;
  if (reparse === undefined) {
    expect.unreachable("The EU Court source must support stored replay");
  }
  return await reparse({
    raw: new TextEncoder().encode(
      storage === "envelope"
        ? encodeSourceRawEnvelope({ document: html })
        : html,
    ),
    contentType:
      storage === "envelope"
        ? SOURCE_RAW_ENVELOPE_CONTENT_TYPE
        : BARE_CONTENT_TYPE,
    caseNumber: "C-311/18",
    sourceDocumentId: "62018CJ0311",
    language: "fi",
    court: "Court of Justice",
    ecli: "ECLI:EU:C:2020:559",
    decisionDate: "2020-07-16",
    decisionType: "judgment",
    sourceUrl: null,
    documentUrl: null,
    metadata: { celex: "62018CJ0311" },
  });
};

test("a keyword chain kept whole around a spaced hyphen is counted, a split one is not", async () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  const NBSP = String.fromCodePoint(0xa0);

  const kept = await reparseChain(
    `(Henkilötietojen suoja${NBSP}— Privacy Shield ‑ ja Safe Harbour ‑järjestely)`,
  );
  expect(kept.type).toBe("parsed");
  expect(
    warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
  ).toHaveLength(1);

  warn.mockClear();
  const split = await reparseChain(
    `(Henkilötietojen suoja${NBSP}— Tietosuojan taso)`,
  );
  expect(split.type).toBe("parsed");
  expect(
    warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
  ).toHaveLength(0);
});

test("every chain the joining word decided is counted once with what was decided and the language", async () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  const NBSP = String.fromCodePoint(0xa0);
  const decided = () =>
    warn.mock.calls
      .filter(([message]) => message === JOINING_WORD)
      .map(([, fields]) => fields);

  const kept = await reparseChain(
    `(Privacy Shield${NBSP}‑ ja Safe Harbour${NBSP}‑järjestely)`,
  );
  expect(kept.type).toBe("parsed");
  expect(decided()).toEqual([
    expect.objectContaining({
      celex: "62018CJ0311",
      language: "fi",
      decided: "kept-whole",
    }),
  ]);

  warn.mockClear();
  const split = await reparseChain(
    `(Tietosuoja${NBSP}‑ in dubio pro reo${NBSP}‑ Oikeussuoja)`,
  );
  expect(split.type).toBe("parsed");
  expect(decided()).toEqual([
    expect.objectContaining({ language: "fi", decided: "split" }),
  ]);
  expect(
    warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
  ).toHaveLength(0);

  warn.mockClear();
  await reparseChain(`(Tietosuoja${NBSP}‑ Oikeussuoja)`);
  expect(decided()).toEqual([]);
});

test("a bare stored copy whose chain lost its no-break spaces is refused, an envelope of the same chain is not", async () => {
  const flattened = "(Henkilötietojen suoja — Tietosuojan taso)";
  expect(await reparseChain(flattened, "bare")).toMatchObject({
    type: "rejected",
    rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
  });
  expect((await reparseChain(flattened, "envelope")).type).toBe("parsed");
  const kept = `(Henkilötietojen suoja${String.fromCodePoint(0xa0)}— Tietosuojan taso)`;
  expect((await reparseChain(kept, "bare")).type).toBe("parsed");
});

const CELEX = "62022CJ0128";
const EXPRESSION = "cc021804-9350-11ee-8aa6-01aa75ed71a1.0011";
const gunzipFixture = async (path: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(new URL(path, import.meta.url)).bytes()),
  );
const notice = await gunzipFixture("__fixtures__/eu-ecj-notice-en.xml.gz");
// The judgment as published, its keyword line replaced by one that stays whole.
const keptWholeDocument = (
  await gunzipFixture(`../parsers/__fixtures__/eu-ecj/${CELEX}.en.html.gz`)
).replace(
  /(<p class="coj-index">)[\s\S]*?(<\/p>)/u,
  (_line, open: string, close: string) =>
    `${open}(Privacy Shield${String.fromCodePoint(0xa0)}‑ ja Safe Harbour${String.fromCodePoint(0xa0)}‑järjestely)${close}`,
);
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

const refresh = async (sourceDocumentId: string) =>
  await refreshEcjStoredFormex({
    publisherGate: getPublisherRequestGate(),
    stored: {
      raw: new TextEncoder().encode(
        encodeSourceRawEnvelope(
          ecjRawParts({
            binding: { ...binding },
            html: keptWholeDocument,
            notice,
            formex: "<old-formex />",
          }),
        ),
      ),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: "C-128/22",
      sourceDocumentId,
      language: "en",
      court: "",
      ecli: binding.ecli.value,
      decisionDate: binding.date.value,
      decisionType: "judgment",
      sourceUrl: null,
      documentUrl: null,
      metadata: { celex: CELEX },
    },
    signal: new AbortController().signal,
    fetchFormex: async () =>
      await Promise.resolve(
        new Response("<JUDGMENT />", {
          headers: { "content-type": "application/xml" },
        }),
      ),
  });

/** The publisher's answers for the judgment, its Formex refused. */
const servePendingFormex = () => {
  testFetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("sparql")) {
        return await Promise.resolve(
          Response.json({ results: { bindings: [binding] } }),
        );
      }
      if (url.includes("/resource/celex/")) {
        return new Response(notice, {
          headers: { "Content-Type": "application/xml" },
        });
      }
      if (url.endsWith("/DOC_1")) {
        return new Response(null, { status: 403 });
      }
      return new Response(keptWholeDocument, {
        headers: { "Content-Type": "application/xhtml+xml" },
      });
    }),
  );
};

/**
 * A source holding this very variant on its Formex: the Formex read is
 * deferred without a request, and the crawl and a named read discard what
 * was built beside it.
 */
const HELD_FORMEX_CONFIG = {
  [ORDERED_DOCUMENT_HOLD_KEY]: {
    origin: "crawl",
    documentId: `${CELEX}:en`,
    canaryPart: "formex",
    marker: {
      type: "document-held",
      scope: "document",
      stopKind: "source_unreachable",
      consecutiveCycles: 1,
      reason: "Formex unread",
    },
  },
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

/** Run inside a stored source whose config holds this variant on its Formex. */
const withHeldFormexSource = async <T>(operation: () => Promise<T>) => {
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `eu-ecj-held-formex-${sourceId}`,
    name: "Held Formex fixture",
    config: HELD_FORMEX_CONFIG,
  });
  return await withPublisherPartSource(
    createIngestionDb(applicationRoleDatabase(markRlsDatabase(db))),
    sourceId,
    operation,
  );
};

const keptBy = async (
  walk: "crawl" | "celex",
  config: Record<string, unknown> = {},
) => {
  if (walk === "crawl") {
    return (await euEcjAdapter.fetchPage(binding.date.value, config)).unwrap()
      .decisions;
  }
  return await readDecisionsByCelex({
    publisherGate: getPublisherRequestGate(),
    celexNumbers: [CELEX],
    signal: new AbortController().signal,
  });
};

test.each(["crawl", "celex"] as const)(
  "%s counts a kept-whole chain once on a decision it keeps with its Formex pending",
  async (walk) => {
    resetPublisherGateFixtures();
    servePendingFormex();
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const decisions = await keptBy(walk);
      expect(
        decisions.map(({ plainTextOutcome, observationDetail }) => [
          plainTextOutcome.type,
          observationDetail,
        ]),
      ).toEqual([["accepted", "secondary-pending"]]);
      expect(
        warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
      ).toHaveLength(1);
    } finally {
      testFetchState.restore();
      resetPublisherGateFixtures();
    }
  },
);

test.each(["crawl", "celex"] as const)(
  "%s counts nothing for a decision it discards on a held part's deferral",
  async (walk) => {
    resetPublisherGateFixtures();
    servePendingFormex();
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const kept = await Result.tryPromise({
        try: async () =>
          await withHeldFormexSource(
            async () => await keptBy(walk, HELD_FORMEX_CONFIG),
          ),
        catch: (error) => error,
      });
      // The named read refuses with the deferral; the crawl holds the
      // variant for a later page. Neither keeps the decision.
      if (walk === "celex") {
        expect(kept.isErr() && isHeldPublisherPartDeferral(kept.error)).toBe(
          true,
        );
      } else {
        expect(kept.unwrap()).toEqual([]);
      }
      expect(
        warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
      ).toHaveLength(0);
    } finally {
      testFetchState.restore();
      resetPublisherGateFixtures();
    }
  },
);

test("a Formex refresh counts a kept-whole chain once when it is taken, never when it is refused on identity", async () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);

  const refused = await refresh(`${CELEX}:fr`);
  expect(refused).toEqual({
    type: "write-rejected",
    rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
  });
  expect(
    warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
  ).toHaveLength(0);

  const taken = await refresh(`${CELEX}:en`);
  expect(taken.type).toBe("refreshed");
  expect(
    warn.mock.calls.filter(([message]) => message === KEPT_WHOLE),
  ).toHaveLength(1);
});
