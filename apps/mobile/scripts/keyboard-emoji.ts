import { panic } from "better-result";
// Rebuild the offline emoji search index with bun scripts/keyboard-emoji.ts.
import { gzipSync } from "node:zlib";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

const source =
  "https://registry.npmjs.org/cldr-annotations-full/-/cldr-annotations-full-46.1.0.tgz";
const digest =
  "dceec626993464a8e5a0e492c3e89c3ab47abd55f30b36ebd1fd1f28549ac350";
const languages =
  "ar cs da de el en es et fi fr he hu it lt lv nl no pl pt ro ru sk sv tr uk".split(
    " ",
  );
const words = v.optional(v.array(v.string()), []);
const annotations = v.object({
  annotations: v.object({
    annotations: v.record(v.string(), v.object({ tts: words, default: words })),
  }),
});

const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) {
  panic(`CLDR download failed with HTTP ${response.status}`);
}
const data = new Uint8Array(await response.arrayBuffer());
if (sha256Hex(data) !== digest) {
  panic("Unexpected CLDR archive digest");
}
const annotationPath = (code: string) =>
  `package/annotations/${code}/annotations.json`;
const files = await new Bun.Archive(data).files([
  "package/LICENSE",
  ...languages.map(annotationPath),
]);
function requiredFile(path: string) {
  const file = files.get(path);
  if (!file) {
    panic(`Missing CLDR file: ${path}`);
  }
  return file;
}
const index = new Map([
  ["LICENSE", await requiredFile("package/LICENSE").text()],
]);
for (const code of languages) {
  const file = requiredFile(annotationPath(code));
  const records = v.parse(annotations, await file.json()).annotations
    .annotations;
  const lines = [];
  for (const [emoji, names] of Object.entries(records)) {
    const tokens = [...names.tts, ...names.default]
      .join(" ")
      .toLowerCase()
      .match(/\S+/gu);
    if (tokens) {
      lines.push(`${emoji}\t${[...new Set(tokens)].join(" ")}`);
    }
  }
  index.set(code, lines.join("\n"));
}
await Bun.write(
  new URL("../keyboard-extension/KeyboardEmojiKeywords.gz", import.meta.url),
  gzipSync(JSON.stringify(Object.fromEntries(index)), { level: 9 }),
);
