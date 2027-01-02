import { panic } from "better-result";
import { zstdCompressSync } from "node:zlib";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { parseNsDecisionHtml as parseUnchecked } from "@stll/case-law-parsers/cz-ns";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawCanonicalPayload } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { observeDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  hasPreparedUsableAst,
  planDecisionProjection,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  preserveStoredTextAfterParseFailure,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { evaluateRereadGate } from "@/api/lib/case-law/reread-gate";
import { createSealedRereadRunTx } from "@/api/lib/case-law/reread-store";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";

export const rereadFixtureDigests = {
  inputDigest: "1".repeat(64),
  outputDigest: "2".repeat(64),
};

export const rereadFixtureEntries = (
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => decisionIds.map((decisionId) => ({ decisionId, ...rereadFixtureDigests }));

const parseNsDecisionHtml = guardParser(parseUnchecked);

export const replacementFixture = (
  sourceId: SafeId<"caseLawSource">,
  scopedDb: ScopedDb,
  previousText: string | { ruling: string } = "Soud žalobu zamít.",
  extra = "",
) => {
  const decisionId = createSafeId<"caseLawDecision">();
  const court =
    directoryCourtIdentities("CZE").find(
      ({ name }) => name === "Nejvyšší soud",
    ) ?? panic("Missing court");
  const sourceDocumentId = `DOC-${decisionId}`;
  const sourceUrl = `https://example.invalid/ns/${sourceDocumentId}`;
  const identity = {
    caseNumber: "26 Cdo 1980/2021",
    caseNumberType: "case-number",
    sourceDocumentId,
    court: court.name,
    courtId: court.id,
    country: "CZE",
    language: "cs",
    decisionDate: "2021-06-15",
    decisionType: "judgment",
  } as const;
  const parse = (text: string) => {
    const sourceRaw = `<html><body><table id="box-table-a"><tr><td>Soud:</td><td>Nejvyšší soud</td></tr></table><p>${text}</p></body></html>`;
    const { documentAst, fulltext } = parseNsDecisionHtml({
      documentId: sourceDocumentId,
      webUrl: sourceUrl,
      printUrl: sourceUrl,
      webHtml: "",
      printHtml: sourceRaw,
    });
    return { sourceRaw, documentAst, fulltext };
  };
  const old = parse(
    typeof previousText === "string" ? previousText : previousText.ruling,
  );
  const current = parse("Soud žalobu zamítl.");
  const rawHash = sourceFingerprint({ sourceRaw: current.sourceRaw });
  const rawKey = `case-law/raw/${sourceId}/documents/${decisionId}/payloads/${rawHash}`;
  const original = new TextEncoder().encode(current.sourceRaw);
  const input = plainTextIngestionResult({
    ...identity,
    courtId: undefined,
    fulltext: current.fulltext,
    documentAst: current.documentAst,
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    sourceUrl,
    documentUrl: sourceUrl,
    rawHash,
  });
  // The writer stabilizes anchors and adds identity metadata before hashing.
  const prepare = (value: IngestionResult) => {
    const { metadataUrlSchema, languageIdentity } =
      sourceContractForAdapter("cz-ns");
    const { observed } = observeDecision({
      input: value,
      sourceId,
      metadataUrlSchema,
    }).unwrap();
    const { preparedResult, preparedMetadata } = planDecisionProjection({
      result: observed,
      sourceId,
      sourceKey: "cz-ns",
      metadataUrlSchema,
      languageIdentity,
    }).unwrap();
    const payload = caseLawCanonicalPayload(preparedResult).unwrap();
    if (!hasPreparedUsableAst(payload.ast)) {
      return panic("Expected a complete decision");
    }
    const metadata = preserveStoredTextAfterParseFailure({
      incomingMetadata: preparedMetadata,
      storedMetadata: null,
      textFields: preparedResult.textFields,
    });
    return { payload, blocks: payload.ast.blocks, metadata };
  };
  const {
    payload: prior,
    blocks: oldBlocks,
    metadata,
  } = prepare({
    ...input,
    fulltext: old.fulltext,
    documentAst: old.documentAst,
  });
  if (typeof previousText !== "string") {
    for (const section of prior.sections ?? []) {
      section.type = "ruling";
    }
  }
  if (extra) {
    prior.text += extra;
  }
  const planned = prepare(input);
  const contentHash = corpusContentHash(prior);
  const keys = corpusKeys({
    documentId: decisionId,
    jurisdiction: identity.country,
    contentHash,
  });
  const addresses = {
    contentHash,
    textS3Key: keys.textKey,
    normalizedS3Key: keys.sectionsKey,
    astS3Key: keys.astKey,
    sourceRawS3Key: rawKey,
  };
  const row = {
    ...identity,
    ...addresses,
    id: decisionId,
    sourceId,
    sourceUrl,
    documentUrl: sourceUrl,
    slug: `seam-${decisionId}`,
    metadata,
    fulltext: prior.text,
    sections: prior.sections,
    documentAst: prior.ast,
    sourceHash: rawHash,
    corpusMirrorStatus: "settled",
    sourceObservationOrder: 10n,
  } as const;
  const fields = {
    ...identity,
    judge: null,
    ecli: null,
    sheetNumber: null,
    metadata,
  };
  const gateInput = {
    source: "cz-ns",
    rawKey,
    rawBytes: original,
    oldRow: {
      ...fields,
      ...addresses,
      id: decisionId,
      redactedAt: null,
      withdrawnAt: null,
      retiredAt: null,
      blocks: oldBlocks,
    },
    newDoc: {
      ...fields,
      metadata: planned.metadata,
      blocks: planned.blocks,
      contentHash: corpusContentHash(planned.payload),
    },
  };
  const gate = evaluateRereadGate(gateInput);
  const corpus = {
    mode: "off",
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: () => panic("An inline decision must not transfer packs"),
    },
    readBytes: {
      readObject: async ({ key }) => {
        const value = () => {
          switch (key) {
            case keys.astKey:
              return JSON.stringify(prior.ast);
            case keys.textKey:
              return prior.text ?? "";
            case keys.sectionsKey:
              return JSON.stringify(prior.sections);
            default:
              return panic("Unexpected corpus read");
          }
        };
        return await Promise.resolve(
          new Uint8Array(zstdCompressSync(Buffer.from(value()))),
        );
      },
    },
  } satisfies CaseLawCorpusDependencies;
  const base = {
    sourceId,
    decisionId,
    sourceRawS3Key: rawKey,
    input,
    scopedDb,
    corpus,
    observedAt: new Date("2026-12-26T12:00:00Z"),
    observationOrder: 20n,
  };
  const protect = async () => {
    const { runId } = await scopedDb(
      async (tx) =>
        await createSealedRereadRunTx(tx, {
          sourceId,
          parserVersion: 1,
          entries: rereadFixtureEntries([decisionId]),
        }),
    );
    return {
      ...base,
      mode: "reread",
      item: { runId, seq: 1 },
      original,
      prior,
      gate,
    } as const;
  };
  return { row, gateInput, base, protect, prepare };
};
