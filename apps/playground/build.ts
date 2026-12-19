import { $ } from "bun";
import { cpSync, rmSync } from "node:fs";

import { folioFontsDirectory } from "@stll/folio-fonts/node";

process.chdir(import.meta.dir);
rmSync("dist", { recursive: true, force: true });
await $`bun build ./index.html --production --outdir dist --external './fonts/*'`;
cpSync(folioFontsDirectory(), "dist/fonts", { recursive: true });
