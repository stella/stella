import { exports as publicModules } from "../package.json" with { type: "json" };

await Bun.build({
  entrypoints: Object.values(publicModules),
  root: "src",
  outdir: "dist",
  target: "node",
  packages: "external",
  dts: true,
  splitting: true,
  sourcemap: "linked",
});
