import { cpSync } from "node:fs";
import path from "node:path";

import { folioFontsDirectory } from "@stll/folio-fonts/node";

cpSync(folioFontsDirectory(), path.join(import.meta.dir, "dist/fonts"), {
  recursive: true,
});
