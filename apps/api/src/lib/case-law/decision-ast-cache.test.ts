import { expect, test } from "bun:test";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { readCachedDecisionAst } from "@/api/lib/case-law/decision-ast-cache";
import {
  decisionReadTiming,
  startDecisionReadTiming,
} from "@/api/lib/case-law/decision-read-timing";
import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-denied-error";
import { zstdCompress } from "@/api/lib/compression";
import {
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";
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
    const observed = async (target: typeof version) =>
      await runWithRequestIdScope(async () => {
        openRequestContext(undefined, new Request("https://example.test/"));
        startDecisionReadTiming();
        const value = await readCachedDecisionAst(target, readTombstones);
        return { value, timing: decisionReadTiming() };
      });
    const { value: first, timing } = await observed(version);
    expect(timing).toMatchObject({
      astHits: 0,
      astMisses: 1,
      astLoadMs: expect.any(Number),
    });
    expect(first).toMatchObject({ blocks: ast.blocks });
    const repeat = await observed(version);
    expect(repeat.value).toBe(first);
    expect(repeat.timing).toEqual({ astHits: 1, astMisses: 0, astLoadMs: 0 });
    expect(decisionReadTiming()).toBeUndefined();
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
    const changed = await observed(newer);
    expect(changed.value).toEqual(first);
    expect(changed.timing).toMatchObject({ astHits: 0, astMisses: 1 });
    expect(objectReads()).toHaveLength(2);
  } finally {
    store.stop();
  }
});
