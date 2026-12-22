import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { readDocxZip, ZipArchive } from "@stll/docx-core/zip";

import { compileLegalSourceDraftToDocx } from "./legal-source";
import { applyDocumentLetterhead, validateLetterhead } from "./letterhead";
import { markdownToStellaDocx } from "./markdown";

const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const rel =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const logo =
  '<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="100000" cy="100000"/><wp:docPr id="1" name="Mark"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="mark"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
const logoBytes = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
);
const row = (...cells: string[]) =>
  `<w:tbl><w:tr>${cells.map((text) => `<w:tc>${paragraph(text)}</w:tc>`).join("")}</w:tr></w:tbl>`;
const layouts = [
  {
    name: "centred judicial crest",
    header: `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>${logo}<w:r><w:t>North Bench</w:t></w:r></w:p>`,
  },
  {
    name: "legal aid practice contacts",
    header: row("River Legal Aid", "Housing Unit"),
  },
  {
    name: "bar committee officers",
    header:
      paragraph("Law Committee") + paragraph("Chair") + paragraph("Secretary"),
  },
  {
    name: "three-column civil rights masthead",
    header: row("Rights Clinic", "Hill Street", "Intake Line"),
  },
  {
    name: "public law office seal",
    header: `<w:p>${logo}<w:r><w:tab/><w:t>Legal Office</w:t></w:r></w:p>`,
  },
  {
    name: "firm references and regulatory footer",
    header: row("North Quay LLP", "Our reference", "Direct line"),
    footer: "Regulated practice 123",
  },
];

async function stationery(
  header: string,
  options: {
    external?: boolean;
    multiple?: boolean;
    footer?: string | undefined;
  } = {},
) {
  const zip = new ZipArchive();
  zip.set(
    "_rels/.rels",
    `<Relationships xmlns="${pkg}"><Relationship Id="root" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.set(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/branding.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>'.replace(
      "</Types>",
      () =>
        options.footer
          ? '<Override PartName="/word/regulatory.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>'
          : "</Types>",
    ),
  );
  zip.set(
    "word/document.xml",
    `<w:document xmlns:w="${w}" xmlns:r="${rel}"><w:body>${paragraph("Donor draft")}${options.multiple ? "<w:p><w:pPr><w:sectPr/></w:pPr></w:p>" : ""}<w:sectPr><w:headerReference w:type="default" r:id="header"/>${options.footer ? '<w:footerReference w:type="default" r:id="footer"/>' : ""}<w:pgMar w:top="1960" w:header="520"/></w:sectPr></w:body></w:document>`,
  );
  zip.set(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${pkg}"><Relationship Id="header" Type="${rel}/header" Target="branding.xml"/>${options.footer ? `<Relationship Id="footer" Type="${rel}/footer" Target="regulatory.xml"/>` : ""}</Relationships>`,
  );
  zip.set(
    "word/branding.xml",
    `<w:hdr xmlns:w="${w}" xmlns:r="${rel}">${header}</w:hdr>`,
  );
  if (options.footer) {
    zip.set(
      "word/regulatory.xml",
      `<w:ftr xmlns:w="${w}">${paragraph(options.footer)}</w:ftr>`,
    );
  }
  zip.set("word/unrelated.xml", "<unused/>");
  if (header.includes(logo)) {
    zip.set(
      "word/_rels/branding.xml.rels",
      `<Relationships xmlns="${pkg}"><Relationship Id="mark" Type="${rel}/image" ${options.external ? 'TargetMode="External" Target="https://invalid.test/image.png"' : 'Target="media/mark.png"'}/></Relationships>`,
    );
    zip.set("word/media/mark.png", logoBytes);
  }
  return zip.generate();
}

describe("organization letterhead", () => {
  for (const { name, header, footer } of layouts) {
    test(name, async () => {
      const source = await stationery(header, { footer });
      const normalized = (await validateLetterhead(source)).unwrap();
      const clean = await readDocxZip(normalized);
      expect(await clean.entry("word/document.xml")?.text()).not.toContain(
        "Donor draft",
      );
      expect(await clean.entry("word/document.xml")?.text()).not.toContain(
        "pgSz",
      );
      expect(clean.paths()).not.toContain("word/unrelated.xml");
      const document = new Uint8Array(
        (await markdownToStellaDocx("Case record")).unwrap(),
      );
      const before = await readDocxZip(document);
      const saved = (
        await applyDocumentLetterhead({
          document,
          letterhead: normalized,
          kind: "generated",
        })
      ).unwrap();
      const reopened = await readDocxZip(saved);
      const xml = await reopened.entry("word/document.xml")?.text();
      expect(xml).toContain("Case record");
      expect(xml).toContain("1960");
      expect(xml).toContain("headerReference");
      if (footer) {
        expect(xml).toContain("footerReference");
        expect(await reopened.entry("word/footer1.xml")?.text()).toContain(
          footer,
        );
      } else {
        expect(xml).not.toContain("footerReference");
      }
      expect(await reopened.entry("word/styles.xml")?.text()).toEqual(
        await before.entry("word/styles.xml")?.text(),
      );
      expect(await reopened.entry("word/header1.xml")?.text()).toContain(
        header,
      );
      if (header.includes(logo)) {
        expect(reopened.paths().some((path) => path.endsWith(".png"))).toBe(
          true,
        );
      }
      const kept = await applyDocumentLetterhead({
        document: saved,
        letterhead: normalized,
        kind: "template",
      });
      expect(kept.unwrap()).toEqual(saved);
    });
  }
  test("keeps first, even and default stories active and imports only referenced styles", async () => {
    const source = await ZipArchive.read(
      await stationery(paragraph("Default")),
    );
    const types = ["first", "even", "default"];
    const refs = types
      .map((type) => `<w:headerReference w:type="${type}" r:id="${type}"/>`)
      .join("");
    source.set(
      "word/document.xml",
      `<w:document xmlns:w="${w}" xmlns:r="${rel}"><w:body><w:p/><w:sectPr>${refs}<w:titlePg/></w:sectPr></w:body></w:document>`,
    );
    const relationships = [];
    const overrides: string[] = [];
    for (const type of types) {
      source.set(
        `word/${type}.xml`,
        `<w:hdr xmlns:w="${w}"><w:p><w:pPr><w:pStyle w:val="FirmMark"/></w:pPr><w:r><w:t>${type} page</w:t></w:r></w:p></w:hdr>`,
      );
      relationships.push(
        `<Relationship Id="${type}" Type="${rel}/header" Target="${type}.xml"/>`,
      );
      overrides.push(
        `<Override PartName="/word/${type}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`,
      );
    }
    for (const part of ["settings", "styles"]) {
      relationships.push(
        `<Relationship Id="${part}" Type="${rel}/${part}" Target="${part}.xml"/>`,
      );
      overrides.push(
        `<Override PartName="/word/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${part}+xml"/>`,
      );
    }
    const manifest = await source.entry("[Content_Types].xml")?.text();
    if (!manifest) {
      expect.unreachable("Expected a content type manifest");
    }
    source.set(
      "[Content_Types].xml",
      manifest.replace("</Types>", () => `${overrides.join("")}</Types>`),
    );
    source.set(
      "word/_rels/document.xml.rels",
      `<Relationships xmlns="${pkg}">${relationships.join("")}</Relationships>`,
    );
    source.set(
      "word/settings.xml",
      `<w:settings xmlns:w="${w}"><w:evenAndOddHeaders/></w:settings>`,
    );
    source.set(
      "word/styles.xml",
      `<w:styles xmlns:w="${w}"><w:style w:type="paragraph" w:styleId="FirmMark"><w:basedOn w:val="FirmBase"/></w:style><w:style w:type="paragraph" w:styleId="FirmBase"/><w:style w:type="paragraph" w:styleId="UnusedBodyStyle"/></w:styles>`,
    );
    const letterhead = (
      await validateLetterhead(await source.generate())
    ).unwrap();
    const document = new Uint8Array(
      (await markdownToStellaDocx("Case record")).unwrap(),
    );
    const saved = (
      await applyDocumentLetterhead({ document, letterhead, kind: "generated" })
    ).unwrap();
    const reopened = await readDocxZip(saved);
    const xml = await reopened.entry("word/document.xml")?.text();
    const styles = await reopened.entry("word/styles.xml")?.text();
    expect(xml).toContain("titlePg");
    expect(await reopened.entry("word/settings.xml")?.text()).toContain(
      "evenAndOddHeaders",
    );
    expect(styles).toContain('styleId="FirmMark"');
    expect(styles).toContain('styleId="FirmBase"');
    expect(styles).not.toContain("UnusedBodyStyle");
    const headers = await Promise.all(
      reopened
        .paths()
        .filter((path) => /^word\/header\d+\.xml$/u.test(path))
        .map(async (path) => await reopened.entry(path)?.text()),
    );
    expect(headers).toHaveLength(3);
    for (const type of types) {
      expect(xml).toContain(`w:type="${type}"`);
      expect(
        headers.filter((header) => header?.includes(`${type} page`)),
      ).toHaveLength(1);
    }
  });

  test("a generated legal draft retains page numbering when the donor only supplies a header", async () => {
    const draft = await compileLegalSourceDraftToDocx(
      "# Case record\n\nAdvice",
    );
    if (draft.status !== "ok") {
      expect.unreachable("The source must compile.");
    }
    const document = new Uint8Array(draft.buffer);
    const letterhead = (
      await validateLetterhead(await stationery(paragraph("High Meadow")))
    ).unwrap();
    const saved = (
      await applyDocumentLetterhead({ document, letterhead, kind: "generated" })
    ).unwrap();
    const zip = await readDocxZip(saved);
    const xml = await zip.entry("word/document.xml")?.text();
    expect(xml).toContain("headerReference");
    expect(xml).toContain("footerReference");
    expect(await zip.entry("word/footer1.xml")?.text()).toContain("PAGE");
    const authored = (
      await applyDocumentLetterhead({ document, letterhead, kind: "template" })
    ).unwrap();
    expect(authored).toEqual(document);
  });
  test("refuses unresolved list definitions and text boxes before saving", async () => {
    for (const header of [
      '<w:p><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:p>',
      "<w:p><w:r><w:pict><w:txbxContent><w:p/></w:txbxContent></w:pict></w:r></w:p>",
    ]) {
      const result = await validateLetterhead(await stationery(header));
      expect(Result.isError(result)).toBe(true);
    }
  });
  test("refuses a file with no stories, linked media or multiple sections", async () => {
    const ordinary = (await markdownToStellaDocx("Only body")).unwrap();
    const missing = await validateLetterhead(new Uint8Array(ordinary));
    const linked = await validateLetterhead(
      await stationery(`<w:p>${logo}</w:p>`, { external: true }),
    );
    const multi = await validateLetterhead(
      await stationery(paragraph("Two sections"), { multiple: true }),
    );
    expect(
      [missing, linked, multi].map((result) => Result.isError(result)),
    ).toEqual([true, true, true]);
  });
});
