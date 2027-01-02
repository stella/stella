import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  PUBLIC_COUNTRIES,
  PUBLIC_COUNTRY_CAPABILITIES,
  PUBLIC_COUNTRY_SURFACE_OPEN,
  PUBLIC_LAW_DOMAINS,
  type PublicCountryCapabilities,
  type PublicCountryCapability,
} from "./public-country-capability";

/**
 * One word in the capability table shows or hides the whole law of a country,
 * so each opening is stated a second time, in a file of its own named
 * `<country>.<domain>.json`. A country opens only where both say so.
 */
const OPENINGS = path.join(import.meta.dir, "..", "public-country-openings");
const openingSchema = v.strictObject({
  capability: v.string(),
  /** The release whose readers say that text is missing for any kind of mark. */
  readsUnknownGapsSince: v.optional(
    v.pipe(v.string(), v.regex(/^v\d+\.\d+\.\d+$/u)),
  ),
});
type Opening = v.InferOutput<typeof openingSchema>;

const REPOSITORY = path.join(import.meta.dir, "..", "..", "..");
/** What turns a kind of mark a reader does not know into the general one. */
const UNKNOWN_GAP_READER = {
  file: "packages/legal-ast/src/inline.ts",
  name: "readableTextGapKind",
} as const;
/** Public before a mark could be of a kind an open page does not know. */
const OPEN_BEFORE_THE_READER: ReadonlySet<string> = new Set([
  "CZE.legislation.json",
  "SVK.legislation.json",
]);

const git = (repository: string, args: readonly string[]) =>
  Bun.spawnSync(["git", "-C", repository, ...args], {
    stderr: "pipe",
    stdout: "pipe",
    timeout: 60_000,
  });

/** Why an opening has to wait for a release, or null where it does not. */
const waitsForRelease = (
  file: string,
  { readsUnknownGapsSince: release }: Opening,
  repository = REPOSITORY,
): string | null => {
  if (!file.endsWith(".legislation.json") || OPEN_BEFORE_THE_READER.has(file)) {
    return null;
  }
  if (release === undefined) {
    return `${file} names no release`;
  }
  // The checkout brings the tags: a test asks no network, and a release that
  // is not here opens nothing.
  const source = git(repository, [
    "show",
    `refs/tags/${release}:${UNKNOWN_GAP_READER.file}`,
  ]);
  if (source.exitCode !== 0) {
    return `${file}: ${release} is no release this checkout holds`;
  }
  const { exports } = new Bun.Transpiler({ loader: "ts" }).scan(
    source.stdout.toString(),
  );
  return exports.includes(UNKNOWN_GAP_READER.name)
    ? null
    : `${file}: ${release} does not read unknown marks`;
};

const isOpenSomewhere = (capability: PublicCountryCapability) =>
  Object.values(PUBLIC_COUNTRY_SURFACE_OPEN).some(
    (surface) => surface[capability],
  );

/** What the table opens, by the name of the file that has to say the same. */
const openedBy = (capabilities: PublicCountryCapabilities) =>
  Object.fromEntries(
    PUBLIC_COUNTRIES.flatMap((country) =>
      PUBLIC_LAW_DOMAINS.flatMap((domain) => {
        const capability = capabilities[country][domain];
        return isOpenSomewhere(capability)
          ? [[`${country}.${domain}.json`, capability]]
          : [];
      }),
    ),
  );

const statedOpenings = async () =>
  Object.fromEntries(
    await Promise.all(
      readdirSync(OPENINGS).map(async (file) => {
        const stated: unknown = await Bun.file(
          path.join(OPENINGS, file),
        ).json();
        return [file, v.parse(openingSchema, stated)] as const;
      }),
    ),
  );

const statedCapabilities = async () =>
  Object.fromEntries(
    Object.entries(await statedOpenings()).map(([file, { capability }]) => [
      file,
      capability,
    ]),
  );

describe("opening a country to the public", () => {
  test("the table opens exactly what the opening files state", async () => {
    const stated = await statedCapabilities();
    expect(stated).toEqual(openedBy(PUBLIC_COUNTRY_CAPABILITIES));
  });

  test("one word in the table opens no country and widens none", async () => {
    const stated = await statedCapabilities();
    for (const country of PUBLIC_COUNTRIES) {
      for (const domain of PUBLIC_LAW_DOMAINS) {
        for (const capability of [
          "admitted",
          "identity_public",
          "pages_public",
        ] as const) {
          if (PUBLIC_COUNTRY_CAPABILITIES[country][domain] === capability) {
            continue;
          }
          const changed = {
            ...PUBLIC_COUNTRY_CAPABILITIES,
            [country]: {
              ...PUBLIC_COUNTRY_CAPABILITIES[country],
              [domain]: capability,
            },
          };
          expect(openedBy(changed)).not.toEqual(stated);
        }
      }
    }
  });

  test("its laws wait for a release that reads marks of unknown kinds", async () => {
    const waiting = Object.entries(await statedOpenings()).flatMap(
      ([file, opening]) => waitsForRelease(file, opening) ?? [],
    );
    expect(waiting).toEqual([]);
  });

  test("a release without that reader, or none, opens no laws", async () => {
    const repository = mkdtempSync(path.join(tmpdir(), "openings-"));
    const release = async (tag: string, source: string) => {
      const file = path.join(repository, UNKNOWN_GAP_READER.file);
      mkdirSync(path.dirname(file), { recursive: true });
      await Bun.write(file, source);
      const identity = ["-c", "user.name=Test", "-c", "user.email=t@e.test"];
      for (const args of [
        ["add", "."],
        [...identity, "commit", "--quiet", "--no-verify", "-m", tag],
        ["tag", "--no-sign", tag],
      ]) {
        expect(git(repository, args).exitCode).toBe(0);
      }
    };
    try {
      expect(git(repository, ["init", "--quiet"]).exitCode).toBe(0);
      await release("v1.0.0", "export const kinds = [];\n");
      const reader = `export const ${UNKNOWN_GAP_READER.name} = 1;\n`;
      await release("v1.0.1", `/*\n${reader}*/\n// ${reader}`);
      await release("v1.1.0", reader);
      const ask = (since: string | undefined, file = "EU.legislation.json") =>
        waitsForRelease(
          file,
          { capability: "pages_public", readsUnknownGapsSince: since },
          repository,
        );
      expect(ask(undefined)).toContain("names no release");
      expect(ask("v1.0.0")).toContain("does not read unknown marks");
      expect(ask("v1.0.1")).toContain("does not read unknown marks");
      expect(ask("v9.9.9")).toContain("is no release this checkout holds");
      expect(ask("v1.1.0")).toBeNull();
      expect(ask(undefined, "CZE.legislation.json")).toBeNull();
      expect(ask(undefined, "EU.caseLaw.json")).toBeNull();
    } finally {
      rmSync(repository, { force: true, recursive: true });
    }
  });
});
