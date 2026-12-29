import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import pathUtils from "node:path";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import {
  assertProperty,
  propertyConfig,
  propertyTestTimeout,
  runDetails,
} from "@stll/property-testing";

import {
  moveSkillFiles,
  RELINK_FILE_MAX_CHARS,
  relinkMarkdown,
} from "./file-changes";
import { createMovedLinkFilter, type MovedText } from "./moved-link-filter";

const { posix } = pathUtils;

const COPY_VERSION = "1.0";

const NAMES = [
  "terms.md",
  "TERMS.md",
  "100%.md",
  "x%41.md",
  "a b.md",
  "a  b.md",
  "a(b)_c.md",
  "a&#97;b.md",
  "a&amp;b.md",
  // One name, composed and decomposed.
  "D\u016Fkaz 1.md",
  "Du\u030Akaz 1.md",
  "fj;notes.md",
  "logo.png",
  "notes.txt",
  "\u{1F600}.markdown",
  "odd\uFFFDname.md",
];
const FOLDERS = ["", "docs", "Docs", "docs/new folder", "50%", "a&b/c"];

const pathArbitrary = fc.oneof(
  {
    weight: 12,
    arbitrary: fc
      .tuple(fc.constantFrom(...FOLDERS), fc.constantFrom(...NAMES))
      .map(([folder, name]) => posix.join(folder, name)),
  },
  // A file at a path other files use as their folder.
  { weight: 1, arbitrary: fc.constantFrom("docs", "docs/new folder") },
);

const everyByte = (text: string) =>
  [...new TextEncoder().encode(text)]
    .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
    .join("");
const everyReference = (text: string) =>
  Array.from(
    text,
    (char) => `&#${char.codePointAt(0) ?? panic("no character")};`,
  ).join("");
/** Ways an author can write the same path in a link destination. */
const SPELLINGS: readonly ((path: string) => string)[] = [
  (path) => path,
  (path) => encodeURI(path),
  (path) => encodeURIComponent(path).toLowerCase(),
  everyByte,
  everyReference,
  // The percent sign of an escape can itself be escaped.
  (path) => everyReference(everyByte(path)),
  (path) => path.replaceAll(/[!-/:-@[-`{-~]/gu, (mark) => `\\${mark}`),
  (path) => path.replaceAll("&", "&amp;").replaceAll("fj", "&fjlig;"),
  (path) => path.replaceAll("e", "&#x65;").replaceAll("m", "%6D"),
  (path) => path.replaceAll("\uFFFD", "&#128;"),
  (path) => path.replaceAll("\u016F", "u\u030A"),
  (path) => path.toUpperCase(),
  (path) => `${path}/.`,
  (path) => `${path}/x/..`,
];
/** Ways a Markdown text can hold a destination or a file name. */
const HOLDERS: readonly ((href: string) => string)[] = [
  (href) => `[t](${href})`,
  (href) => `[t](<${href}> "title")`,
  (href) => `[t](${href}?q=1#part)`,
  (href) => `![t](${href})`,
  (href) => `[![t](${href})](${href})`,
  (href) => `[ref]: ${href}`,
  (href) => `[ref]:\n<${href}>\n'title'`,
  (href) => `\\\\[t](${href})`,
  (href) => `| a |\n| - |\n| [t](${href}) \`${href}\` |`,
  (href) => `\`${href}\``,
  (href) => `\`\` ${href} \`\``,
  (href) => `> - \`${href.replaceAll(" ", "\n>   ")}\``,
  (href) => `\`${href.replaceAll(" ", "\r\n")}\``,
  (href) => `\`\`\`\n[t](${href})\n\`\`\``,
];

type Skill = {
  files: Map<string, string>;
  moves: Map<string, string>;
};

/** The link from one file to another path, by way of the folders they share. */
const relative = (from: string, to: string) => {
  const parent = from.split("/").slice(0, -1);
  const parts = to.split("/");
  while (parent.length > 0 && parent[0] === parts[0]) {
    parent.shift();
    parts.shift();
  }
  return [...parent.map(() => ".."), ...parts].join("/");
};

const skillArbitrary: fc.Arbitrary<Skill> = fc
  .uniqueArray(pathArbitrary, { minLength: 2, maxLength: 6 })
  .chain((paths) =>
    fc
      .record({
        texts: fc.array(
          fc.array(
            fc.oneof(
              {
                weight: 6,
                arbitrary: fc.record({
                  target: fc.oneof(fc.constantFrom(...paths), pathArbitrary),
                  reach: fc.constantFrom(
                    "relative",
                    "dot",
                    "root",
                    "bare",
                    "folder",
                  ),
                  spell: fc.constantFrom(...SPELLINGS),
                  hold: fc.constantFrom(...HOLDERS),
                }),
              },
              {
                weight: 1,
                arbitrary: fc.string({
                  unit: fc.constantFrom(
                    ...Array.from("[]()<>`\\&#;%4a:/.\n |"),
                  ),
                  maxLength: 24,
                }),
              },
            ),
            { maxLength: 4 },
          ),
          { minLength: paths.length, maxLength: paths.length },
        ),
        moved: fc.subarray(paths, { minLength: 1 }),
        // A folder rename keeps each name; a file rename keeps the folder.
        kind: fc.constantFrom("folder", "rename", "anywhere"),
        free: fc.uniqueArray(pathArbitrary, { minLength: 6, maxLength: 6 }),
      })
      .map(({ texts, moved, kind, free }) => {
        const files = new Map(
          paths.map((path, index) => [
            path,
            (texts[index] ?? [])
              .map((part) => {
                if (typeof part === "string") {
                  return part;
                }
                const { target, reach, spell, hold } = part;
                const link = {
                  relative: relative(path, target),
                  dot: `./${relative(path, target)}`,
                  root: `/${target}`,
                  bare: target,
                  folder: relative(path, posix.dirname(target)) || ".",
                }[reach];
                return hold(spell(link));
              })
              .join("\n\n"),
          ]),
        );
        const taken = new Set(paths);
        const moves = new Map<string, string>();
        for (const [index, path] of moved.entries()) {
          const to = {
            folder: posix.join("moved", path),
            rename: posix.join(posix.dirname(path), `new-${index}.md`),
            anywhere: free[index] ?? path,
          }[kind];
          if (!taken.has(to)) {
            taken.add(to);
            moves.set(path, to);
          }
        }
        return { files, moves };
      }),
  );

const isMarkdown = (path: string) => /\.(?:md|markdown)$/iu.test(path);

/** Every Markdown text of the skill, with where it goes. */
const markdownTexts = ({ files, moves }: Skill): MovedText[] =>
  [...files]
    .map(([from, content]) => ({
      content,
      from,
      to: moves.get(from) ?? from,
    }))
    .filter(({ from, to }) => isMarkdown(from) || isMarkdown(to));

const parsed = ({ files, moves }: Skill, { content, from, to }: MovedText) =>
  relinkMarkdown(content, from, to, {
    moved: moves,
    paths: new Set(files.keys()),
  });

/** Whether a filter lets through every text a parse would change. */
const keepsEveryChange = (
  filterFor: (moves: Skill["moves"]) => (text: MovedText) => boolean,
) =>
  fc.property(skillArbitrary, (skill) => {
    const mayChange = filterFor(skill.moves);
    return markdownTexts(skill).every(
      (text) => mayChange(text) || parsed(skill, text) === text.content,
    );
  });

const movedText = async ({ files, moves }: Skill) => {
  const changes = (
    await moveSkillFiles({
      files: [...files].map(([path, content]) => ({
        path,
        content,
        originalMediaType: null,
      })),
      moves,
      expectedCopyVersion: COPY_VERSION,
    })
  ).unwrap();
  return new Map(changes.map(({ path, content }) => [path, content]));
};

describe("the files a move parses", () => {
  test(
    "a move that skips files writes what parsing every file would",
    async () => {
      await assertProperty(
        "a move that skips files writes what parsing every file would",
        fc.property(skillArbitrary, async (skill) => {
          const written = await movedText(skill);
          for (const text of markdownTexts(skill)) {
            if (!text.from.endsWith(".png") && !text.to.endsWith(".png")) {
              expect(written.get(text.from) ?? text.content).toBe(
                parsed(skill, text),
              );
            }
          }
        }),
        { numRuns: 1000 },
      );
    },
    propertyTestTimeout(60_000),
  );

  test(
    "the filter lets through every text a parse would change",
    async () => {
      await assertProperty(
        "the filter lets through every text a parse would change",
        keepsEveryChange(createMovedLinkFilter),
        { numRuns: 2000 },
      );
    },
    propertyTestTimeout(60_000),
  );

  // The property above has to catch the shortcuts someone would try next.
  test.each<[string, (moves: Skill["moves"]) => (text: MovedText) => boolean]>([
    [
      "the raw path",
      (moves) =>
        ({ content }) =>
          [...moves.keys()].some((path) => content.includes(path)),
    ],
    [
      "the raw file name, and files that change folder",
      (moves) =>
        ({ content, from, to }) =>
          posix.dirname(from) !== posix.dirname(to) ||
          [...moves.keys()].some((path) =>
            content.includes(posix.basename(path)),
          ),
    ],
    [
      "the percent-decoded file name, and files that change folder",
      (moves) =>
        ({ content, from, to }) => {
          const text = content.replaceAll(/(?:%[\da-f]{2})+/giu, (run) =>
            Result.try(() => decodeURIComponent(run)).unwrapOr(run),
          );
          return (
            posix.dirname(from) !== posix.dirname(to) ||
            [...moves.keys()].some((path) =>
              text.includes(posix.basename(path)),
            )
          );
        },
    ],
  ])("a filter on %s misses a change", async (_, filterFor) => {
    expect(
      (
        await runDetails(
          keepsEveryChange(filterFor),
          propertyConfig({ numRuns: 2000, seed: 1 }),
        )
      ).failed,
    ).toBe(true);
  });

  test("text that names no moved file, or is not Markdown, is not parsed", () => {
    const mayChange = createMovedLinkFilter(
      new Map([["docs/small.md", "docs/tiny.md"]]),
    );
    const at = (path: string, content: string) =>
      mayChange({ content, from: path, to: path });
    expect(at("docs/a.md", "[x](other.md) `code`")).toBe(false);
    expect(at("docs/a.txt", "[x](small.md)")).toBe(false);
    expect(at("docs/a.md", "small.md in prose")).toBe(false);
    expect(at("docs/a.md", "[x](small.md)")).toBe(true);
  });
});

describe("the text a move may parse", () => {
  const big = `${"Text. ".repeat(RELINK_FILE_MAX_CHARS / 6)}\n\n`;
  const move = async (content: string) =>
    await moveSkillFiles({
      files: [
        { path: "big.md", content, originalMediaType: null },
        { path: "small.md", content: "Text", originalMediaType: null },
      ],
      moves: new Map([["small.md", "docs/small.md"]]),
      expectedCopyVersion: COPY_VERSION,
    });

  test("a large file with a link to the moved one refuses the move", async () => {
    const result = await move(`${big}[x](small.md)`);
    expect(Result.isError(result) && result.error).toMatchObject({
      status: 413,
      code: SKILL_RESOURCE_REFUSAL_CODE.linksTooLarge,
    });
  });

  test("a large file with other links does not stand in the way", async () => {
    const result = await move(`${big}[x](other.md)`);
    expect(result.unwrap().map(({ path }) => path)).toEqual(["small.md"]);
  });
});
