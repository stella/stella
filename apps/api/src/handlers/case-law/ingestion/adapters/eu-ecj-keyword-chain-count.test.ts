import { afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { euEcjAdapter } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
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
