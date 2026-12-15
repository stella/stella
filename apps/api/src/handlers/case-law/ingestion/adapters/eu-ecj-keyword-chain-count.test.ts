import { afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";

import {
  ecjRawParts,
  euEcjAdapter,
  refreshEcjStoredFormex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import type { EcjSparqlBinding } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { logger } from "@/api/lib/observability/logger";

afterEach(() => {
  mock.restore();
});

const KEPT_WHOLE = "case_law.ingestion.keyword_chain_kept_whole";

const reparseChain = async (chain: string) => {
  const html = `<body><p class="C71Indicateur">${chain}</p><p class="C01PointnumeroteAltN"><a name="point1">1</a> The application is dismissed.</p></body>`;
  const reparse = euEcjAdapter.reparseStoredRaw;
  if (reparse === undefined) {
    expect.unreachable("The EU Court source must support stored replay");
  }
  return await reparse({
    raw: new TextEncoder().encode(encodeSourceRawEnvelope({ document: html })),
    contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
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
