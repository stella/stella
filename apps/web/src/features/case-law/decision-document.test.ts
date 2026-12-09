import { describe, expect, mock, test } from "bun:test";

import {
  type DocumentAst,
  parseDocumentAst,
} from "@stll/legal-ast/document-ast";
import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";

import { publicDecisionFixture } from "@/__fixtures__/route-shell/route-shell-public-fixtures";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";

import { headDecisionDocument } from "./decision-document";

const paragraph = (index: number) => ({
  type: "paragraph" as const,
  id: `b-${index}`,
  plainText: `Paragraph ${index}`,
  anchorId: `p-${index}`,
  inlines: [{ type: "text" as const, text: `Paragraph ${index}` }],
});

const ast = {
  version: 1,
  source: { system: "", documentId: "", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [paragraph(1), paragraph(2), paragraph(3)],
} satisfies DocumentAst;

// A page read of a long decision: its first two blocks, then a later heading
// the outline carries.
const headRead: PublicCaseLawDecision = {
  ...publicDecisionFixture,
  documentAst: ast,
  documentWindow: {
    kind: DOCUMENT_WINDOW_KIND.head,
    headBlockCount: 2,
    blockCount: 40,
    fulltextLength: null,
    outlineComplete: true,
  },
};

const shownAnchors = (decision: PublicCaseLawDecision) =>
  parseDocumentAst(decision.documentAst)?.blocks.map(
    ({ anchorId }) => anchorId,
  );

describe("headDecisionDocument", () => {
  test("a whole read whose text storage refused keeps the head and offers the read again", () => {
    const retry = mock(async () => undefined);
    const refused: PublicCaseLawDecision = {
      ...publicDecisionFixture,
      documentAst: null,
      documentPending: true,
      documentReadFailed: true,
    };
    const shown = headDecisionDocument(headRead, {
      type: "items",
      items: refused,
      retry,
    });

    expect(shownAnchors(shown.decision)).toEqual(["p-1", "p-2"]);
    expect(shown.rest.type).toBe("failed");
    if (shown.rest.type !== "failed") {
      return;
    }
    shown.rest.retry();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  test("a whole read with its text replaces the head", () => {
    const whole: PublicCaseLawDecision = {
      ...publicDecisionFixture,
      documentAst: ast,
    };
    expect(
      headDecisionDocument(headRead, {
        type: "items",
        items: whole,
        retry: mock(async () => undefined),
      }),
    ).toEqual({ decision: whole, rest: { type: "complete" } });
  });

  test("the head shows while the whole read loads, and stays when it fails", () => {
    const loading = headDecisionDocument(headRead, { type: "pending" });
    expect(shownAnchors(loading.decision)).toEqual(["p-1", "p-2"]);
    expect(loading.rest).toEqual({ type: "loading" });

    const failed = headDecisionDocument(headRead, {
      type: "error",
      retry: mock(async () => undefined),
    });
    expect(shownAnchors(failed.decision)).toEqual(["p-1", "p-2"]);
    expect(failed.rest.type).toBe("failed");
  });
});
