import { describe, expect, test } from "bun:test";

import { readEInvoicePreview } from "@/api/lib/files/e-invoice-preview";
import { readSignatureWorkerReply } from "@/api/lib/files/signature-preview";
import { readXmlDocumentText } from "@/api/lib/files/xml-document-text";
import { envelopedXades } from "@/api/tests/fixtures/signature-files";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

const receipt = `<Evidence xmlns="http://uri.etsi.org/19522/v1#" version="EN319522v1.1.1">
  <EvidenceIdentifier>PL-receipt-003</EvidenceIdentifier>
  <ERDSEventId>http://uri.etsi.org/19522/Event/ConsignmentRejection</ERDSEventId>
  <EventTime xmlns="">2026-03-16T13:02:00+01:00</EventTime>
  <MessageIdentifier>PL-message-032</MessageIdentifier>
</Evidence>`;
const expected = {
  evidenceId: "PL-receipt-003",
  eventId: "http://uri.etsi.org/19522/Event/ConsignmentRejection",
  eventTime: "2026-03-16T13:02:00+01:00",
  messageId: "PL-message-032",
};
const encode = (xml: string) => new TextEncoder().encode(xml);
const stored = (bytes: Uint8Array) =>
  testScannedFile({
    bytes: new Uint8Array(bytes).buffer,
    mimeType: "application/xml",
    path: "matter/dowod.xml",
  });

describe("e-Doręczenia evidence", () => {
  test("plain and enveloped previews keep the event, offset and source text", async () => {
    const plain = (await readEInvoicePreview(stored(encode(receipt)))).unwrap();
    expect(plain).toMatchObject({ type: "xml", deliveryEvidence: expected });
    expect(plain.type === "xml" && plain.text).toContain("<ERDSEventId>");
    const signed = (
      await readSignatureWorkerReply(
        stored(await envelopedXades(receipt)),
        "xades",
        "ibm437",
      )
    ).unwrap();
    expect(signed).toMatchObject({
      packaging: "enveloped",
      deliveryEvidence: expected,
    });
    expect(signed?.document?.text).toContain(expected.messageId);
  });

  test.each([
    receipt.replace("19522/v1#", "other"),
    receipt.replace("</Evidence>", "<EventTime>2027</EventTime></Evidence>"),
    receipt.replace('xmlns=""', 'xmlns="urn:other"'),
    receipt.replace("2026-", "<note/>2026-"),
    `<container>${receipt}</container>`,
    receipt.replace("PL-message-032", () => "a".repeat(1025)),
  ])("ambiguous or unrelated XML retains only its text %#", (xml) => {
    const result = readXmlDocumentText(encode(xml), 10_000).unwrap();
    expect(result).not.toHaveProperty("deliveryEvidence");
    expect(result.text).toContain(expected.evidenceId);
  });

  test("nested identifiers cannot fill a missing optional field", () => {
    const xml = receipt
      .replace("<MessageIdentifier>", "<Extensions><MessageIdentifier>")
      .replace("</MessageIdentifier>", "</MessageIdentifier></Extensions>");
    expect(
      readXmlDocumentText(encode(xml), 10_000).unwrap().deliveryEvidence,
    ).toEqual({ ...expected, messageId: null });
  });
});
