import { panic } from "better-result";
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";

import { STELLA_CLI_LIBRARY_MARKDOWN_VERSION } from "../../api-contract/src/stella-cli.ts";
import packageJson from "../package.json" with { type: "json" };

const CHANGESETS = new URL("../../../.changeset/", import.meta.url);
const OWN_CHANGESET = "library-markdown-books.md";

const BUMPS = ["patch", "minor", "major"] as const;

/** The version the pending changesets give this package. */
const nextVersion = (): string => {
  const levels = readdirSync(CHANGESETS)
    .filter((name) => name.endsWith(".md"))
    .map(
      (name) =>
        /^"@stll\/cli": (?<level>patch|minor|major)$/mu.exec(
          readFileSync(new URL(name, CHANGESETS), "utf-8"),
        )?.groups?.["level"],
    );
  const bump = BUMPS.findLast((level) => levels.includes(level));
  const [major = 0, minor = 0, patch = 0] = packageJson.version
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  switch (bump) {
    case "major":
      return `${String(major + 1)}.0.0`;
    case "minor":
      return `${String(major)}.${String(minor + 1)}.0`;
    case "patch":
      return `${String(major)}.${String(minor)}.${String(patch + 1)}`;
    case undefined:
      return packageJson.version;
    default:
      bump satisfies never;
      return panic("Unhandled version bump");
  }
};

test("the version named for Markdown books is the one that brings them", () => {
  // Until its changeset is applied, the version is the one the next release
  // gets; if another release comes first, the constant has to follow.
  if (existsSync(new URL(OWN_CHANGESET, CHANGESETS))) {
    expect(STELLA_CLI_LIBRARY_MARKDOWN_VERSION).toBe(nextVersion());
    return;
  }
  expect(
    Bun.semver.order(STELLA_CLI_LIBRARY_MARKDOWN_VERSION, packageJson.version),
  ).toBeLessThanOrEqual(0);
});
