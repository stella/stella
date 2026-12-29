import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { ModelPdf } from "@/api/lib/files/visible-pdf";

/** A one-page PDF as a model gets it, for tests that never read its bytes. */
export const createTestModelPdf = async (): Promise<ModelPdf> => {
  const fixture = new PdfFixture();
  fixture.addPage().drawText("Agreement", { x: 72, y: 700, size: 12 });
  return (await ModelPdf.read(fixture.bytes())).unwrap();
};
