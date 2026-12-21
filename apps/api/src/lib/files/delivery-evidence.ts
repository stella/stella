import type { DeliveryEvidence } from "@stll/api-contract/signature";

import type { DocumentXmlNode } from "@/api/lib/files/xml-document-package";

const ERDS_NAMESPACE = "http://uri.etsi.org/19522/v1#";
const MAX_FIELD_LENGTH = 1024;

// ETSI EN 319 522-3 §5.2.2. A nested evidence record (e.g. in an
// extension or countersignature) never describes the enclosing document.
export const deliveryEvidenceFields = (
  root: DocumentXmlNode,
): { deliveryEvidence?: DeliveryEvidence } => {
  if (root.namespaceURI !== ERDS_NAMESPACE || root.localName !== "Evidence") {
    return {};
  }
  const field = (name: string, namespace = ERDS_NAMESPACE) => {
    const matches = root.children.filter((child) => child.localName === name);
    const node = matches.at(0);
    if (!node) {
      return null;
    }
    const value = node.text.trim();
    if (
      matches.length !== 1 ||
      node.namespaceURI !== namespace ||
      node.children.length > 0 ||
      !value ||
      value.length > MAX_FIELD_LENGTH
    ) {
      return undefined;
    }
    return value;
  };
  const evidenceId = field("EvidenceIdentifier");
  const eventId = field("ERDSEventId");
  // EventTime is declared locally in the ETSI XSD (unqualified).
  const eventTime = field("EventTime", "");
  const messageId = field("MessageIdentifier");
  if (!evidenceId || !eventId || !eventTime || messageId === undefined) {
    return {};
  }
  return { deliveryEvidence: { evidenceId, eventId, eventTime, messageId } };
};
