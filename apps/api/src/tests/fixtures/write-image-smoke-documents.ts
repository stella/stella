// Only the generated documents cross from the builder into the smoke image.
import { panic } from "better-result";

import { zfoFile } from "@/api/tests/fixtures/zfo";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

const [zfo, docx] = process.argv.slice(2);
if (!zfo || !docx) {
  panic("Usage: write-image-smoke-documents.ts <output.zfo> <output.docx>");
}
await Bun.write(zfo, await zfoFile());
await Bun.write(docx, await minimalDocx("<w:p><w:r><w:t>Příloha</w:t></w:r></w:p>"));
