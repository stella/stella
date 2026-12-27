// Each public module keeps its own entry. Splitting rewrites extensionless
// imports for ESM consumers and shares dependencies across entry points.
const modules = [
  ...new Bun.Glob("src/**/*.{ts,tsx}").scanSync({ onlyFiles: true }),
].filter(
  (file) =>
    !/\.(?:test|tear|playwright\.spec|d)\.tsx?$/u.test(file) &&
    !file.includes("/fixtures/"),
);
await Bun.build({
  entrypoints: modules.toSorted(),
  root: "src",
  outdir: "dist",
  target: "node",
  packages: "external",
  splitting: true,
  dts: true,
});
