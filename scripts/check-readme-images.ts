#!/usr/bin/env bun

import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";

const ROOT_README_PATH = "README.md";

// Computed filesystem reads retain these repository Markdown inputs.
export const CI_MARKDOWN_READER_INPUTS = ["README.md"];
export const CI_MARKDOWN_READER_COMMAND = "bun scripts/check-readme-images.ts";

const isRemoteReference = (reference: string) =>
  reference.startsWith("//") || /^[a-z][a-z\d+.-]*:/iu.test(reference);

// GitHub reads `#gh-dark-mode-only` style fragments and query strings off an
// image URL; the file on disk is the path before them.
const imageFilePath = (reference: string) => {
  const suffix = reference.search(/[?#]/u);
  return suffix === -1 ? reference : reference.slice(0, suffix);
};

// One pass, in document order: `src`, each `srcset` candidate (without its
// width or density descriptor), inline `![alt](path "title")`, and
// reference-style `![alt][label]` / `![label]`, which resolve through a
// `[label]: path` definition (labels match case-insensitively).
const IMAGE_REFERENCE =
  /\bsrc="([^"]+)"|\bsrcset="([^"]+)"|!\[([^\]]*)\](?:\(\s*<?([^\s)>]+)|\[([^\]]*)\])?/gu;

const readmeImageReferences = (readme: string): string[] => {
  const definitions = new Map(
    [...readme.matchAll(/^ {0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)/gmu)].map(
      (match) => [(match[1] ?? "").toLowerCase(), match[2] ?? ""] as const,
    ),
  );
  return [...readme.matchAll(IMAGE_REFERENCE)].flatMap((match) => {
    const [, src, srcset, alt, inline, label] = match;
    if (src !== undefined) {
      return [src];
    }
    if (srcset !== undefined) {
      return srcset
        .split(",")
        .map((candidate) => candidate.trim().split(/\s+/u)[0] ?? "");
    }
    if (inline !== undefined) {
      return [inline];
    }
    const key = (label === undefined || label === "" ? alt : label) ?? "";
    const destination = definitions.get(key.toLowerCase());
    return destination === undefined ? [] : [destination];
  });
};

// The root README's tour embeds the captured product screenshots by
// repository-relative path; a renamed capture must fail here, not render as
// a broken image on GitHub.
export const findMissingReadmeImages = (
  readme: string,
  exists: (relativePath: string) => boolean,
): string[] => {
  const missing: string[] = [];
  for (const reference of readmeImageReferences(readme)) {
    if (reference === "" || isRemoteReference(reference)) {
      continue;
    }
    if (!exists(imageFilePath(reference)) && !missing.includes(reference)) {
      missing.push(reference);
    }
  }
  return missing;
};

// The Markdown plan runs before package generation. Keep this reader
// independent of the catalog loaded by the full marketing check.
export const checkReadmeImages = (rootDir: string): string[] => {
  const readme = readFileSync(
    nodePath.join(rootDir, ROOT_README_PATH),
    "utf-8",
  );
  return findMissingReadmeImages(readme, (relativePath) =>
    existsSync(nodePath.join(rootDir, relativePath)),
  ).map((reference) => `${ROOT_README_PATH}: missing image ${reference}`);
};

if (import.meta.main) {
  const errors = checkReadmeImages(process.cwd());
  if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("README images verified\n");
}
