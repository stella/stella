import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS } from "@stll/api-contract/chat-docx-suggestions";
import { ZipArchive } from "@stll/docx-core/zip";
import { createReviewerBridge, executeFolioToolCall } from "@stll/folio-agents";
import {
  type FolioAIEditApplyMode,
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";
import { assertProperty } from "@stll/property-testing";

import { SUGGEST_CHANGES_TOOL_NAME } from "@/api/handlers/chat/tools/folio-agent-tools";
import {
  checkDocxEditRevisions,
  DOCX_EDIT_REVISION_FAILURES,
} from "@/api/lib/docx-authoring/check-edit-revisions";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

const ACTING = "Alice Author";
const ACTING_STAMP = { date: "2026-03-02T09:30:00Z", idSeed: 500 } as const;
const OTHER = 'w:author="Bob Counsel" w:date="2026-01-05T10:00:00Z"';
const SECOND_OTHER = 'w:author="Dana Reviewer" w:date="2026-01-20T14:15:00Z"';
const EARLIER_ACTING = 'w:author="Alice Author" w:date="2026-02-01T08:00:00Z"';
/** Stamps the engine normalises on write: no author, padding. */
const UNSIGNED = 'w:author="" w:date="2026-01-10T11:00:00Z"';
const PADDED = 'w:author=" Bob Counsel " w:date=" 2026-01-05T10:00:00Z "';

const PARAGRAPHS = {
  insertion:
    '<w:p><w:r><w:t xml:space="preserve">The lessee shall pay </w:t></w:r>' +
    `<w:ins w:id="1" ${OTHER}><w:r><w:t xml:space="preserve">the agreed rent monthly </w:t></w:r></w:ins>` +
    "<w:r><w:t>into the account of the lessor.</w:t></w:r></w:p>",
  deletion:
    '<w:p><w:r><w:t xml:space="preserve">Notice must be given </w:t></w:r>' +
    `<w:del w:id="2" ${OTHER}><w:r><w:delText xml:space="preserve">at least thirty days </w:delText></w:r></w:del>` +
    "<w:r><w:t>before the term ends.</w:t></w:r></w:p>",
  markDeletion:
    `<w:p><w:pPr><w:rPr><w:del w:id="3" ${OTHER}/></w:rPr></w:pPr>` +
    "<w:r><w:t>Either party may terminate this agreement</w:t></w:r></w:p>",
  afterMarkDeletion:
    "<w:p><w:r><w:t>by written notice to the other party.</w:t></w:r></w:p>",
  fullDeletion:
    `<w:p><w:pPr><w:rPr><w:del w:id="10" ${OTHER}/></w:rPr></w:pPr>` +
    `<w:del w:id="11" ${OTHER}><w:r><w:delText>The deposit is forfeited on late payment.</w:delText></w:r></w:del></w:p>`,
  moveSource:
    `<w:p><w:moveFromRangeStart w:id="4" w:name="move1" ${SECOND_OTHER}/>` +
    `<w:moveFrom w:id="5" ${SECOND_OTHER}><w:r><w:t>Disputes go to the courts of Brno.</w:t></w:r></w:moveFrom>` +
    '<w:moveFromRangeEnd w:id="4"/></w:p>',
  moveTarget:
    '<w:p><w:r><w:t xml:space="preserve">Governing law is Czech law. </w:t></w:r>' +
    `<w:moveToRangeStart w:id="6" w:name="move1" ${SECOND_OTHER}/>` +
    `<w:moveTo w:id="7" ${SECOND_OTHER}><w:r><w:t>Disputes go to the courts of Brno.</w:t></w:r></w:moveTo>` +
    '<w:moveToRangeEnd w:id="6"/></w:p>',
  formatting:
    `<w:p><w:r><w:rPr><w:b/><w:rPrChange w:id="8" ${SECOND_OTHER}><w:rPr/></w:rPrChange></w:rPr>` +
    "<w:t>Confidential information stays confidential.</w:t></w:r></w:p>",
  earlierActing:
    '<w:p><w:r><w:t xml:space="preserve">Payment is due </w:t></w:r>' +
    `<w:ins w:id="9" ${EARLIER_ACTING}><w:r><w:t xml:space="preserve">within fourteen days </w:t></w:r></w:ins>` +
    "<w:r><w:t>of the invoice.</w:t></w:r></w:p>",
  unsigned:
    '<w:p><w:r><w:t xml:space="preserve">The lessor keeps </w:t></w:r>' +
    `<w:ins w:id="12" ${UNSIGNED}><w:r><w:t xml:space="preserve">one set of keys </w:t></w:r></w:ins>` +
    `<w:del w:id="13" ${PADDED}><w:r><w:delText xml:space="preserve">and a spare </w:delText></w:r></w:del>` +
    "<w:r><w:t>for emergencies.</w:t></w:r></w:p>",
  tableCell:
    '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/></w:tblPr><w:tblGrid><w:gridCol w:w="9000"/></w:tblGrid>' +
    '<w:tr><w:tc><w:tcPr><w:tcW w:w="9000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t xml:space="preserve">Monthly rent amounts to </w:t></w:r>' +
    `<w:ins w:id="14" ${OTHER}><w:r><w:t xml:space="preserve">twelve hundred euro </w:t></w:r></w:ins>` +
    `<w:del w:id="15" ${SECOND_OTHER}><w:r><w:delText xml:space="preserve">payable in cash </w:delText></w:r></w:del>` +
    "<w:r><w:t>per calendar month.</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
  plain:
    "<w:p><w:r><w:t>This agreement is signed in two copies.</w:t></w:r></w:p>",
} as const;

/** A header with another author's pending change, which no edit targets. */
const HEADER =
  '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:p><w:r><w:t xml:space="preserve">Lease agreement </w:t></w:r>' +
  `<w:ins w:id="16" ${OTHER}><w:r><w:t>draft two</w:t></w:r></w:ins></w:p></w:hdr>`;
const R_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const HEADER_SECTION = `<w:sectPr><w:headerReference xmlns:r="${R_NS}" w:type="default" r:id="rIdHeader1"/></w:sectPr>`;

type FixtureParagraph = keyof typeof PARAGRAPHS;

const isFixtureParagraph = (name: string): name is FixtureParagraph =>
  name in PARAGRAPHS;

const FIXTURE_PARAGRAPHS = Object.entries(PARAGRAPHS).flatMap(([name, xml]) =>
  isFixtureParagraph(name) ? [{ name, xml }] : [],
);

const withHeader = async (body: Uint8Array) => {
  const zip = await ZipArchive.read(body);
  zip.set(
    "[Content_Types].xml",
    (
      (await zip.entry("[Content_Types].xml")?.text()) ??
      panic("The fixture has no content types")
    ).replace(
      "</Types>",
      '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>',
    ),
  );
  zip.set(
    "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rIdHeader1" Type="${R_NS}/header" Target="header1.xml"/>` +
      "</Relationships>",
  );
  zip.set("word/header1.xml", HEADER);
  return await zip.generate({ compression: "store" });
};

const SOURCE_VERSION = "fixture-version";
const SOURCE = await withHeader(
  await minimalDocx(Object.values(PARAGRAPHS).join("") + HEADER_SECTION),
);

type Target = { blockId: string; text: string; paragraph: FixtureParagraph };

/** Content blocks of the fixture, keyed back to the paragraph they show. */
const TARGETS: readonly Target[] = (
  await FolioDocxReviewer.fromBuffer(new Uint8Array(SOURCE).buffer)
)
  .snapshot()
  .blocks.filter(isFolioAIContentBlock)
  .flatMap((block) => {
    const fixture = FIXTURE_PARAGRAPHS.find(({ xml }) =>
      xml.includes(block.text.slice(0, 12)),
    );
    return fixture === undefined
      ? []
      : [{ blockId: block.id, text: block.text, paragraph: fixture.name }];
  });

const target = (paragraph: FixtureParagraph): Target =>
  TARGETS.find((entry) => entry.paragraph === paragraph) ??
  panic(`The fixture has no block for ${paragraph}`);

/** Applies one `suggest_changes` batch as auto-apply does and returns both documents. */
const applyEdit = async (
  operations: Record<string, unknown>[],
  mode: FolioAIEditApplyMode,
) => {
  const reviewer = await FolioDocxReviewer.fromBuffer(
    new Uint8Array(SOURCE).buffer,
    { author: ACTING },
  );
  const executed = executeFolioToolCall(
    SUGGEST_CHANGES_TOOL_NAME,
    { operations, documentVersion: SOURCE_VERSION },
    createReviewerBridge(reviewer, {
      mode,
      revisionStamp: ACTING_STAMP,
      getDocumentVersion: () => SOURCE_VERSION,
    }),
    {
      suggestChanges: {
        ...DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS,
        documentVersion: { current: SOURCE_VERSION },
      },
    },
  );
  if (!executed.ok) {
    return panic(`The edit batch was rejected: ${executed.error}`);
  }
  return {
    applied: executed.result.applied.length,
    output: await reviewer.toBuffer(),
  };
};

const checkEdit = async (
  operations: Record<string, unknown>[],
  mode: FolioAIEditApplyMode,
) => {
  const { applied, output } = await applyEdit(operations, mode);
  const checked = await checkDocxEditRevisions({
    source: SOURCE,
    output,
    actingAuthor: ACTING,
  });
  return {
    applied,
    outcome: Result.isError(checked) ? checked.error.error.reason : "passed",
  };
};

describe("checkDocxEditRevisions on engine output", () => {
  test("fixture exposes every paragraph with visible text as an edit target", () => {
    // Paragraphs another author deleted in full have no visible text, so the
    // engine offers no block inside them to edit.
    expect(TARGETS.map((entry) => entry.paragraph).toSorted()).toEqual(
      FIXTURE_PARAGRAPHS.flatMap(({ name }) =>
        name === "moveSource" || name === "fullDeletion" ? [] : [name],
      ).toSorted(),
    );
  });

  for (const mode of ["tracked-changes", "direct"] as const) {
    test(`passes ${mode} edits inside and next to other authors' changes`, async () => {
      const result = await checkEdit(
        [
          {
            type: "replaceInBlock",
            blockId: target("insertion").blockId,
            find: "agreed rent",
            replace: "fixed rent",
          },
          {
            type: "replaceInBlock",
            blockId: target("deletion").blockId,
            find: "given before",
            replace: "served before",
          },
          {
            type: "replaceInBlock",
            blockId: target("afterMarkDeletion").blockId,
            find: "written notice",
            replace: "registered letter",
          },
          {
            type: "replaceInBlock",
            blockId: target("moveTarget").blockId,
            find: "courts of Brno",
            replace: "courts of Prague",
          },
          {
            type: "replaceInBlock",
            blockId: target("formatting").blockId,
            find: "stays confidential",
            replace: "remains secret",
          },
          {
            type: "replaceInBlock",
            blockId: target("earlierActing").blockId,
            find: "fourteen",
            replace: "thirty",
          },
          {
            type: "insertAfterBlock",
            blockId: target("markDeletion").blockId,
            text: "A new clause on assignment.",
          },
          {
            type: "deleteBlock",
            blockId: target("plain").blockId,
          },
        ],
        mode,
      );
      expect(result).toEqual({ applied: 8, outcome: "passed" });
    });
  }

  test("passes a tracked edit in a paragraph whose mark alone another author deleted", async () => {
    const result = await checkEdit(
      [
        {
          type: "replaceInBlock",
          blockId: target("markDeletion").blockId,
          find: "terminate",
          replace: "end",
        },
      ],
      "tracked-changes",
    );
    expect(result).toEqual({ applied: 1, outcome: "passed" });
  });

  test("passes an edit next to revisions whose author or date the engine normalises", async () => {
    const operations = [
      {
        type: "replaceInBlock",
        blockId: target("unsigned").blockId,
        find: "emergencies",
        replace: "urgent repairs",
      },
    ];
    const { output } = await applyEdit(operations, "tracked-changes");
    const zip = await ZipArchive.read(output);
    const xml =
      (await zip.entry("word/document.xml")?.text()) ??
      panic("The edited document has no main part");
    // Every edit also re-reads the header and its pending change.
    expect(await zip.entry("word/header1.xml")?.text()).toContain(
      'w:author="Bob Counsel"',
    );
    // The fixture must reach the fault: the engine rewrote the stamps.
    expect(xml).toContain('w:author="Unknown"');
    expect(xml).not.toContain('w:author=" Bob Counsel "');
    expect(await checkEdit(operations, "tracked-changes")).toEqual({
      applied: 1,
      outcome: "passed",
    });
  });

  test("passes a new acting-author comment and refuses it re-attributed to another author", async () => {
    const operations = [
      {
        type: "commentOnBlock",
        blockId: target("insertion").blockId,
        comment: { text: "Confirm the rent with the lessor." },
      },
    ];
    expect(await checkEdit(operations, "tracked-changes")).toEqual({
      applied: 1,
      outcome: "passed",
    });
    const { output } = await applyEdit(operations, "tracked-changes");
    const zip = await ZipArchive.read(output);
    const xml =
      (await zip.entry("word/comments.xml")?.text()) ??
      panic("The edited document has no comments part");
    const author = `w:author="${ACTING}"`;
    // The fixture must reach the fault: the edit wrote an acting comment.
    expect(xml).toContain(author);
    zip.set(
      "word/comments.xml",
      xml.replaceAll(author, () => 'w:author="Bob Counsel"'),
    );
    const checked = await checkDocxEditRevisions({
      source: SOURCE,
      output: await zip.generate({ compression: "store" }),
      actingAuthor: ACTING,
    });
    expect(
      Result.isError(checked) ? checked.error.error.reason : "passed",
    ).toBe(DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged);
  });

  test("refuses engine output whose new revisions are re-labelled to another author", async () => {
    const { output } = await applyEdit(
      [
        {
          type: "replaceInBlock",
          blockId: target("plain").blockId,
          find: "two copies",
          replace: "three copies",
        },
      ],
      "tracked-changes",
    );
    const zip = await ZipArchive.read(output);
    const xml =
      (await zip.entry("word/document.xml")?.text()) ??
      panic("The edited document has no main part");
    const actingStamp = `w:author="${ACTING}" w:date="${ACTING_STAMP.date}"`;
    // The fixture must reach the fault: the edit wrote acting revisions.
    expect(xml).toContain(actingStamp);
    const relabel = async (stamp: string) => {
      zip.set(
        "word/document.xml",
        xml.replaceAll(actingStamp, () => stamp),
      );
      const checked = await checkDocxEditRevisions({
        source: SOURCE,
        output: await zip.generate({ compression: "store" }),
        actingAuthor: ACTING,
      });
      return Result.isError(checked) ? checked.error.error.reason : "passed";
    };
    expect(await relabel(OTHER)).toBe(
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
    expect(
      await relabel(`w:author="Bob Counsel" w:date="${ACTING_STAMP.date}"`),
    ).toBe(DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged);
  });

  test("engine edits keep every tracked-change invariant", async () => {
    const VOCABULARY = [
      "amended",
      "forthwith",
      "the Lessor",
      "§ 4 odst. 2",
      "„in writing“",
      "zwölf Monate",
    ] as const;
    const replaceInBlock = fc
      .record({
        entry: fc.constantFrom(...TARGETS),
        wordIndex: fc.nat(),
        replace: fc.constantFrom(...VOCABULARY),
      })
      .map(({ entry, wordIndex, replace }) => {
        const words = entry.text.split(/\s+/u).filter((word) => word !== "");
        const uniqueWords = words.filter(
          (word) => entry.text.indexOf(word) === entry.text.lastIndexOf(word),
        );
        const candidates = uniqueWords.length > 0 ? uniqueWords : [entry.text];
        return {
          type: "replaceInBlock",
          blockId: entry.blockId,
          find: candidates[wordIndex % candidates.length] ?? entry.text,
          replace,
        };
      });
    const replaceBlock = fc
      .record({
        entry: fc.constantFrom(...TARGETS),
        text: fc.constantFrom(...VOCABULARY),
      })
      .map(({ entry, text }) => ({
        type: "replaceBlock",
        blockId: entry.blockId,
        text,
      }));
    const insertBlock = fc
      .record({
        entry: fc.constantFrom(...TARGETS),
        side: fc.constantFrom("insertAfterBlock", "insertBeforeBlock"),
        text: fc.constantFrom(...VOCABULARY),
      })
      .map(({ entry, side, text }) => ({
        type: side,
        blockId: entry.blockId,
        text,
      }));
    const commentOnBlock = fc
      .record({
        entry: fc.constantFrom(...TARGETS),
        text: fc.constantFrom(...VOCABULARY),
      })
      .map(({ entry, text }) => ({
        type: "commentOnBlock",
        blockId: entry.blockId,
        comment: { text },
      }));
    const deleteBlock = fc
      .constantFrom(...TARGETS)
      .map((entry) => ({ type: "deleteBlock", blockId: entry.blockId }));
    const moveBlock = fc
      .record({
        from: fc.constantFrom(...TARGETS),
        to: fc.constantFrom(...TARGETS),
      })
      .filter(({ from, to }) => from.blockId !== to.blockId)
      .map(({ from, to }) => [
        { type: "deleteBlock", blockId: from.blockId, moveId: "m1" },
        {
          type: "insertAfterBlock",
          blockId: to.blockId,
          text: from.text,
          moveId: "m1",
        },
      ]);
    const batch = fc.oneof(
      fc
        .array(
          fc.oneof(
            replaceInBlock,
            replaceBlock,
            insertBlock,
            commentOnBlock,
            deleteBlock,
          ),
          {
            minLength: 1,
            maxLength: 3,
          },
        )
        // One operation per block: a second edit to a block the batch already
        // changed is skipped by the engine as stale.
        .map((operations) =>
          operations.filter(
            (operation, index) =>
              operations.findIndex(
                (other) => other.blockId === operation.blockId,
              ) === index,
          ),
        ),
      moveBlock,
    );

    await assertProperty(
      "engine edits keep every tracked-change invariant",
      fc.asyncProperty(
        batch,
        fc.constantFrom("tracked-changes", "direct"),
        async (operations, mode) => {
          const { applied, outcome } = await checkEdit(operations, mode);
          // A batch the engine skipped entirely would pass vacuously.
          expect(applied).toBeGreaterThan(0);
          expect(outcome).toBe("passed");
        },
      ),
      { numRuns: 40 },
    );
  });
});
