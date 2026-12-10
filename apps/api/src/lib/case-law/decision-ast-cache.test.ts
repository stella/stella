import { expect, test } from "bun:test";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { readCachedDecisionAst } from "@/api/lib/case-law/decision-ast-cache";
import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-read-admission";
import { zstdCompress } from "@/api/lib/compression";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

test("a cached stored AST is reusable only by its admitted decision generation", async () => {
  const id = createSafeId<"caseLawDecision">();
  const astS3Key = `legal-corpus/documents/jurisdiction=CZE/${id}/ast.json.zst`;
  const version = {
    id,
    versionTimestamp: "2026-01-21T09:00:00.000001Z",
    astS3Key,
    contentHash: "a".repeat(64),
    redactedAt: null,
    textWithdrawnAt: null,
  };
  const ast = {
    version: 1,
    source: { system: "cz-nss", documentId: id, webUrl: "", printUrl: "" },
    metadata: {
      caseNumber: "4 As 52/2022",
      ecli: null,
      court: "Nejvyšší správní soud",
      decisionDate: "2026-01-21",
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "p1",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Kasační stížnost se zamítá." }],
        plainText: "Kasační stížnost se zamítá.",
      },
    ],
  } satisfies DocumentAst;
  const store = startFakeS3();
  try {
    store.put(
      envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
      astS3Key,
      zstdCompress(JSON.stringify(ast)),
      "application/zstd",
    );
    const objectReads = () =>
      store.requests.filter(
        ({ method, key }) => method === "GET" && key === astS3Key,
      );
    const readTombstones = async () => new Set<string>();
    const first = await readCachedDecisionAst(version, readTombstones);
    expect(first).toMatchObject({ blocks: ast.blocks });
    expect(await readCachedDecisionAst(version, readTombstones)).toBe(first);
    expect(objectReads()).toHaveLength(1);

    const withdrawn = { ...version, textWithdrawnAt: new Date("2026-01-22") };
    expect(
      await rejectionOf(readCachedDecisionAst(withdrawn, readTombstones)),
    ).toBeInstanceOf(CaseLawPayloadDeniedError);
    expect(objectReads()).toHaveLength(1);

    const newer = {
      ...version,
      versionTimestamp: "2026-01-21T09:00:00.000002Z",
    };
    expect(await readCachedDecisionAst(newer, readTombstones)).toEqual(first);
    expect(objectReads()).toHaveLength(2);
  } finally {
    store.stop();
  }
});
