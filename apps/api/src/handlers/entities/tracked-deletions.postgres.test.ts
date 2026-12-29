import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import * as slimdom from "slimdom";

import { ZipArchive } from "@stll/docx-core/zip";
import { W_NS } from "@stll/docx-engine/ooxml";
import { createEmptyDocx } from "@stll/folio-core/docx/rezip";
import { FolioDocxReviewer } from "@stll/folio-core/server";

import { rootDb } from "@/api/db/root";
import { envBase } from "@/api/env-base";
import { isHttpStatusResponse } from "@/api/http/status";
import * as queue from "@/api/lib/document-processing-enqueue";
import { createFileKey } from "@/api/lib/files/utils";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { prepareEditSession } from "@/api/tests/helpers/desktop-edit-session";

const part = "word/document.xml";
const xml = async (archive: ZipArchive) =>
  (await archive.entry(part)?.text()) ?? panic("Missing document part");

const taggedText = async () => {
  const zip = await ZipArchive.read(await createEmptyDocx());
  const paragraph = [
    '<w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r>',
    '<w:customXml w:uri="urn:example" w:element="term"><w:r><w:t>Alpha</w:t></w:r></w:customXml>',
    '<w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p>',
  ].join("");
  zip.set(
    part,
    (await xml(zip)).replace("<w:body>", () => `<w:body>${paragraph}`),
  );
  return await zip.generate();
};

const review = async (bytes: Uint8Array) =>
  await FolioDocxReviewer.fromBuffer(new Uint8Array(bytes).buffer, {
    author: "stella",
  });

const deletions = async (bytes: Uint8Array) => {
  const doc = slimdom.parseXmlDocument(await xml(await ZipArchive.read(bytes)));
  return [...doc.getElementsByTagNameNS(W_NS, "del")];
};

const checkDeletedText = async (bytes: Uint8Array, text: string) => {
  const marks = await deletions(bytes);
  for (const mark of marks) {
    expect(mark.getElementsByTagNameNS(W_NS, "customXml")).toHaveLength(0);
    expect(mark.getElementsByTagNameNS(W_NS, "t")).toHaveLength(0);
  }
  return (
    marks.find((mark) =>
      [...mark.getElementsByTagNameNS(W_NS, "delText")].some(
        (node) => node.textContent === text,
      ),
    ) ?? panic("Missing tracked text")
  );
};

type Session = Awaited<ReturnType<typeof prepareEditSession>>;

const storedFile = async (
  { f, store }: Session,
  versionId: Session["document"]["entityVersionId"],
) => {
  const field = await rootDb.query.fields.findFirst({
    where: { entityVersionId: { eq: versionId } },
  });
  if (field?.content.type !== "file") {
    return panic("Missing version file");
  }
  const { id, mimeType } = field.content;
  const key = createFileKey({
    fileId: id,
    mimeType,
    organizationId: f.organizationId,
    workspaceId: f.workspaceId,
  });
  const bytes =
    store.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes ??
    panic("Missing stored bytes");
  return { id, bytes };
};

const withVersions = async (
  base: Uint8Array,
  run: (
    finish: (reviewer: FolioDocxReviewer) => Promise<Uint8Array>,
  ) => Promise<void>,
) => {
  const fixture = await prepareEditSession({ base });
  const enqueue = spyOn(
    queue,
    "enqueueDocumentProcessingRun",
  ).mockImplementation(
    committedEnqueue("enqueueDocumentProcessingRun", async () => undefined),
  );
  try {
    const original = fixture.document.entityVersionId;
    const first = await storedFile(fixture, original);
    const files = new Set([first.id]);
    await run(async (reviewer) => {
      const opened = await fixture.open({
        as: fixture.f.userId,
        onExpiry: "finalize",
      });
      const bytes = new Uint8Array(await reviewer.toBuffer());
      const saved = await fixture.save(
        opened,
        bytes,
        opened.sessionToken,
        "[]",
      );
      const result = await fixture.finish(opened, saved.rotatedSessionToken);
      if (isHttpStatusResponse(result) || result.outcome !== "finalized") {
        return panic("Expected a new version");
      }
      const next = await storedFile(fixture, result.versionId);
      expect(files.has(next.id)).toBe(false);
      files.add(next.id);
      expect(next.bytes).toEqual(bytes);
      expect(await storedFile(fixture, original)).toEqual({
        id: first.id,
        bytes: base,
      });
      expect((await fixture.read()).versions).toHaveLength(files.size);
      return next.bytes;
    });
  } finally {
    enqueue.mockRestore();
    await fixture.dispose();
  }
};

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("tracked deletions in saved versions", () => {
  for (const decision of ["accept", "reject"] as const) {
    test(`reopen a tracked deletion inside a tag and ${decision} it in a third version`, async () => {
      const base = await taggedText();
      await withVersions(base, async (finish) => {
        const editor = await review(base);
        const snapshot = editor.snapshot();
        const block =
          snapshot.blocks.find((b) => b.text.includes("Alpha")) ??
          panic("Missing tagged text");
        editor.applyOperations(
          [
            {
              id: "remove",
              type: "replaceInBlock",
              blockId: block.id,
              find: "Alpha",
              replace: "",
            },
          ],
          { snapshot, undefinedReferences: "refuse" },
        );
        const second = await finish(editor);
        const deletion = await checkDeletedText(second, "Alpha");
        expect(deletion.parentElement?.localName).toBe("customXml");
        expect(deletion.parentElement?.getAttributeNS(W_NS, "element")).toBe(
          "term",
        );
        const reopened = await review(second);
        if (decision === "accept") {
          reopened.acceptAll();
        } else {
          reopened.rejectAll();
        }
        const third = await finish(reopened);
        expect(await deletions(third)).toHaveLength(0);
        expect((await review(third)).getContent().map((b) => b.text)).toContain(
          decision === "accept" ? "Before  after" : "Before Alpha after",
        );
      });
    });
  }

  test("saving a linked content control from folio 0.109.0 preserves the original and marks its deleted text", async () => {
    const base = await Bun.file(
      new URL("fixtures/tracked-deletion-link-control.docx", import.meta.url),
    ).bytes();
    const text = "Alpha old link";
    expect(
      (await deletions(base)).flatMap((mark) =>
        [...mark.getElementsByTagNameNS(W_NS, "t")].map(
          (node) => node.textContent,
        ),
      ),
    ).toContain(text);
    await withVersions(base, async (finish) => {
      const second = await finish(await review(base));
      const mark = await checkDeletedText(second, text);
      expect(mark.parentElement?.localName).toBe("hyperlink");
      expect(mark.getElementsByTagNameNS(W_NS, "sdt")).toHaveLength(1);
      const reopened = await review(second);
      reopened.rejectAll();
      expect(reopened.getContent().map((b) => b.text)).toContain(
        "Before Alpha old link after",
      );
    });
  });
});
