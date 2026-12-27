// Metro's settings for the app: Expo's defaults, plus a resolution rule, the
// document viewer's font files and what the JavaScript engine lacks.
//
// The workspace packages the app imports are TypeScript written for Node's
// ESM resolution, so their relative imports name the emitted `.js` file
// (`./languages.js` for `languages.ts`). Bun and TypeScript map that back to
// the source; Metro does not, so such an import resolves to the `.ts` file
// beside it when one exists. Packages under node_modules ship real `.js`
// files and keep Metro's own resolution.
const fs = require("node:fs");
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");

const config = getDefaultConfig(__dirname);
// Bun can link Metro's runtime outside the checkout. Its empty module must
// be visible to the file map even when no import traverses that symlink.
config.watchFolders.push(path.dirname(config.resolver.emptyModulePath));
const NODE_MODULES = `${path.sep}node_modules${path.sep}`;

const typeScriptSourceOf = (originModulePath, moduleName) => {
  if (
    !moduleName.startsWith(".") ||
    !moduleName.endsWith(".js") ||
    originModulePath.includes(NODE_MODULES)
  ) {
    return undefined;
  }
  const source = `${moduleName.slice(0, -".js".length)}.ts`;
  return fs.existsSync(path.resolve(path.dirname(originModulePath), source))
    ? source
    : undefined;
};

config.resolver.resolveRequest = (context, moduleName, platform) => {
  // A separate Metro process for the simulator journey. Keep normal clients
  // and every release bundle on the real transport.
  if (
    context.dev &&
    platform === "ios" &&
    process.env.EXPO_PUBLIC_STELLA_DRAFT_PORT &&
    moduleName === "@/state/chat-stream" &&
    context.originModulePath ===
      path.join(__dirname, "src/components/use-chat-turn.ts")
  ) {
    return {
      type: "sourceFile",
      filePath: path.join(__dirname, "src/test-support/share-journey.ts"),
    };
  }
  return context.resolveRequest(
    context,
    typeScriptSourceOf(context.originModulePath, moduleName) ?? moduleName,
    platform,
  );
};

// The document viewer bundles the faces folio lays documents out in
// (src/components/document-viewer/folio-fonts.gen.ts) from @stll/folio-fonts.
if (!config.resolver.assetExts.includes("woff2")) {
  config.resolver.assetExts.push("woff2");
}

if (!config.resolver.assetExts.includes("wasm")) {
  config.resolver.assetExts.push("wasm");
}

// What the app's JavaScript engine lacks, added before the first module runs:
// packages from npm rely on it too.
const { getPolyfills } = config.serializer;
config.serializer.getPolyfills = (options) => [
  ...getPolyfills(options),
  path.join(__dirname, "src/array-to-sorted.ts"),
];

// Tailwind classes, compiled to native styles, over the web's tokens.
module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
  dtsFile: "./uniwind-types.gen.d.ts",
});
