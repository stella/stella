import { expect, test } from "bun:test";

import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/bun";

import {
  euEcjAdapter,
  readEcjFormexArchive,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  ecjFormexDocuments,
  FORMEX_ARCHIVE_PREFIX,
} from "@/api/handlers/case-law/ingestion/parsers/eu-ecj-formex-parts";

const primary =
  "<DOC><BIB.JUDGMENT><REF.CASE>C-1/26</REF.CASE><AUTHOR>CJ</AUTHOR><NO.CELEX>62026CJ0001</NO.CELEX></BIB.JUDGMENT></DOC>";
const joined =
  "<DOC><BIB.JUDGMENT><REF.CASE>C-2/26</REF.CASE><AUTHOR>GCEU</AUTHOR><NO.CELEX>62026CJ0002</NO.CELEX></BIB.JUDGMENT></DOC>";

test("every archive member survives stored replay and repeated bibliography stays ordered", async () => {
  const zip = new ZipArchive();
  zip.set("documents/primary.xml", primary);
  zip.set("documents/joined.xml", joined);
  const asset = new Uint8Array([0, 255, 128, 4]);
  zip.set("assets/figure.bin", asset);
  const originalZip = (await zip.generate({ compression: "store" })).buffer;
  const originalZipDigest = sha256Hex(new Uint8Array(originalZip));
  const formex = await readEcjFormexArchive(originalZip);
  expect(ecjFormexDocuments(formex).slice(0, 2)).toEqual([primary, joined]);
  const archive = decodeSourceRawEnvelope(
    formex.slice(FORMEX_ARCHIVE_PREFIX.length),
  );
  expect(Object.keys(archive ?? {})).toEqual([
    "documents/primary.xml",
    "documents/joined.xml",
    "assets/figure.bin",
  ]);
  expect(Buffer.from(archive?.["assets/figure.bin"] ?? "", "base64")).toEqual(
    Buffer.from(asset),
  );

  const reparse = euEcjAdapter.reparseStoredRaw;
  expect(reparse).toBeDefined();
  if (reparse === undefined) {
    return;
  }
  const outcome = await reparse({
    raw: new TextEncoder().encode(
      encodeSourceRawEnvelope({
        document:
          "<html><body><div class='listNotice'><p>Judgment body remains readable.</p></div></body></html>",
        formex,
        "formex-original-zip": Buffer.from(originalZip).toBase64(),
      }),
    ),
    contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    caseNumber: "C-1/26",
    sourceDocumentId: "62026CJ0001:en",
    language: "en",
    court: "Court of Justice",
    ecli: "ECLI:EU:C:2026:1",
    decisionDate: "2026-01-01",
    decisionType: "judgment",
    sourceUrl: null,
    documentUrl: null,
    metadata: { celex: "62026CJ0001" },
  });
  expect(outcome.type).toBe("parsed");
  if (outcome.type !== "parsed") {
    return;
  }
  expect(
    Bun.deepEquals(outcome.result.metadata["publisherCaseNumber"], [
      "C-1/26",
      "C-2/26",
    ]),
  ).toBe(true);
  expect(
    outcome.result.identifiers?.map(({ type, value }) => `${type} ${value}`),
  ).toEqual(["case-number C-2/26"]);
  expect(
    Bun.deepEquals(outcome.result.metadata["formexCelex"], [
      "62026CJ0001",
      "62026CJ0002",
    ]),
  ).toBe(true);
  expect(
    Bun.deepEquals(outcome.result.metadata["formexAuthors"], ["CJ", "GCEU"]),
  ).toBe(true);
  const stored = decodeSourceRawEnvelope(outcome.result.sourceRaw ?? "");
  expect(stored?.["formex"]).toBe(formex);
  const retainedZip = Buffer.from(
    stored?.["formex-original-zip"] ?? "",
    "base64",
  );
  expect(retainedZip).toEqual(Buffer.from(originalZip));
  expect(sha256Hex(retainedZip)).toBe(originalZipDigest);
});
