import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import {
  checkDocxEditRevisions,
  DOCX_EDIT_REVISION_FAILURES,
  type DocxEditRevisionFailure,
} from "@/api/lib/docx-authoring/check-edit-revisions";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

const ACTING = "Alice Author";
const OTHER = "Bob Counsel";
const OTHER_DATE = "2026-01-05T10:00:00Z";
const ACTING_DATE = "2026-03-02T09:30:00Z";

type RevisionStamp = { id: number; author: string; date: string };

const other = (id: number): RevisionStamp => ({
  id,
  author: OTHER,
  date: OTHER_DATE,
});
const acting = (id: number): RevisionStamp => ({
  id,
  author: ACTING,
  date: ACTING_DATE,
});

const stamp = ({ id, author, date }: RevisionStamp) =>
  `w:id="${id}" w:author="${author}" w:date="${date}"`;

const run = (text: string) =>
  `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const deletedRun = (text: string) =>
  `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`;
const ins = (by: RevisionStamp, content: string) =>
  `<w:ins ${stamp(by)}>${content}</w:ins>`;
const del = (by: RevisionStamp, content: string) =>
  `<w:del ${stamp(by)}>${content}</w:del>`;
const moveFrom = (by: RevisionStamp, content: string) =>
  `<w:moveFrom ${stamp(by)}>${content}</w:moveFrom>`;
const moveTo = (by: RevisionStamp, content: string) =>
  `<w:moveTo ${stamp(by)}>${content}</w:moveTo>`;
const paragraph = (content: string) => `<w:p>${content}</w:p>`;
const markRevision = (kind: "ins" | "del" | "moveFrom", by: RevisionStamp) =>
  `<w:${kind} ${stamp(by)}/>`;
const paragraphWithMark = (marks: string, content: string) =>
  `<w:p><w:pPr><w:rPr>${marks}</w:rPr></w:pPr>${content}</w:p>`;
const formattedRun = (by: RevisionStamp, text: string) =>
  `<w:r><w:rPr><w:b/><w:rPrChange ${stamp(by)}><w:rPr/></w:rPrChange></w:rPr>` +
  `<w:t xml:space="preserve">${text}</w:t></w:r>`;

const check = async (sourceBody: string, outputBody: string) =>
  await checkDocxEditRevisions({
    source: await minimalDocx(sourceBody),
    output: await minimalDocx(outputBody),
    actingAuthor: ACTING,
  });

const expectFailure = async (
  sourceBody: string,
  outputBody: string,
  reason: DocxEditRevisionFailure,
) => {
  const result = await check(sourceBody, outputBody);
  expect(Result.isError(result) ? result.error.reason : "passed").toBe(reason);
};

const expectPass = async (sourceBody: string, outputBody: string) => {
  const result = await check(sourceBody, outputBody);
  expect(Result.isError(result) ? result.error.reason : "passed").toBe(
    "passed",
  );
};

describe("checkDocxEditRevisions", () => {
  test("passes another author's insertion split into pieces with new ids around an acting edit", async () => {
    const source = paragraph(
      run("The lessee ") + ins(other(1), run("shall promptly ")) + run("pay."),
    );
    const output = paragraph(
      run("The lessee ") +
        ins(other(7), run("shall ") + del(acting(8), deletedRun("promptly"))) +
        ins(acting(9), run("swiftly")) +
        ins(other(10), run(" ")) +
        run("pay."),
    );
    await expectPass(source, output);
  });

  test("passes adjacent pieces of one revision merged into a single element", async () => {
    const source = paragraph(
      del(other(1), deletedRun("first ")) +
        del(other(2), deletedRun("second ")) +
        run("kept."),
    );
    const output = paragraph(
      del(other(40), deletedRun("first second ")) + run("kept."),
    );
    await expectPass(source, output);
  });

  test("passes another author's revisions accepted or rejected by the edit", async () => {
    const source =
      paragraph(run("Price ") + ins(other(1), run("in euro "))) +
      paragraph(run("Term ") + del(other(2), deletedRun("of one year"))) +
      paragraphWithMark(markRevision("del", other(3)), run("Joined."));
    const output =
      paragraph(run("Price in euro ")) +
      paragraph(run("Term ")) +
      paragraph(run("Joined."));
    await expectPass(source, output);
  });

  test("passes revisions an earlier session already placed in risky positions", async () => {
    const earlier = { id: 5, author: ACTING, date: "2026-02-01T08:00:00Z" };
    const body =
      paragraph(
        del(other(1), ins(earlier, run("nested earlier")) + deletedRun(" x")),
      ) +
      paragraphWithMark(
        markRevision("del", other(2)),
        ins(earlier, run("tail")),
      );
    await expectPass(body, body);
  });

  test("refuses an acting revision re-labelled to another author", async () => {
    const source = paragraph(
      run("Notice ") + ins(other(1), run("in writing ")) + run("is due."),
    );
    await expectFailure(
      source,
      paragraph(
        run("Notice ") +
          ins(other(1), run("in writing ")) +
          ins({ id: 2, author: OTHER, date: ACTING_DATE }, run("by courier ")) +
          run("is due."),
      ),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
    // The same stamp as the existing revision: its content grows.
    await expectFailure(
      source,
      paragraph(
        run("Notice ") +
          ins(other(1), run("in writing ")) +
          ins(other(2), run("by courier ")) +
          run("is due."),
      ),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("refuses another author's deletion that gains text", async () => {
    await expectFailure(
      paragraph(del(other(1), deletedRun("old")) + run(" text")),
      paragraph(del(other(1), deletedRun("old text"))),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("refuses a new paragraph-mark deletion under another author", async () => {
    const source =
      paragraphWithMark(markRevision("del", other(1)), run("First.")) +
      paragraph(run("Second.")) +
      paragraph(run("Third."));
    await expectFailure(
      source,
      paragraphWithMark(markRevision("del", other(1)), run("First.")) +
        paragraphWithMark(markRevision("del", other(9)), run("Second.")) +
        paragraph(run("Third.")),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("passes a paragraph split that keeps another author's mark deletion on one half", async () => {
    const source =
      paragraphWithMark(
        markRevision("del", other(1)),
        run("First half second half."),
      ) + paragraph(run("Next."));
    const output =
      paragraphWithMark(markRevision("ins", acting(2)), run("First half ")) +
      paragraphWithMark(markRevision("del", other(3)), run("second half.")) +
      paragraph(run("Next."));
    await expectPass(source, output);
  });

  test("refuses acting-author text nested inside another author's moveFrom or deletion", async () => {
    const source =
      paragraph(moveFrom(other(1), run("Moved clause."))) +
      paragraph(moveTo(other(2), run("Moved clause."))) +
      paragraph(del(other(3), deletedRun("Struck words.")));
    await expectFailure(
      source,
      paragraph(
        moveFrom(
          other(1),
          run("Moved ") + ins(acting(4), run("new ")) + run("clause."),
        ),
      ) +
        paragraph(moveTo(other(2), run("Moved clause."))) +
        paragraph(del(other(3), deletedRun("Struck words."))),
      DOCX_EDIT_REVISION_FAILURES.insertionInForeignRemoval,
    );
    await expectFailure(
      source,
      paragraph(moveFrom(other(1), run("Moved clause."))) +
        paragraph(moveTo(other(2), run("Moved clause."))) +
        paragraph(
          del(other(3), deletedRun("Struck ") + ins(acting(4), run("added "))),
        ),
      DOCX_EDIT_REVISION_FAILURES.insertionInForeignRemoval,
    );
  });

  test("passes acting-author text in a paragraph whose mark alone another author deleted", async () => {
    const source =
      paragraphWithMark(markRevision("del", other(1)), run("Clause one.")) +
      paragraph(run("Clause two."));
    await expectPass(
      source,
      paragraphWithMark(
        markRevision("del", other(1)),
        run("Clause one.") + ins(acting(2), run(" Added sentence.")),
      ) + paragraph(run("Clause two.")),
    );
  });

  test("refuses acting-author text in a paragraph another author deleted in full", async () => {
    const deleted =
      paragraphWithMark(
        markRevision("del", other(1)),
        del(other(2), deletedRun("Clause one.")),
      ) + paragraph(run("Clause two."));
    await expectFailure(
      deleted,
      paragraphWithMark(
        markRevision("del", other(1)),
        del(other(2), deletedRun("Clause one.")) +
          ins(acting(3), run(" Added sentence.")),
      ) + paragraph(run("Clause two.")),
      DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph,
    );
    const moved =
      paragraphWithMark(
        markRevision("moveFrom", other(1)),
        moveFrom(other(2), run("Clause one.")),
      ) + paragraph(run("Clause two."));
    await expectFailure(
      moved,
      paragraphWithMark(
        markRevision("moveFrom", other(1)),
        moveFrom(other(2), run("Clause one.")) +
          ins(acting(3), run(" Added sentence.")),
      ) + paragraph(run("Clause two.")),
      DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph,
    );
    const empty =
      paragraphWithMark(markRevision("del", other(1)), "") +
      paragraph(run("Clause two."));
    await expectFailure(
      empty,
      paragraphWithMark(
        markRevision("del", other(1)),
        ins(acting(3), run("Added sentence.")),
      ) + paragraph(run("Clause two.")),
      DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph,
    );
  });

  test("passes acting-author text in a fully deleted paragraph when the edit also revises its mark", async () => {
    const source =
      paragraphWithMark(
        markRevision("del", other(1)),
        del(other(2), deletedRun("Clause one.")),
      ) + paragraph(run("Clause two."));
    await expectPass(
      source,
      paragraphWithMark(
        markRevision("ins", acting(4)) + markRevision("del", other(1)),
        del(other(2), deletedRun("Clause one.")) +
          ins(acting(3), run(" Added sentence.")),
      ) + paragraph(run("Clause two.")),
    );
  });

  test("passes an acting deletion inside that paragraph", async () => {
    const source =
      paragraphWithMark(markRevision("del", other(1)), run("Clause one.")) +
      paragraph(run("Clause two."));
    await expectPass(
      source,
      paragraphWithMark(
        markRevision("del", other(1)),
        run("Clause ") + del(acting(2), deletedRun("one")) + run("."),
      ) + paragraph(run("Clause two.")),
    );
  });

  test("checks run formatting changes as revision groups", async () => {
    const source = paragraph(formattedRun(other(1), "Bold words here."));
    await expectPass(
      source,
      paragraph(
        formattedRun(other(1), "Bold ") +
          del(acting(2), deletedRun("words")) +
          ins(acting(3), run("terms")) +
          formattedRun(other(4), " here."),
      ),
    );
    await expectFailure(
      source,
      paragraph(formattedRun(other(1), "Bold words here and more.")),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("counts inline objects inside another author's revision", async () => {
    await expectFailure(
      paragraph(ins(other(1), run("Tab"))),
      paragraph(ins(other(1), `<w:r><w:tab/><w:t>Tab</w:t></w:r>`)),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("reads a drawing the same with or without its compatibility wrapper", async () => {
    const MC =
      'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
    const wrapped =
      `<w:r><mc:AlternateContent ${MC}><mc:Choice Requires="wps"><w:drawing/></mc:Choice>` +
      "<mc:Fallback><w:pict/></mc:Fallback></mc:AlternateContent></w:r>";
    await expectPass(
      paragraph(ins(other(1), wrapped)),
      paragraph(ins(other(1), "<w:r><w:drawing/></w:r>")),
    );
    await expectFailure(
      paragraph(ins(other(1), wrapped)),
      paragraph(
        ins(other(1), "<w:r><w:drawing/></w:r><w:r><w:drawing/></w:r>"),
      ),
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("checks header stories as well as the body", async () => {
    const withHeader = async (headerBody: string) => {
      const base = await minimalDocx(paragraph(run("Body.")));
      const zip = await ZipArchive.read(base);
      zip.set(
        "word/header1.xml",
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          `${headerBody}</w:hdr>`,
      );
      return await zip.generate({ compression: "store" });
    };
    const result = await checkDocxEditRevisions({
      source: await withHeader(paragraph(ins(other(1), run("Draft")))),
      output: await withHeader(paragraph(ins(other(1), run("Draft final")))),
      actingAuthor: ACTING,
    });
    expect(Result.isError(result) ? result.error.reason : "passed").toBe(
      DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged,
    );
  });

  test("refuses an output whose document XML cannot be read", async () => {
    const result = await checkDocxEditRevisions({
      source: await minimalDocx(paragraph(run("Body."))),
      output: await minimalDocx("<w:p><w:r><w:t>unclosed</w:r></w:p>"),
      actingAuthor: ACTING,
    });
    expect(Result.isError(result) ? result.error.reason : "passed").toBe(
      DOCX_EDIT_REVISION_FAILURES.unreadableDocument,
    );
  });
});
