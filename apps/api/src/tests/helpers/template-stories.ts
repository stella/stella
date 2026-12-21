import { ok } from "node:assert";

import { ZipArchive } from "@stll/docx-core/zip";
import { OOXML_NS } from "@stll/docx-utils";

import { minimalDocx } from "./minimal-docx";

/** Wire the single-section header and footer fixtures to the body they accompany. */
export const wireTemplateStories = async (zip: ZipArchive) => {
  const refs: string[] = [];
  const relationships: string[] = [];
  for (const kind of ["header", "footer"]) {
    if (!zip.entry(`word/${kind}1.xml`)) {
      continue;
    }
    const id = `rId${kind}`;
    refs.push(`<w:${kind}Reference w:type="default" r:id="${id}"/>`);
    relationships.push(
      `<Relationship Id="${id}" Type="${OOXML_NS.r}/${kind}" Target="${kind}1.xml"/>`,
    );
  }
  if (!refs.length) {
    return;
  }
  const main = await zip.entry("word/document.xml")?.text();
  ok(main);
  const section = `<w:sectPr xmlns:r="${OOXML_NS.r}">${refs.join("")}</w:sectPr>`;
  const body = main
    .replace("<w:body/>", "<w:body></w:body>")
    .replace("<w:sectPr/>", "");
  ok(body.includes("</w:body>"));
  zip.set(
    "word/document.xml",
    body.replace("</w:body>", () => `${section}</w:body>`),
  );
  zip.set(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${OOXML_NS.pr}">${relationships.join("")}</Relationships>`,
  );
};

export const letterheadTemplate = async (
  text: string,
  page: "first" | "default" = "default",
) => {
  const zip = await ZipArchive.read(
    await minimalDocx(
      `<w:p><w:r><w:t>Agreement</w:t></w:r></w:p><w:sectPr xmlns:r="${OOXML_NS.r}"><w:headerReference w:type="${page}" r:id="rIdBand"/>${page === "first" ? "<w:titlePg/>" : ""}</w:sectPr>`,
    ),
  );
  const header = (value: string) =>
    `<w:hdr xmlns:w="${OOXML_NS.w}"><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:hdr>`;
  zip.set("word/header1.xml", header("Cedar Dock Partners {{obsolete}}"));
  zip.set("word/firm.xml", header(text));
  zip.set(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${OOXML_NS.pr}"><Relationship Id="rIdBand" Type="${OOXML_NS.r}/header" Target="firm.xml"/></Relationships>`,
  );
  return await zip.generate({ compression: "store" });
};
