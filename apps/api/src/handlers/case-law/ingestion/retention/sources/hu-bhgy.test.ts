import { describe, expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import { validateAst } from "@stll/case-law-parsers/validate-ast";
import { ZipArchive } from "@stll/docx-core/zip";
import { hasUsableAst } from "@stll/legal-ast/document-ast";

import {
  assembleHuBhgyDecision,
  huBhgyDocumentOf,
  huBhgyRawPartsOf,
  normalizeHuBhgyRow,
  readHuBhgySearch,
} from "@/api/handlers/case-law/ingestion/adapters/hu-bhgy";
import { sourceRetentionForAdapter } from "@/api/handlers/case-law/ingestion/retention/retention-sources";

const ADAPTER_FIXTURES = new URL(
  "../../adapters/__fixtures__/",
  import.meta.url,
);
const PARSER_FIXTURES = new URL("../../parsers/__fixtures__/", import.meta.url);

/** A row the publisher listed, to file each recorded document under. */
const listedRow = async (): Promise<Record<string, unknown>> => {
  const parsed: unknown = JSON.parse(
    await Bun.file(
      new URL("hu-bhgy-listing-2000-gazdasagi.json", ADAPTER_FIXTURES),
    ).text(),
  );
  const row = readHuBhgySearch(parsed)?.rows.at(0);
  if (row === undefined) {
    throw new TypeError("the recorded listing carries no row");
  }
  return row;
};

/**
 * The recorded file of each era, and the synthetic RTF the parser's tests
 * use for notes, which is the one shape the recordings do not carry.
 */
const DOCUMENTS = [
  {
    name: "hu-bhgy-decision.docx",
    bytes: async () =>
      await Bun.file(new URL("hu-bhgy-decision.docx", PARSER_FIXTURES)).bytes(),
  },
  {
    name: "hu-bhgy-decision.rtf",
    bytes: async () =>
      await Bun.file(new URL("hu-bhgy-decision.rtf", PARSER_FIXTURES)).bytes(),
  },
  {
    // "§" in a double-byte font, and "õ" for "ő" written as `\u245`.
    name: "hu-bhgy-m-6030-2010-24.rtf",
    bytes: async () =>
      await Bun.file(
        new URL("hu-bhgy-m-6030-2010-24.rtf", PARSER_FIXTURES),
      ).bytes(),
  },
  {
    name: "synthetic RTF with footnotes",
    bytes: async () =>
      await Promise.resolve(
        new TextEncoder().encode(
          String.raw`{\rtf1 Rendelkez\u337? r\u233?sz\par Holding text{\footnote Holding note}\par Indokol\u225?s\par Reasoning text{\footnote Reasoning note one\par Reasoning note two}\par Closing text\par}`,
        ),
      ),
  },
] as const;

describe("hu-bhgy retention projection", () => {
  const { policy } = sourceRetentionForAdapter(ADAPTER_KEYS.HU_BHGY);
  if (policy.type !== "checked") {
    expect.unreachable("The registered source checks retained text");
  }

  test.each(["within-budget", "oversized"] as const)(
    "keeps the original Word paragraph stream with %s styles",
    async (styleSize) => {
      const archive = new ZipArchive();
      archive.set(
        "word/document.xml",
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                     xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
                     xmlns:x="urn:unsupported">
          <w:body>
            <w:p><w:r><w:t>Indokolás</w:t></w:r></w:p>
            <w:moveFrom><w:p><w:r><w:t>Áthelyezett szöveg</w:t></w:r></w:p></w:moveFrom>
            <w:p><w:r><w:rPr><w:rStyle w:val="Rejtett"/></w:rPr><w:t>Korábbi bekezdés</w:t></w:r></w:p>
            <mc:AlternateContent>
              <mc:Choice Requires="x"><w:p><w:r><w:t>Első változat</w:t></w:r></w:p></mc:Choice>
              <mc:Choice Requires="w"><w:p><w:r><w:t>Második változat</w:t></w:r></w:p></mc:Choice>
              <mc:Fallback><w:p><w:r><w:t>Tartalék változat</w:t></w:r></w:p></mc:Fallback>
            </mc:AlternateContent>
          </w:body>
        </w:document>`,
      );
      archive.set(
        "word/styles.xml",
        `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:style w:type="character" w:styleId="Rejtett"><w:rPr><w:vanish/></w:rPr></w:style>
          ${styleSize === "oversized" ? " ".repeat(8 * 1024 * 1024) : ""}
        </w:styles>`,
      );
      const sourceRaw = encodeSourceRawEnvelope({
        document: Buffer.from(await archive.generate()).toString("base64"),
      });

      expect(await policy.project(sourceRaw, { sourceRawObjects: {} })).toEqual(
        {
          type: "source",
          source: {
            type: "paragraphs",
            paragraphs: [
              "Indokolás",
              "Áthelyezett szöveg",
              "Korábbi bekezdés",
              "Első változat",
              "Második változat",
            ],
          },
        },
      );
    },
  );

  test.each(DOCUMENTS.map((fixture) => [fixture.name, fixture] as const))(
    "the parsed decision keeps the file's text: %s",
    async (_name, fixture) => {
      const row = await listedRow();
      const document = huBhgyDocumentOf(await fixture.bytes());
      if (document === undefined) {
        throw new TypeError("the fixture is neither a Word package nor RTF");
      }
      const built = await assembleHuBhgyDecision({
        row: normalizeHuBhgyRow(row),
        document,
        rawParts: huBhgyRawPartsOf(row, document),
      });
      if (built.type !== "built") {
        throw new Error(`expected a built decision, got ${built.type}`);
      }
      const ast = built.decision.documentAst;
      if (!hasUsableAst(ast)) {
        throw new Error("the fixture built no document");
      }
      const projection = await policy.project(built.decision.sourceRaw ?? "", {
        sourceRawObjects: built.decision.sourceRawObjects ?? {},
      });
      if (projection.type !== "source") {
        throw new Error(`expected a source projection, got ${projection.type}`);
      }

      const result = validateAst(
        projection.source,
        ast.blocks,
        projection.options,
      );

      expect(result.stats.missingWords).toEqual([]);
      expect(result.ok).toBe(true);
      // The projection measures something: a parse that lost the second half
      // of the decision fails against it.
      const halved = ast.blocks.slice(0, Math.ceil(ast.blocks.length / 2));
      expect(
        validateAst(projection.source, halved, projection.options).ok,
      ).toBe(false);
    },
  );

  test("a listing stored without its file has no publisher text", async () => {
    expect(
      await policy.project(encodeSourceRawEnvelope({ listing: "{}" }), {
        sourceRawObjects: {},
      }),
    ).toEqual({ type: "no-text", reason: "not-published" });
  });

  test("a stored file that opens as neither format is unreadable", async () => {
    const raw = encodeSourceRawEnvelope({
      listing: "{}",
      document: Buffer.from("PK\u0003\u0004 truncated").toString("base64"),
    });

    expect(await policy.project(raw, { sourceRawObjects: {} })).toEqual({
      type: "unreadable",
      reason: "unreadable-document",
    });
  });
});
