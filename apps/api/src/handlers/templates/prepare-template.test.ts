import { describe, expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";
import { rejectionOf } from "@stll/property-testing/rejection";

import { deriveManifestFromDocx } from "@/api/lib/docx/derived-manifest";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { wireTemplateStories } from "@/api/tests/helpers/template-stories";

import { prepareTemplateFromDocument } from "./prepare-template";

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

const makeDocx = async (paragraphs: string[]): Promise<ScannedFile> => {
  const para = (text: string) =>
    `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map(para).join("")}<w:sectPr/></w:body></w:document>`;
  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", CONTENT_TYPES);
  zip.set("_rels/.rels", RELS);
  zip.set("word/document.xml", doc);
  return testDocxFile(await zip.generate({ compression: "store" }));
};

const MALFORMED_MARKUP = {
  _tag: "XmlResourceLimitError",
  message: "XML resource preflight could not safely scan malformed markup",
};

describe("prepareTemplateFromDocument", () => {
  test("rewrites suggested literals as markers that carry their configuration", async () => {
    const file = await makeDocx([
      "Granted by MODRZEW INWESTYCJE Sp. z o.o.",
      "Scope: registration matters",
    ]);

    const {
      file: out,
      fields,
      unapplied,
    } = await prepareTemplateFromDocument({
      file,
      suggest: async () => [
        {
          literalText: "MODRZEW INWESTYCJE Sp. z o.o.",
          fieldPath: "company.name",
        },
        {
          literalText: "registration matters",
          fieldPath: "scope",
          aiPrompt: "Draft the scope of this power of attorney",
        },
      ],
    });

    expect(unapplied).toEqual([]);
    expect(fields.map((f) => f.path)).toEqual(["company.name", "scope"]);
    expect(fields.find((f) => f.path === "scope")?.aiPrompt).toBe(
      "Draft the scope of this power of attorney",
    );

    // The prepared bytes are the only record of the configuration, so the
    // manifest they declare has to name the same fields.
    const declared = await deriveManifestFromDocx(out);
    expect(declared.fields.map((field) => field.path)).toEqual([
      "company.name",
      "scope",
    ]);
    expect(
      declared.fields.find((field) => field.path === "scope")?.aiPrompt,
    ).toBe("Draft the scope of this power of attorney");

    const zip = await ZipArchive.read(out.bytes);
    const docEntry = zip.entry("word/document.xml");
    const xml = docEntry ? await docEntry.text() : "";
    expect(xml).toMatch(/\{\{\s*company\.name\s*\}\}/u);
    // The instruction rides in the marker, which is the only store there is.
    expect(xml).toContain('ai("Draft the scope of this power of attorney")');
    expect(xml).not.toContain("MODRZEW INWESTYCJE");
  });

  test("returns the original document untouched when nothing is suggested", async () => {
    const file = await makeDocx(["A plain paragraph."]);
    const { fields, unapplied } = await prepareTemplateFromDocument({
      file,
      suggest: async () => [],
    });
    expect(fields).toEqual([]);
    expect(unapplied).toEqual([]);
  });

  test("a malformed referenced header refuses preparation before any suggestions", async () => {
    const file = await makeDocx(["Granted by Acme Ltd."]);
    const zip = await ZipArchive.read(file.bytes);
    zip.set(
      "word/header1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Acme</w:hdr>`,
    );
    await wireTemplateStories(zip);
    const incomplete = testDocxFile(
      await zip.generate({ compression: "store" }),
    );
    let suggestCalls = 0;
    const rejection = await rejectionOf(
      prepareTemplateFromDocument({
        file: incomplete,
        suggest: async () => {
          suggestCalls += 1;
          return [{ literalText: "Acme Ltd.", fieldPath: "company.name" }];
        },
      }),
    );
    expect(rejection).toMatchObject(MALFORMED_MARKUP);
    expect(suggestCalls).toBe(0);
  });

  test("refuses a document whose main part cannot be read, before any suggestion", async () => {
    const file = await makeDocx(["Granted by Acme Ltd."]);
    const zip = await ZipArchive.read(file.bytes);
    const documentXml = await zip.entry("word/document.xml")?.text();
    if (documentXml === undefined) {
      throw new Error("Fixture has no main document part");
    }
    zip.set(
      "word/document.xml",
      documentXml.replace("<w:sectPr/>", "<w:p><w:r><w:t>Acme<w:sectPr/>"),
    );
    const unreadable = testDocxFile(
      await zip.generate({ compression: "store" }),
    );
    let suggestCalls = 0;

    const rejection: unknown = await rejectionOf(
      prepareTemplateFromDocument({
        file: unreadable,
        suggest: async () => {
          suggestCalls += 1;
          return [{ literalText: "Acme Ltd.", fieldPath: "company.name" }];
        },
      }),
    );

    expect(rejection).toMatchObject(MALFORMED_MARKUP);
    expect(suggestCalls).toBe(0);
  });

  test("propagates a suggest() rejection instead of swallowing it", async () => {
    // prepareTemplateFromDocument stays a thin pass-through: the decision to
    // degrade a model-call failure to an empty list (or surface it) belongs
    // to the injected `suggest`, not to this function — see prepare.ts's
    // `suggestTemplateFieldsOrEmpty`-backed suggest callback.
    const file = await makeDocx(["A plain paragraph."]);
    const failure = new Error("provider unavailable");

    // .rejects.toThrow trips type-aware lint (bun-types declares it void) and
    // can report a spurious unhandled-rejection warning; capture explicitly.
    const rejection: unknown = await Promise.allSettled([
      prepareTemplateFromDocument({
        file,
        suggest: async () => {
          throw failure;
        },
      }),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );

    expect(rejection).toBe(failure);
  });
});
