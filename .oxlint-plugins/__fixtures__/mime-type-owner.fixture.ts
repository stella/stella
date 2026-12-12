// expect-error-fixture
export const fixture = String.raw`
// expect-error: mime-type-owner/no-local-mime-type
const PDF = "application/pdf";

// expect-error: mime-type-owner/no-local-mime-type
export const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument" +
  ".wordprocessingml.document" as const;

// expect-error: mime-type-owner/no-local-mime-type
const TNEF = "application/ms-tnef";

function upload() {
  // expect-error: mime-type-owner/no-local-mime-type
  const mimeType = "message/rfc822";
  return mimeType;
}

// expect-error: mime-type-owner/no-local-mime-type, mime-type-owner/mime-type-suffix
const MARKDOWN_MIME = "text/markdown";

// expect-error: mime-type-owner/mime-type-suffix
export const CARD_DRAG_MIME = "application/x-stella-card";

// expect-error: mime-type-owner/mime-type-suffix
const EML_MIME = EML_MIME_TYPE;

// expect-error: mime-type-owner/mime-type-suffix
const XLSX_MIME = config.xlsx.mimeType;

// expect-error: mime-type-owner/mime-type-suffix
import { PDF_MIME_TYPE as PDF_MIME } from "@stll/api-contract/mime-types";

// expect-error: mime-type-owner/mime-type-suffix
export { CARD_DRAG_MIME_TYPE as CARD_MIME };

// expect-clean: mime-type-owner/no-local-mime-type
const PROBE_CONTENT_TYPE = OCTET_STREAM_MIME_TYPE;

// expect-clean: mime-type-owner/no-local-mime-type
const PART_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

// expect-clean: mime-type-owner/no-local-mime-type
const RECASED = "Application/PDF";

// expect-clean: mime-type-owner/no-local-mime-type
const WITH_PARAMETERS = "text/plain; charset=utf-8";

// expect-clean: mime-type-owner/no-local-mime-type
upload({ mimeType: "application/pdf" });

// expect-clean: mime-type-owner/mime-type-suffix
const CARD_DRAG_MIME_TYPE = "application/x-stella-card";

// expect-clean: mime-type-owner/mime-type-suffix
const EXTENSION_MIME = { pdf: "application/pdf" };

// expect-clean: mime-type-owner/mime-type-suffix
const SUBMIT_TIME = "12:00";

// expect-clean: mime-type-owner/mime-type-suffix
import { DOCUMENT_EXTENSION_MIME } from "./extension-map";

// expect-clean: mime-type-owner/mime-type-suffix
export { DOCUMENT_EXTENSION_MIME };
`;
