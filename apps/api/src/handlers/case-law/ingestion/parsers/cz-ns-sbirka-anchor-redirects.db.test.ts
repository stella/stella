/**
 * Real write-path verification (`processDecision` on PGlite) for re-ingesting
 * every recorded `cz-ns-sbirka` page from pre-v7 markup reading (before `<br>`
 * body splitting, misnested wrapper descent, and unbolded `Z odůvodnění:`
 * heading recognition) to v7:
 * - all 6 modern / Slovak pages keep 100% of anchors unchanged (`0` moved, `0` gone);
 * - all 7 older split pages keep untouched block anchors intact and redirect
 *   every split wall-of-text anchor to its opening v7 block (`9` moved, `0` gone).
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_ANCHOR_REDIRECT } from "@stll/api-contract/case-law-anchor-redirects";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/ingestion-types";
import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import {
  CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
  CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
  readCzNsSbirkaPage,
} from "@stll/case-law-parsers/cz-ns-sbirka";
import { collapseHtmlWhitespace } from "@stll/case-law-parsers/html-whitespace";
import {
  isExcludedHtmlTag,
  visibleHtmlText,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";
import {
  type Block,
  type DocumentAst,
  type HeadingRole,
  type Inline,
  isDocumentAst,
  type ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { normalizeInlineLine } from "@stll/legal-ast/inline-line";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisionAnchorRedirects,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import {
  buildCzNsSbirkaDecision,
  czNsSbirkaAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { replayCaseLawSource } from "@/api/handlers/case-law/ingestion/replay";
import type { SafeId } from "@/api/lib/branded-types";
import { readDecisionAnchorRedirects } from "@/api/lib/case-law/decision-anchor-redirects";
import { logger } from "@/api/lib/observability/logger";
import {
  CZ_NS_SBIRKA_RECORDINGS,
  czNsSbirkaRecordedPage,
  type CzNsSbirkaRecording,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const EXPECTED_TRANSITIONS: readonly {
  postId: CzNsSbirkaRecording;
  oldBlocks: number;
  newBlocks: number;
  kept: number;
  moved: number;
}[] = [
  { postId: "5819", oldBlocks: 33, newBlocks: 33, kept: 33, moved: 0 },
  { postId: "10001", oldBlocks: 3, newBlocks: 18, kept: 2, moved: 1 },
  { postId: "9586", oldBlocks: 16, newBlocks: 16, kept: 16, moved: 0 },
  { postId: "19679", oldBlocks: 62, newBlocks: 62, kept: 62, moved: 0 },
  { postId: "13914", oldBlocks: 7, newBlocks: 97, kept: 5, moved: 2 },
  { postId: "4320", oldBlocks: 37, newBlocks: 37, kept: 37, moved: 0 },
  { postId: "15158", oldBlocks: 99, newBlocks: 99, kept: 99, moved: 0 },
  { postId: "18598", oldBlocks: 43, newBlocks: 43, kept: 43, moved: 0 },
  { postId: "14085", oldBlocks: 7, newBlocks: 19, kept: 5, moved: 2 },
  { postId: "14095", oldBlocks: 7, newBlocks: 14, kept: 6, moved: 1 },
  { postId: "14098", oldBlocks: 3, newBlocks: 19, kept: 2, moved: 1 },
  { postId: "14047", oldBlocks: 6, newBlocks: 19, kept: 5, moved: 1 },
  { postId: "14102", oldBlocks: 6, newBlocks: 19, kept: 5, moved: 1 },
];

const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();
const CENTRED_STYLE = /text-align:\s*center/iu;

const wholly = (
  element: cheerio.Cheerio<AnyNode>,
  selector: string,
): boolean => {
  if (
    collapse(visibleHtmlText(element)) === "" ||
    element.find(selector).length === 0
  ) {
    return false;
  }
  const rest = element.clone();
  rest.find(selector).remove();
  return collapse(visibleHtmlText(rest)) === "";
};

type LegacyDraft =
  | { type: "heading"; role: HeadingRole; inlines: Inline[] }
  | { type: "paragraph"; role: ParagraphRole | undefined; inlines: Inline[] };

const legacyDraftsOf = (
  $: cheerio.CheerioAPI,
  body: cheerio.Cheerio<AnyNode>,
): LegacyDraft[] => {
  const drafts: LegacyDraft[] = [];
  const visit = (node: AnyNode): void => {
    if (isText(node)) {
      drafts.push({
        type: "paragraph",
        role: undefined,
        inlines: [{ type: "text", text: node.data }],
      });
      return;
    }
    if (!isTag(node) || isExcludedHtmlTag(node.name) || node.name === "hr") {
      return;
    }
    const element = $(node);
    if (node.name === "p") {
      const inlines = walkInlines($, element, {
        scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      });
      if (
        CENTRED_STYLE.test(element.attr("style") ?? "") &&
        wholly(element, "strong, b")
      ) {
        drafts.push({ type: "heading", role: "section-heading", inlines });
      } else {
        drafts.push({
          type: "paragraph",
          role: wholly(element, "em, i") ? "apparatus" : undefined,
          inlines,
        });
      }
      return;
    }
    if (
      node.name === "div" ||
      node.name === "section" ||
      node.name === "blockquote" ||
      node.name === "ul" ||
      node.name === "ol"
    ) {
      for (const child of node.children) {
        visit(child);
      }
      return;
    }
    drafts.push({
      type: "paragraph",
      role: undefined,
      inlines: walkInlines($, element, {
        scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      }),
    });
  };
  for (const node of body.contents().toArray()) {
    visit(node);
  }
  return drafts;
};

/** Reconstructs the pre-v7 DocumentAst for a recorded page. */
const buildLegacyV6Ast = (
  textHtml: string,
  currentAst: DocumentAst,
  caseNumber: string,
): DocumentAst => {
  const $ = load(`<body>${textHtml}</body>`);
  const body = $("body");
  const heading = body.children(".detail-section__table-heading").first();
  const headingInlines = walkInlines($, heading, {
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
  });
  heading.remove();
  const drafts: LegacyDraft[] = [
    { type: "heading", role: "publisher-heading", inlines: headingInlines },
    ...legacyDraftsOf($, body),
  ];
  const printedBlocks: Block[] = [];
  let bodyStarted = false;
  for (const candidate of drafts) {
    const line = normalizeInlineLine(collapseHtmlWhitespace(candidate.inlines));
    if (collapse(line.plainText) === "") {
      continue;
    }
    const headMatter =
      candidate.type === "heading"
        ? candidate.role === "publisher-heading"
        : candidate.role === "apparatus";
    const draft =
      bodyStarted && candidate.type === "paragraph" && headMatter
        ? { ...candidate, role: undefined }
        : candidate;
    bodyStarted ||= !headMatter;
    const position = printedBlocks.length + 1;
    printedBlocks.push(
      draft.type === "heading"
        ? {
            id: `b${position}`,
            anchorId: positionalBlockAnchor({ kind: "h", ordinal: position }),
            type: "heading",
            level: 1,
            role: draft.role,
            inlines: line.inlines,
            plainText: line.plainText,
          }
        : {
            id: `b${position}`,
            anchorId: positionalBlockAnchor({ kind: "p", ordinal: position }),
            type: "paragraph",
            ...(draft.role === undefined ? {} : { role: draft.role }),
            inlines: line.inlines,
            plainText: line.plainText,
          },
    );
  }
  const blocks = courtParagraphNumbers(printedBlocks, {
    parser: "cz-ns-sbirka",
    caseNumber,
    url: currentAst.source.webUrl,
  });
  return { ...currentAst, blocks };
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let sourceId: SafeId<"caseLawSource">;
let observationSeq = 1n;

const inlineCorpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("Inline mode must not transfer packs");
    },
  },
} satisfies CaseLawCorpusDependencies;

const contract = async () =>
  sourceContractForAdapter(ADAPTER_KEYS.CZ_NS_SBIRKA);

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  const [source] = await db
    .insert(caseLawSources)
    .values({
      adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
      name: "NS Sbirka (redirect test)",
      enabled: false,
    })
    .returning({ id: caseLawSources.id });
  if (source === undefined) {
    throw new Error("Expected inserted source row");
  }
  sourceId = source.id;
});

afterAll(async () => {
  await client.close();
});

test("redirect table covers every recorded cz-ns-sbirka page", () => {
  expect(EXPECTED_TRANSITIONS.map(({ postId }) => postId)).toEqual([
    ...CZ_NS_SBIRKA_RECORDINGS,
  ]);
});

test.each(EXPECTED_TRANSITIONS)(
  "post $postId: re-ingesting v6 -> v7 through processDecision keeps $kept, moves $moved, loses 0",
  async ({ postId, oldBlocks, newBlocks, kept, moved }) => {
    const html = czNsSbirkaRecordedPage(postId);
    const currentBuilt = buildCzNsSbirkaDecision({ postId, detailHtml: html });
    if (currentBuilt === null || !isDocumentAst(currentBuilt.documentAst)) {
      throw new Error(`Expected built decision for ${postId}`);
    }
    const {
      sourceRaw: _ignoredRaw,
      sourceRawContentType: _ignoredType,
      sourceRawObjects: _ignoredObjects,
      ...v7Input
    } = currentBuilt;

    const page = readCzNsSbirkaPage(html);
    const v6Ast = buildLegacyV6Ast(
      page.textHtml ?? "",
      currentBuilt.documentAst,
      currentBuilt.caseNumber,
    );
    const v6Input = {
      ...v7Input,
      documentAst: v6Ast,
      fulltext: v6Ast.blocks.map(({ plainText }) => plainText).join("\n\n"),
      sections: v6Ast.blocks.some(({ type }) => type === "heading")
        ? sectionsFromAst(v6Ast.blocks)
        : undefined,
      rawHash: `cz-ns-sbirka-v6-${postId}`,
    };

    const firstWrite = (
      await processDecision(
        {
          input: v6Input,
          sourceId,
          scopedDb,
          corpus: inlineCorpus,
          observedAt: new Date(
            Date.UTC(2026, 10, 10, 12, 0, Number(observationSeq)),
          ),
          observationOrder: observationSeq++,
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          heldDecisionPayloadWriter: async () =>
            Result.ok(`case-law/collection/${sourceId}/${postId}-v6`),
        },
        contract,
      )
    ).unwrap();
    expect(firstWrite.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);

    const storedV6 = (
      await db
        .select({
          id: caseLawDecisions.id,
          documentAst: caseLawDecisions.documentAst,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, postId))
    ).at(0);
    if (storedV6 === undefined || !isDocumentAst(storedV6.documentAst)) {
      throw new Error(`Expected stored legacy row for ${postId}`);
    }
    const decisionId = storedV6.id;
    const oldAnchors = storedV6.documentAst.blocks.map(
      ({ anchorId }) => anchorId,
    );
    expect(oldAnchors).toHaveLength(oldBlocks);

    const secondWrite = (
      await processDecision(
        {
          input: { ...v7Input, rawHash: `cz-ns-sbirka-v7-${postId}` },
          sourceId,
          scopedDb,
          corpus: inlineCorpus,
          observedAt: new Date(
            Date.UTC(2026, 10, 10, 12, 1, Number(observationSeq)),
          ),
          observationOrder: observationSeq++,
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          heldDecisionPayloadWriter: async () =>
            Result.ok(`case-law/collection/${sourceId}/${postId}-v7`),
        },
        contract,
      )
    ).unwrap();
    expect(secondWrite.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);

    const storedV7 = (
      await db
        .select({ documentAst: caseLawDecisions.documentAst })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
    ).at(0);
    if (storedV7 === undefined || !isDocumentAst(storedV7.documentAst)) {
      throw new Error(`Expected stored v7 row for ${postId}`);
    }
    const newAnchors = storedV7.documentAst.blocks.map(
      ({ anchorId }) => anchorId,
    );
    const newAnchorSet = new Set(newAnchors);
    expect(newAnchors).toHaveLength(newBlocks);

    const storedRedirects = await db
      .select({
        fromAnchor: caseLawDecisionAnchorRedirects.fromAnchor,
        toAnchor: caseLawDecisionAnchorRedirects.toAnchor,
      })
      .from(caseLawDecisionAnchorRedirects)
      .where(eq(caseLawDecisionAnchorRedirects.decisionId, decisionId));
    expect(storedRedirects).toHaveLength(moved);

    const resolved = await db.transaction(
      async (tx) =>
        await readDecisionAnchorRedirects(testTransaction(tx), {
          decisionId,
          anchors: oldAnchors,
        }),
    );
    const movedAnchors = resolved.filter(
      ({ redirect }) => redirect.type === DECISION_ANCHOR_REDIRECT.MOVED,
    );
    const goneAnchors = resolved.filter(
      ({ redirect }) => redirect.type === DECISION_ANCHOR_REDIRECT.GONE,
    );
    const keptAnchors = resolved.filter(
      ({ anchor, redirect }) =>
        redirect.type === DECISION_ANCHOR_REDIRECT.NOT_REDIRECTED &&
        newAnchorSet.has(anchor),
    );

    expect(keptAnchors).toHaveLength(kept);
    expect(movedAnchors).toHaveLength(moved);
    expect(goneAnchors).toEqual([]);
    for (const { redirect } of movedAnchors) {
      if (redirect.type !== DECISION_ANCHOR_REDIRECT.MOVED) {
        throw new Error("Expected MOVED redirect");
      }
      expect(newAnchorSet.has(redirect.anchorId)).toBe(true);
    }
  },
);

test("replay dry run logs each edition post without text and emits a per-run count", async () => {
  const pageOf = (caseNumber: string, body: string) =>
    `<!doctype html><html><body><div class="detail-section">` +
    `<h1>Stanovisko Nejvyššího soudu ze dne 10. 5. 2025, sp. zn. ${caseNumber}</h1>` +
    `<table class="content-table"><tbody>` +
    `<tr><td>Soud:</td><td>Nejvyšší soud</td></tr>` +
    `<tr><td>Datum rozhodnutí:</td><td>10. 5. 2025</td></tr>` +
    `<tr><td>Spisová značka:</td><td>${caseNumber}</td></tr>` +
    `<tr><td>Typ rozhodnutí:</td><td>stanovisko</td></tr>` +
    `<tr><td></td><td><div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>${body}</td></tr>` +
    `</tbody></table></div></body></html>`;
  const sectionHtml = pageOf(
    "1 Ts 9901/2025",
    `<p>Č. 5</p><p>OBSAH<br>I. Úvod<br>II. Rozbor<br>III. Závěr</p>` +
      `<p>I. Úvod</p><p>Úvod.</p><p>II. Rozbor</p><p>1. Vznik</p><p>Tajný obsah.</p><p>III. Závěr</p><p>Konec.</p>`,
  );
  const singleHtml = pageOf("1 Cdo 9902/2025", `<p>Běžné rozhodnutí.</p>`);
  const raws = new Map<string, Uint8Array>();

  const seedRow = async (postId: string, html: string) => {
    const rawKey = `case-law/raw/test/${postId}`;
    const built = buildCzNsSbirkaDecision({ postId, detailHtml: html });
    if (
      built === null ||
      !isDocumentAst(built.documentAst) ||
      typeof built.sourceRaw !== "string"
    ) {
      throw new Error(`Expected built decision for ${postId}`);
    }
    raws.set(rawKey, new TextEncoder().encode(built.sourceRaw));
    const [inserted] = await db
      .insert(caseLawDecisions)
      .values({
        sourceId,
        sourceDocumentId: postId,
        caseNumber: built.caseNumber,
        court: built.court,
        country: built.country,
        language: built.language,
        decisionDate: built.decisionDate ?? null,
        decisionType: built.decisionType ?? null,
        sourceUrl: built.sourceUrl,
        documentAst: built.documentAst,
        fulltext: built.fulltext ?? "",
        metadata: built.metadata,
        parserVersion: 6,
        sourceRawS3Key: rawKey,
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      })
      .returning({ id: caseLawDecisions.id });
    if (inserted === undefined) {
      throw new Error(`Expected inserted decision for ${postId}`);
    }
    return inserted.id;
  };

  const sectionId = await seedRow("99001", sectionHtml);
  const singleId = await seedRow("99002", singleHtml);

  const warnSpy = spyOn(logger, "warn").mockImplementation(() => undefined);
  const infoSpy = spyOn(logger, "info").mockImplementation(() => undefined);
  try {
    const run = await replayCaseLawSource({
      adapter: czNsSbirkaAdapter,
      scopedDb,
      sourceId,
      readStoredRaw: async (key) =>
        await Promise.resolve(raws.get(key) ?? null),
      sourceLease: null,
      fieldPreview: false,
      bound: { type: "all" },
      pageSize: 10,
      scope: { type: "decisions", decisionIds: [sectionId, singleId] },
      corpus: inlineCorpus,
    });
    expect(run.type).toBe("ran");
    if (run.type === "ran") {
      expect(run.report.visited).toBe(2);
    }
    expect(
      infoSpy.mock.calls.filter(
        ([event]) => event === CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
      ),
    ).toEqual([
      [
        CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
        {
          source: ADAPTER_KEYS.CZ_NS_SBIRKA,
          postId: "99001",
          reason: "section-edition",
        },
      ],
    ]);
    expect(warnSpy.mock.calls.map(([event]) => event)).not.toContain(
      CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
    );
    expect(
      infoSpy.mock.calls.filter(
        ([event]) => event === CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
      ),
    ).toEqual([
      [
        CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
        {
          source: ADAPTER_KEYS.CZ_NS_SBIRKA,
          runKind: "replay-dry-run",
          count: 1,
          sectionCount: 1,
          completeCount: 0,
          visited: 2,
        },
      ],
    ]);
  } finally {
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  }
});
