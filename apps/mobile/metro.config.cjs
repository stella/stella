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

const CHAT_TRANSPORT = path.join(__dirname, "src/state/chat-stream.ts");
const JOURNEY_MODULES = path.join(__dirname, "src/test-support");

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolution = context.resolveRequest(
    context,
    typeScriptSourceOf(context.originModulePath, moduleName) ?? moduleName,
    platform,
  );
  // A separate Metro process for the simulator journey. Keep normal clients
  // and every release bundle on the real transport. Metro remembers one answer
  // for all files of a folder, so this may not depend on the importing file.
  if (
    context.dev &&
    platform === "ios" &&
    process.env.EXPO_PUBLIC_STELLA_DRAFT_PORT &&
    resolution.type === "sourceFile" &&
    resolution.filePath === CHAT_TRANSPORT &&
    path.dirname(context.originModulePath) !== JOURNEY_MODULES
  ) {
    return {
      type: "sourceFile",
      filePath: path.join(JOURNEY_MODULES, "share-journey.ts"),
    };
  }
  return resolution;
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
  path.join(__dirname, "src/engine-gaps.ts"),
];

// Tailwind classes, compiled to native styles, over the web's tokens.
module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
  dtsFile: "./uniwind-types.gen.d.ts",
});
