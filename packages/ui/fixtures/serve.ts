import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tailwindcss from "@tailwindcss/postcss";
import postcss from "postcss";

const styles = postcss([tailwindcss()]);
const fixtures = new Bun.Glob("src/**/*.fixture.html");
const outdir = mkdtempSync(path.join(tmpdir(), "ui-fixtures-"));
process.on("exit", () => rmSync(outdir, { recursive: true, force: true }));
await Bun.build({
  outdir,
  entrypoints: Array.from(fixtures.scanSync(".")),
  root: ".",
  target: "browser",
  splitting: true,
  plugins: [
    {
      name: "fixture-styles",
      setup(build) {
        build.onLoad({ filter: /\.fixture\.css$/u }, async ({ path: file }) => {
          const { css } = await styles.process(await Bun.file(file).text(), {
            from: file,
          });
          return { contents: css, loader: "css" };
        });
      },
    },
  ],
});

Bun.serve({
  hostname: "127.0.0.1",
  port: 4174,
  routes: { "/*": { dir: outdir } },
});
