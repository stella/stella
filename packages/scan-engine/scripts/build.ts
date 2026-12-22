import { panic } from "better-result";

const entries = [
  "src/scan-engine.ts",
  "src/scan-engine.worker.ts",
  "src/review.ts",
  "src/types.ts",
];

await Bun.build({
  entrypoints: entries,
  outdir: "dist",
  target: "browser",
  packages: "external",
  splitting: true,
  dts: true,
  plugins: [
    {
      name: "scan-engine-assets",
      setup(build) {
        // wasm-bindgen resolves its WASM file relative to the glue module.
        build.onResolve(
          { filter: /^\.\.\/generated\/scan_engine\.js$/u },
          ({ path }) => ({ path, external: true }),
        );
        build.onLoad(
          { filter: /\/src\/scan-engine\.ts$/u },
          async ({ path }) => {
            // Workspace consumers use the TS worker. The packed module loads
            // the compiled entry beside it and shares the same generated glue.
            const source = await Bun.file(path).text();
            const contents = source.replace(
              /new URL\(\s*["']scan-engine\.worker\.ts["']\s*,\s*import\.meta\.url\s*\)/u,
              'new URL("scan-engine.worker.js", import.meta.url)',
            );
            if (contents === source) {
              panic("Missing scan engine worker URL");
            }
            return { contents, loader: "ts" };
          },
        );
      },
    },
  ],
});
