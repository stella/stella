// oxlint-disable-next-line no-direct-pdf-save/no-direct-pdf-save
import { DocumentEditor } from "@stll/pdf-engine/editor";
// expect-clean: no-direct-pdf-save/no-direct-pdf-save
import { openPdfEditor } from "@/api/lib/files/darkline-page-editor";

export const __noDirectPdfSaveFixture = {DocumentEditor,openPdfEditor};
