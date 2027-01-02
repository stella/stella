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
  /** The release whose readers show every mark of missing text they are sent. */
  readsUnknownGapsSince: v.optional(
    v.pipe(v.string(), v.regex(/^v\d+\.\d+\.\d+$/u)),
  ),
});
type Opening = v.InferOutput<typeof openingSchema>;

const REPOSITORY = path.join(import.meta.dir, "..", "..", "..");
/**
 * What each reader of a statute needs to show a mark of missing text, by the
 * module it comes from. A release without one of them keeps its readers open
 * in browsers and hosts: the card prints an empty mark, the timeline refuses
 * its page and the embedded preview its provision.
 */
const MARK_READERS = [
  {
    reader: "a mark of an unknown kind",
    file: "packages/legal-ast/src/inline.ts",
    needs: ["readableTextGapKind"],
  },
  {
    reader: "the card of a cited provision",
    file: "packages/decision-reader/src/cited-provision.tsx",
    needs: ["GapsAroundLines"],
  },
  {
    reader: "the timeline of a provision",
    file: "apps/api/src/lib/chat/legislation-result-projections.ts",
    needs: ["missing-in-source", "missing-in-source-part", "most-of-act"],
  },
  {
    reader: "the embedded preview of a provision",
    file: "apps/api/src/lib/chat/decision-reader-projections.ts",
    needs: ["otherGaps"],
  },
] as const;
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

const holdsTag = (release: string, repository = REPOSITORY): boolean =>
  git(repository, ["rev-parse", "--verify", "--quiet", `refs/tags/${release}`])
    .exitCode === 0;

/** The last release whose card, timeline and preview lose a mark. */
const BEFORE_THE_READERS = "v0.10.1";

/** Whether the code, its comments and types aside, has all a reader needs. */
const holdsAll = (
  { file, needs }: Pick<(typeof MARK_READERS)[number], "file" | "needs">,
  source: string,
): boolean => {
  const code = new Bun.Transpiler({
    loader: file.endsWith(".tsx") ? "tsx" : "ts",
  }).transformSync(source);
  return needs.every((word) =>
    new RegExp(`(?<![\\w-])${word}(?![\\w-])`, "u").test(code),
  );
};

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
  if (!holdsTag(release, repository)) {
    return `${file}: ${release} is no release this checkout holds`;
  }
  const lacking = MARK_READERS.flatMap((mark) => {
    const source = git(repository, [
      "show",
      `refs/tags/${release}:${mark.file}`,
    ]);
    return source.exitCode === 0 && holdsAll(mark, source.stdout.toString())
      ? []
      : [mark.reader];
  });
  return lacking.length === 0
    ? null
    : `${file}: ${release} does not show marks in ${lacking.join(", ")}`;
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

  test("its laws wait for a release that shows every mark", async () => {
    const waiting = Object.entries(await statedOpenings()).flatMap(
      ([file, opening]) => waitsForRelease(file, opening) ?? [],
    );
    expect(waiting).toEqual([]);
  });

  test("this tree has what each reader of a mark needs", async () => {
    for (const mark of MARK_READERS) {
      const source = await Bun.file(path.join(REPOSITORY, mark.file)).text();
      expect(holdsAll(mark, source), mark.reader).toBe(true);
    }
  });

  // Skipped, and reported so, in a checkout without its tags.
  test.skipIf(!holdsTag(BEFORE_THE_READERS))(
    "the release before these readers opens no laws",
    () => {
      expect(
        waitsForRelease("EU.legislation.json", {
          capability: "pages_public",
          readsUnknownGapsSince: BEFORE_THE_READERS,
        }),
      ).toMatch(
        /does not show marks in the card .*, the timeline .*, the embedded preview/u,
      );
    },
  );

  test("a release that lacks one of the readers, or none, opens no laws", async () => {
    const repository = mkdtempSync(path.join(tmpdir(), "openings-"));
    const release = async (
      tag: string,
      codeOf: (mark: (typeof MARK_READERS)[number]) => string,
    ) => {
      for (const mark of MARK_READERS) {
        const file = path.join(repository, mark.file);
        mkdirSync(path.dirname(file), { recursive: true });
        await Bun.write(file, codeOf(mark));
      }
      const identity = ["-c", "user.name=Test", "-c", "user.email=t@e.test"];
      for (const args of [
        ["add", "."],
        [
          ...identity,
          "commit",
          "--quiet",
          "--allow-empty",
          "--no-verify",
          "-m",
          tag,
        ],
        ["tag", "--no-sign", tag],
      ]) {
        expect(git(repository, args).exitCode).toBe(0);
      }
    };
    const whole = ({ needs }: (typeof MARK_READERS)[number]) =>
      `export const shown = ${JSON.stringify(needs)};\n`;
    const ask = (since: string | undefined, file = "EU.legislation.json") =>
      waitsForRelease(
        file,
        { capability: "pages_public", readsUnknownGapsSince: since },
        repository,
      );
    try {
      expect(git(repository, ["init", "--quiet"]).exitCode).toBe(0);
      await release("v1.0.0", whole);
      await release("v1.0.1", (mark) => `/*\n${whole(mark)}*/\n`);
      for (const [index, { reader }] of MARK_READERS.entries()) {
        const tag = `v1.1.${String(index)}`;
        await release(tag, (mark) =>
          mark.reader === reader ? "export const shown = [];\n" : whole(mark),
        );
        expect(ask(tag)).toEndWith(`does not show marks in ${reader}`);
      }
      expect(ask("v1.0.0")).toBeNull();
      expect(ask("v1.0.1")).toContain("does not show marks");
      expect(ask(undefined)).toContain("names no release");
      expect(ask("v9.9.9")).toContain("is no release this checkout holds");
      expect(ask(undefined, "CZE.legislation.json")).toBeNull();
      expect(ask(undefined, "EU.caseLaw.json")).toBeNull();
    } finally {
      rmSync(repository, { force: true, recursive: true });
    }
  });
});
