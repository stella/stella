import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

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
  plain:
    "<w:p><w:r><w:t>This agreement is signed in two copies.</w:t></w:r></w:p>",
} as const;

type FixtureParagraph = keyof typeof PARAGRAPHS;

const isFixtureParagraph = (name: string): name is FixtureParagraph =>
  name in PARAGRAPHS;

const FIXTURE_PARAGRAPHS = Object.entries(PARAGRAPHS).flatMap(([name, xml]) =>
  isFixtureParagraph(name) ? [{ name, xml }] : [],
);

const SOURCE = await minimalDocx(Object.values(PARAGRAPHS).join(""));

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
    { operations },
    createReviewerBridge(reviewer, { mode, revisionStamp: ACTING_STAMP }),
    { suggestChanges: DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS },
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
    outcome: Result.isError(checked) ? checked.error.reason : "passed",
  };
};

describe("checkDocxEditRevisions on engine output", () => {
  test("fixture exposes every paragraph the edits target", () => {
    expect(TARGETS.map((entry) => entry.paragraph).toSorted()).toEqual(
      FIXTURE_PARAGRAPHS.flatMap(({ name }) =>
        name === "moveSource" ? [] : [name],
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

  test("refuses tracked text the engine adds to a paragraph whose mark another author deleted", async () => {
    // The engine applies this edit and leaves the other author's pending mark
    // deletion in place, so accepting that deletion would run the new text
    // into the following paragraph.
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
    expect(result).toEqual({
      applied: 1,
      outcome: DOCX_EDIT_REVISION_FAILURES.insertionBeforeForeignMarkRemoval,
    });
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
      return Result.isError(checked) ? checked.error.reason : "passed";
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
    // Text-adding edits inside the paragraph whose mark another author
    // deleted are refused by design (see the test above), so they are not
    // generated here.
    const textTargets = TARGETS.filter(
      (entry) => entry.paragraph !== "markDeletion",
    );
    const replaceInBlock = fc
      .record({
        entry: fc.constantFrom(...textTargets),
        wordIndex: fc.nat(),
        replace: fc.constantFrom(...VOCABULARY),
      })
      .map(({ entry, wordIndex, replace }) => {
        const words = entry.text.split(/\s+/u).filter((word) => word !== "");
        return {
          type: "replaceInBlock",
          blockId: entry.blockId,
          find: words[wordIndex % words.length] ?? entry.text,
          replace,
        };
      });
    const replaceBlock = fc
      .record({
        entry: fc.constantFrom(...textTargets),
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
    const deleteBlock = fc
      .constantFrom(...TARGETS)
      .map((entry) => ({ type: "deleteBlock", blockId: entry.blockId }));
    const moveBlock = fc
      .record({
        from: fc.constantFrom(...textTargets),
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
          fc.oneof(replaceInBlock, replaceBlock, insertBlock, deleteBlock),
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
          const { outcome } = await checkEdit(operations, mode);
          expect(outcome).toBe("passed");
        },
      ),
      { numRuns: 40 },
    );
  });
});
