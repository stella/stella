// A comment that says code or data was ported, adapted, vendored, derived,
// transcribed or copied from a named third-party project must be backed by a
// notice file that names that project. The notice files are, in order of
// reach: the repository's root `NOTICE`, the owning package's `NOTICE` or
// `THIRD_PARTY_NOTICES`, and a `LICENSE`, `NOTICE` or `*.LICENSE` file in the
// commented file's own directory. A published package (one whose manifest
// is not `"private": true`) ships only what its `files` list names, so for
// its sources the root `NOTICE` does not count and a package notice counts
// only when the package ships it.
//
// A claim is third-party when its paragraph names a licence (an SPDX-style
// identifier such as MIT, BSD-3-Clause or Apache-2.0, or "licensed under") or
// links a code host repository. The project is the first name after the
// claim's verb; a generic word such as "upstream" defers to the linked
// repository's name.
//
// Design and approach references are not copies and need no notice. They are
// exempt in two ways, both defined below in one vocabulary: phrasings without
// a provenance verb ("informed by X", "as X does", "following X", "after X")
// never match, and a provenance verb whose own subject is a design word
// ("Approach adapted from X") is a design reference.
//
// (Each verb below sits in backticks so this header is not itself a claim.)
// Flagged:   `Adapted from` react-colorful (MIT)  where no reachable notice names it
// Accepted:  `Ported from` t3code (MIT)           the root NOTICE names t3code
// Accepted:  `Approach adapted from` t3code (MIT) a design reference

import type { Plugin } from "@oxlint/plugins";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { locator } from "../packages/scripts/src/syntax-tree.ts";
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isCallTo,
  isStringLiteral,
} from "./utils.ts";

const RULE_NAME = "third-party-notices";
const FIXTURE_PATH_SUFFIX =
  ".oxlint-plugins/__fixtures__/third-party-notices.fixture.ts";
// The fixture cannot vary the repository's notices or manifests, so each case
// there passes a whole repository view to this marker call.
const FIXTURE_CASE_CALLEE = "thirdPartyNoticeCase";

// --- Vocabulary --------------------------------------------------------------

/** Verbs that say code or data was taken from somewhere, each before "from". */
export const PROVENANCE_VERBS = [
  "ported",
  "adapted",
  "vendored",
  "derived",
  "transcribed",
  "copied",
] as const;

/** Words allowed between a provenance verb and its "from". */
export const PROVENANCE_VERB_QUALIFIERS = [
  "verbatim",
  "directly",
  "largely",
  "mostly",
  "partly",
  "in part",
] as const;

/** Noun forms of the same claim, each before the source ("a port of X"). */
export const PROVENANCE_NOUNS = ["port of"] as const;

/**
 * Subjects that make a provenance verb a design reference when one is the
 * verb's own subject, the word right before it (a linking "is", "was", "are"
 * or "were" aside): "Approach adapted from X" copies no code, while "The
 * pattern matching code was copied from X" does.
 */
export const DESIGN_REFERENCE_SUBJECTS = [
  "approach",
  "design",
  "idea",
  "ideas",
  "technique",
  "pattern",
  "behaviour",
  "behavior",
  "inspiration",
] as const;

/**
 * Design phrasings that carry no provenance verb and therefore never match.
 * Listed so the exemption is explicit; the detector needs no code for them.
 */
export const DESIGN_REFERENCE_PHRASES = [
  "informed by",
  "inspired by",
  "modelled on",
  "modeled on",
  "as X does",
  "following X",
  "follows X",
  "after X",
  "cross-checked against",
] as const;

/** Words after the verb that are not a project name and are skipped. */
const NAME_SKIP_WORDS = new Set(["the", "a", "an", "its", "their"]);

/** Words that refer to a third party without naming it. */
const GENERIC_SOURCE_WORDS = new Set([
  "upstream",
  "third-party",
  "original",
  "source",
  "project",
]);

const escapeRegex = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const spaced = (text: string): string =>
  escapeRegex(text).replaceAll(" ", "\\s+");

const PROVENANCE_CLAIM = new RegExp(
  `\\b(?:(?:${PROVENANCE_VERBS.join("|")})` +
    `(?:\\s+(?:${PROVENANCE_VERB_QUALIFIERS.map(spaced).join("|")}))?\\s+from` +
    `|${PROVENANCE_NOUNS.map(spaced).join("|")})\\s+`,
  "giu",
);

const MAY_HOLD_PROVENANCE_CLAIM = new RegExp(
  PROVENANCE_CLAIM.source.replaceAll(
    String.raw`\s+`,
    () => String.raw`[\s/*!]+`,
  ),
  "iu",
);

/**
 * A cheap whole-file gate before comments are grouped. Comment markers may sit
 * between the words of a claim wrapped across line comments.
 */
export const mayHoldProvenanceClaim = (source: string): boolean =>
  MAY_HOLD_PROVENANCE_CLAIM.test(source);

const DESIGN_SUBJECT = new RegExp(
  `\\b(?:${DESIGN_REFERENCE_SUBJECTS.join("|")})(?:\\s+(?:is|was|are|were))?\\s*$`,
  "iu",
);

const LICENCE_IDENTIFIER =
  /\b(?:MIT|ISC|0BSD|BSD(?:-[234]-Clause)?|Apache(?:-2\.0)?|MPL(?:-2\.0)?|A?L?GPL(?:-[23]\.0)?|CC[- ]BY(?:-SA)?(?: \d\.\d)?|CC0|Unlicense|Zlib|BlueOak(?:-1\.0\.0)?|Unicode-(?:3\.0|DFS-2016))\b/u;
const LICENCE_PHRASE = /\blicen[cs]ed under\b|\b[\w.-]+-licensed\b/iu;
const CODE_HOST_REPOSITORY =
  /\bhttps?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|codeberg\.org|bitbucket\.org)\/[\w.-]+\/([\w.-]+?)(?:\.git)?(?=[/#?\s)>,`'"]|\.?$|\.\s)/mu;
const CODE_HOST_REPOSITORIES = new RegExp(CODE_HOST_REPOSITORY.source, "gmu");

const SENTENCE_END = /[.;!?](?=\s|$)|\r?\n[ \t]*\r?\n/gu;
const PARAGRAPH_END = /\r?\n[ \t]*\r?\n/gu;

// --- Detection ---------------------------------------------------------------

export type ThirdPartyClaim = {
  /** The project the claim names, or null when it names none. */
  project: string | null;
  /** Offset of the claim's verb in the scanned text. */
  offset: number;
  /** Offset just past the text the project name was read from. */
  end: number;
};

const lastEndBefore = (text: string, pattern: RegExp, offset: number) => {
  let start = 0;
  for (const match of text.slice(0, offset).matchAll(pattern)) {
    start = match.index + match[0].length;
  }
  return start;
};

const firstEndFrom = (text: string, pattern: RegExp, offset: number) => {
  const tail = text.slice(offset);
  const match = new RegExp(pattern.source, "u").exec(tail);
  return match === null ? text.length : offset + match.index;
};

const LEADING_PUNCTUATION = new Set("`\"'([{<*_");
const TRAILING_PUNCTUATION = new Set("`\"')]}>*_,:;!?.");

// Trimmed by scanning rather than an end-anchored repetition, which
// backtracks super-linearly on a long run of punctuation.
const cleanToken = (token: string): string => {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_PUNCTUATION.has(token.charAt(start))) {
    start += 1;
  }
  while (end > start && TRAILING_PUNCTUATION.has(token.charAt(end - 1))) {
    end -= 1;
  }
  return token.slice(start, end).replace(/['’]s$/u, "");
};

const isLicenceWord = (token: string): boolean =>
  LICENCE_PHRASE.test(token) ||
  new RegExp(`^(?:${LICENCE_IDENTIFIER.source})$`, "u").test(token);

const projectAfter = (source: string, repository: string | null) => {
  for (const raw of source.split(/\s+/u)) {
    const token = cleanToken(raw);
    if (token === "" || isLicenceWord(token)) {
      continue;
    }
    const lower = token.toLowerCase();
    if (NAME_SKIP_WORDS.has(lower)) {
      continue;
    }
    // A linked repository is named by its repository name.
    if (/^https?:\/\//u.test(token)) {
      return CODE_HOST_REPOSITORY.exec(token)?.[1] ?? repository;
    }
    return GENERIC_SOURCE_WORDS.has(lower) ? repository : token;
  }
  return repository;
};

/**
 * The third-party provenance claims in one comment's text. `text` keeps the
 * comment's line structure; its decoration (leading `*`) may remain.
 */
export const findThirdPartyClaims = (text: string): ThirdPartyClaim[] => {
  const claims: ThirdPartyClaim[] = [];
  for (const match of text.matchAll(PROVENANCE_CLAIM)) {
    const offset = match.index;
    const sentenceStart = lastEndBefore(text, SENTENCE_END, offset);
    if (DESIGN_SUBJECT.test(text.slice(sentenceStart, offset))) {
      continue;
    }
    const paragraphStart = lastEndBefore(text, PARAGRAPH_END, offset);
    const paragraphEnd = firstEndFrom(text, PARAGRAPH_END, offset);
    const paragraph = text.slice(paragraphStart, paragraphEnd);
    const linked = new Set(
      Array.from(paragraph.matchAll(CODE_HOST_REPOSITORIES), (link) => link[1]),
    );
    if (
      !LICENCE_IDENTIFIER.test(paragraph) &&
      !LICENCE_PHRASE.test(paragraph) &&
      linked.size === 0
    ) {
      continue;
    }
    const sourceStart = offset + match[0].length;
    const sentenceEnd = firstEndFrom(text, SENTENCE_END, sourceStart);
    // A link in the claim's own sentence names it; a link elsewhere in the
    // paragraph does only when it is the paragraph's one repository.
    const inSentence = CODE_HOST_REPOSITORY.exec(
      text.slice(sentenceStart, sentenceEnd),
    )?.[1];
    const repository =
      inSentence ??
      (linked.size === 1 ? (linked.values().next().value ?? null) : null);
    claims.push({
      offset,
      end:
        inSentence === undefined && repository !== null
          ? paragraphEnd
          : sentenceEnd,
      project: projectAfter(text.slice(sourceStart, sentenceEnd), repository),
    });
  }
  return claims;
};

// --- Notices -----------------------------------------------------------------

export type PackageManifest = {
  /** Repository-relative directory, "" for the repository root. */
  directory: string;
  published: boolean;
  /** The manifest's `files` list, or null when it ships everything. */
  files: readonly string[] | null;
};

/** What the check reads of the repository; paths are repository-relative. */
export type NoticeRepository = {
  packageOf: (file: string) => PackageManifest | null;
  read: (file: string) => string | null;
  list: (directory: string) => readonly string[];
};

const ADJACENT_NOTICE = /^(?:LICENSE|LICENCE|NOTICE)$|\.LICENSE$/u;
const PACKAGE_NOTICES = ["NOTICE", "THIRD_PARTY_NOTICES"] as const;
const ALWAYS_SHIPPED = /^(?:LICENSE|LICENCE)(?:\.\w+)?$/iu;

const join = (directory: string, name: string): string =>
  directory === "" ? name : `${directory}/${name}`;

// A `files` entry as npm reads it: `**/` spans zero or more directories,
// `**` any path, `*` and `?` stay within one segment, and an entry that
// names a directory ships everything under it.
const GLOB_TOKEN = /\*\*\/|\*\*|\*|\?|[^*?]+/gu;

const globPattern = (glob: string): RegExp => {
  const body = (glob.match(GLOB_TOKEN) ?? [])
    .map((token) => {
      switch (token) {
        case "**/":
          return "(?:.*/)?";
        case "**":
          return ".*";
        case "*":
          return "[^/]*";
        case "?":
          return "[^/]";
        default:
          return escapeRegex(token);
      }
    })
    .join("");
  return new RegExp(`^${body}(?:/.*)?$`, "u");
};

const ships = (manifest: PackageManifest, file: string): boolean => {
  if (manifest.files === null) {
    return true;
  }
  const relative =
    manifest.directory === ""
      ? file
      : file.slice(manifest.directory.length + 1);
  if (ALWAYS_SHIPPED.test(relative)) {
    return true;
  }
  // Entries apply in order and a `!` entry excludes, so the last match decides.
  let shipped = false;
  for (const entry of manifest.files) {
    const excluded = entry.startsWith("!");
    const glob = (excluded ? entry.slice(1) : entry)
      .replace(/^\.\//u, "")
      .replace(/\/$/u, "");
    if (globPattern(glob).test(relative)) {
      shipped = !excluded;
    }
  }
  return shipped;
};

/** The notice files that can attribute code in `file`. */
export const noticeFilesFor = (
  file: string,
  repository: NoticeRepository,
): string[] => {
  const directory =
    path.posix.dirname(file) === "." ? "" : path.posix.dirname(file);
  const manifest = repository.packageOf(file);
  const adjacent = repository
    .list(directory)
    .filter((name) => ADJACENT_NOTICE.test(name))
    .map((name) => join(directory, name));
  const packaged =
    manifest === null
      ? []
      : PACKAGE_NOTICES.map((name) => join(manifest.directory, name));
  if (manifest?.published === true) {
    return [...new Set([...packaged, ...adjacent])].filter((notice) =>
      ships(manifest, notice),
    );
  }
  return [...new Set(["NOTICE", ...packaged, ...adjacent])];
};

// The bare name of a scoped project counts, but not as the tail of another
// scope's package name.
const namesProject = (notice: string, project: string): boolean => {
  const names = [project, project.replace(/^@[^/]+\//u, "")];
  return names.some((name) =>
    new RegExp(
      `(?<![\\w-])(?<!@[\\w.-]+/)${escapeRegex(name)}(?![\\w-])`,
      "iu",
    ).test(notice),
  );
};

export type NoticeFailure = { offset: number; end: number; message: string };

/** Every claim in `text` (a comment in `file`) that no notice backs. */
export const checkThirdPartyNotices = (
  file: string,
  text: string,
  repository: NoticeRepository,
): NoticeFailure[] => {
  const claims = findThirdPartyClaims(text);
  if (claims.length === 0) {
    return [];
  }
  const manifest = repository.packageOf(file);
  const notices = noticeFilesFor(file, repository).flatMap((notice) => {
    const contents = repository.read(notice);
    return contents === null ? [] : [contents];
  });
  return claims.flatMap(({ offset, end, project }): NoticeFailure[] => {
    if (project === null) {
      return [
        {
          offset,
          end,
          message:
            "This comment says code or data came from a third party but names no project; name it, and name it in a notice file.",
        },
      ];
    }
    if (notices.some((notice) => namesProject(notice, project))) {
      return [];
    }
    const where =
      manifest?.published === true
        ? `a notice file that ${manifest.directory}/package.json \`files\` ships (the package's NOTICE or THIRD_PARTY_NOTICES, or an adjacent *.LICENSE)`
        : "the root NOTICE, the package's NOTICE or THIRD_PARTY_NOTICES, or an adjacent *.LICENSE";
    return [
      {
        offset,
        end,
        message: `\`${project}\` is named as the source of ported code or data, but no notice file names it. Add its licence and copyright to ${where}.`,
      },
    ];
  });
};

// --- Filesystem repository -----------------------------------------------------

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
};

const manifestCache = new Map<string, PackageManifest | null>();
const textCache = new Map<string, string | null>();
const listCache = new Map<string, readonly string[]>();

export const filesystemRepository = (root: string): NoticeRepository => {
  const manifestIn = (directory: string): PackageManifest | null => {
    const key = path.join(root, directory);
    const cached = manifestCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const manifestPath = path.join(key, "package.json");
    let manifest: PackageManifest | null = null;
    if (existsSync(manifestPath)) {
      const json = readJson(manifestPath);
      const record = typeof json === "object" && json !== null ? json : {};
      const files = "files" in record ? record.files : undefined;
      manifest = {
        directory,
        published: !("private" in record) || record.private !== true,
        files: Array.isArray(files)
          ? files.filter((entry) => typeof entry === "string")
          : null,
      };
    }
    manifestCache.set(key, manifest);
    return manifest;
  };
  return {
    packageOf: (file) => {
      let directory = path.posix.dirname(file);
      for (;;) {
        const current = directory === "." ? "" : directory;
        const manifest = manifestIn(current);
        if (manifest !== null) {
          return manifest;
        }
        if (current === "") {
          return null;
        }
        directory = path.posix.dirname(directory);
      }
    },
    read: (file) => {
      const key = path.join(root, file);
      if (!textCache.has(key)) {
        textCache.set(
          key,
          existsSync(key) && statSync(key).isFile()
            ? readFileSync(key, "utf-8")
            : null,
        );
      }
      return textCache.get(key) ?? null;
    },
    list: (directory) => {
      const key = path.join(root, directory);
      const cached = listCache.get(key);
      if (cached !== undefined) {
        return cached;
      }
      const names: readonly string[] = existsSync(key) ? readdirSync(key) : [];
      listCache.set(key, names);
      return names;
    },
  };
};

// --- Comments ----------------------------------------------------------------

type SourceComment = {
  type: string;
  value: string;
  range: [number, number];
};

const isSourceComment = (comment: unknown): comment is SourceComment =>
  typeof comment === "object" &&
  comment !== null &&
  "value" in comment &&
  typeof comment.value === "string" &&
  "type" in comment &&
  typeof comment.type === "string" &&
  "range" in comment &&
  Array.isArray(comment.range);

type CommentGroup = { text: string; start: number };

/**
 * Comments as prose: a block comment alone, consecutive line comments joined,
 * one text line per source line so an offset maps back to a line.
 */
export const commentGroups = (
  comments: readonly SourceComment[],
  source: string,
): CommentGroup[] => {
  const groups: CommentGroup[] = [];
  let lastLineEnd = -1;
  for (const comment of comments) {
    const [start, end] = comment.range;
    const value = comment.value.replaceAll(/^[ \t]*\*(?!\/)/gmu, " ");
    const previous = groups.at(-1);
    const adjacent =
      comment.type === "Line" &&
      previous !== undefined &&
      lastLineEnd >= 0 &&
      /^[ \t]*\r?\n[ \t]*$/u.test(source.slice(lastLineEnd, start));
    if (adjacent) {
      previous.text += `\n${value.replace(/^[/!]/u, "")}`;
    } else {
      groups.push({
        text: comment.type === "Line" ? value.replace(/^[/!]/u, "") : value,
        start,
      });
    }
    lastLineEnd = comment.type === "Line" ? end : -1;
  }
  return groups;
};

// --- Fixture cases -----------------------------------------------------------

type FixtureCase = {
  file: string;
  comment: string;
  repository: NoticeRepository;
};

const staticString = (node: unknown): string | null =>
  isStringLiteral(node) ? node.value : null;

const staticEntries = (node: unknown): Map<string, unknown> | null => {
  if (
    !isAstNode(node) ||
    node.type !== "ObjectExpression" ||
    !Array.isArray(node.properties)
  ) {
    return null;
  }
  const entries = new Map<string, unknown>();
  for (const property of node.properties) {
    if (!isAstNode(property) || property.type !== "Property") {
      return null;
    }
    const key =
      property.computed === true
        ? null
        : (staticString(property.key) ?? getPropertyName(property.key));
    if (key === null) {
      return null;
    }
    entries.set(key, property.value);
  }
  return entries;
};

const staticStrings = (node: unknown): string[] | null => {
  if (
    !isAstNode(node) ||
    node.type !== "ArrayExpression" ||
    !Array.isArray(node.elements)
  ) {
    return null;
  }
  const strings = node.elements.map(staticString);
  return strings.every((item) => item !== null) ? strings : null;
};

const fixtureManifests = (node: unknown): PackageManifest[] | null => {
  const entries = staticEntries(node);
  if (entries === null) {
    return null;
  }
  const manifests: PackageManifest[] = [];
  for (const [directory, value] of entries) {
    const fields = staticEntries(value);
    const published = staticString(fields?.get("published"));
    const files =
      fields?.has("files") === true ? staticStrings(fields.get("files")) : null;
    if (published !== "true" && published !== "false") {
      return null;
    }
    if (fields?.has("files") === true && files === null) {
      return null;
    }
    manifests.push({ directory, published: published === "true", files });
  }
  return manifests;
};

const fixtureCase = (node: unknown): FixtureCase | null => {
  const entries = staticEntries(node);
  const file = staticString(entries?.get("file"));
  const comment = staticString(entries?.get("comment"));
  const manifests = fixtureManifests(entries?.get("packages"));
  const noticeEntries = staticEntries(entries?.get("notices"));
  if (
    file === null ||
    comment === null ||
    manifests === null ||
    noticeEntries === null
  ) {
    return null;
  }
  const notices = new Map<string, string>();
  for (const [notice, value] of noticeEntries) {
    const text = staticString(value);
    if (text === null) {
      return null;
    }
    notices.set(notice, text);
  }
  const repository: NoticeRepository = {
    packageOf: (target) =>
      manifests
        .filter(
          ({ directory }) =>
            directory === "" || target.startsWith(`${directory}/`),
        )
        .toSorted((a, b) => b.directory.length - a.directory.length)
        .at(0) ?? null,
    read: (notice) => notices.get(notice) ?? null,
    list: (directory) =>
      [...notices.keys()]
        .filter(
          (notice) =>
            (path.posix.dirname(notice) === "."
              ? ""
              : path.posix.dirname(notice)) === directory,
        )
        .map((notice) => path.posix.basename(notice)),
  };
  return { file, comment, repository };
};

// --- Rule --------------------------------------------------------------------

const repositoryRelative = (filename: string): string => {
  const root = `${process.cwd().replaceAll("\\", "/")}/`;
  return filename.startsWith(root) ? filename.slice(root.length) : filename;
};

type ClaimLines = { file: string; line: number; lastLine: number };

/**
 * First-week rollout: only claims this change touched, from the verb through
 * the project name (scripts/guard-rollouts/third-party-notices.json).
 */
const claimTouched = ({ file, line, lastLine }: ClaimLines): boolean =>
  Array.from({ length: lastLine - line + 1 }, (_, index) => line + index).some(
    (claimLine) =>
      guardEnforcesLine({ guard: RULE_NAME, file, line: claimLine }),
  );

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          fixtureCase:
            "A third-party notice fixture case must be one literal with file, comment, packages and notices.",
          unattributed: "{{failure}}",
        },
        schema: [],
      },
      createOnce(context) {
        let filename = "";
        let isFixture = false;

        return {
          before() {
            filename = filenameForContext(context);
            isFixture = filename.endsWith(FIXTURE_PATH_SUFFIX);
            return true;
          },
          CallExpression(node) {
            if (!isFixture || !isCallTo(node, FIXTURE_CASE_CALLEE)) {
              return;
            }
            const fixture =
              node.arguments.length === 1
                ? fixtureCase(node.arguments[0])
                : null;
            if (fixture === null) {
              context.report({ node, messageId: "fixtureCase" });
              return;
            }
            for (const { message } of checkThirdPartyNotices(
              fixture.file,
              fixture.comment,
              fixture.repository,
            )) {
              context.report({
                data: { failure: message },
                node,
                messageId: "unattributed",
              });
            }
          },
          Program() {
            const source = context.sourceCode.text;
            if (!mayHoldProvenanceClaim(source)) {
              return;
            }
            const file = repositoryRelative(filename);
            const repository = filesystemRepository(process.cwd());
            const comments = context.sourceCode
              .getAllComments()
              .filter(isSourceComment);
            for (const group of commentGroups(comments, source)) {
              const locate = locator(group.text);
              for (const { offset, end, message } of checkThirdPartyNotices(
                file,
                group.text,
                repository,
              )) {
                const firstLine =
                  context.sourceCode.getLocFromIndex(group.start).line - 1;
                const line = firstLine + locate(offset).line;
                const lastLine = firstLine + locate(end).line;
                if (!claimTouched({ file: filename, line, lastLine })) {
                  continue;
                }
                context.report({
                  data: { failure: message },
                  loc: {
                    start: { line, column: 0 },
                    end: { line, column: 0 },
                  },
                  messageId: "unattributed",
                });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
