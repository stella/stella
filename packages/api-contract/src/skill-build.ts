import { panic } from "better-result";
import * as v from "valibot";

import { SKILL_RESOURCE_PATH_PATTERN } from "./agent-skills";
import { apiDateSchema } from "./api-date";
import { uuidSchema } from "./uuid";

/**
 * The record of building one skill: what the page beside the build chat shows
 * and what the chat reads and writes. The page, the chat tool and the stored
 * row share these shapes.
 */

/** Who writes the files: stella with the author, or the author alone. */
export const SKILL_BUILD_MODES = ["stella", "own_files"] as const;
export type SkillBuildMode = (typeof SKILL_BUILD_MODES)[number];

/** What the skill may take from the author's books. */
export const SKILL_BUILD_BOOK_USES = [
  "paraphrase",
  "short_quotes",
  "full_text",
] as const;
export type SkillBuildBookUse = (typeof SKILL_BUILD_BOOK_USES)[number];

/**
 * How far a skill's citations were checked, over everything built into it.
 * The only part of a build another member may learn.
 */
export const SKILL_CITATION_CHECK_STATES = [
  "not_checked",
  "partly_checked",
  "checked",
] as const;
export type SkillCitationCheckState =
  (typeof SKILL_CITATION_CHECK_STATES)[number];

export const SKILL_BUILD_LIMITS = {
  sources: 100,
  folderEntries: 200,
  checks: 1000,
  titleChars: 300,
  noteChars: 300,
  referenceChars: 512,
  pathChars: 512,
  citationChars: 500,
  correctedTextChars: 2000,
  /** Characters of all stored checks together, as JSON. */
  checksJsonChars: 500_000,
} as const;

const text = (maxLength: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(maxLength));

const pathSchema = v.pipe(
  v.string(),
  v.maxLength(SKILL_BUILD_LIMITS.pathChars),
  v.regex(SKILL_RESOURCE_PATH_PATTERN),
);

const externalReferenceSchema = v.strictObject({
  type: v.literal("external"),
  reference: text(SKILL_BUILD_LIMITS.referenceChars),
});
/** A file the author attached, or one of the skill's own files. */
const fileReferenceSchema = v.strictObject({
  type: v.literal("file"),
  path: text(SKILL_BUILD_LIMITS.pathChars),
});

const sourceFields = {
  title: text(SKILL_BUILD_LIMITS.titleChars),
  /** The day the source states the law as of; null when it names none. */
  lawAsOf: v.nullable(apiDateSchema),
  /** One line on what the source is for; null when the title says it. */
  note: v.nullable(text(SKILL_BUILD_LIMITS.noteChars)),
};

export const skillBuildSourceSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("statute"),
    ...sourceFields,
    reference: v.variant("type", [
      v.strictObject({
        type: v.literal("eli"),
        eli: text(SKILL_BUILD_LIMITS.referenceChars),
      }),
      externalReferenceSchema,
    ]),
  }),
  v.strictObject({
    kind: v.literal("case_law"),
    ...sourceFields,
    reference: v.variant("type", [
      v.strictObject({
        type: v.literal("decision"),
        decisionId: uuidSchema,
      }),
      externalReferenceSchema,
    ]),
  }),
  v.strictObject({
    kind: v.literal("book"),
    ...sourceFields,
    reference: v.variant("type", [
      v.strictObject({
        type: v.literal("library_edition"),
        editionId: uuidSchema,
      }),
      fileReferenceSchema,
      /** A book the skill would gain from and the author has not added. */
      v.strictObject({ type: v.literal("wanted") }),
    ]),
  }),
  v.strictObject({
    kind: v.literal("extra"),
    ...sourceFields,
    reference: fileReferenceSchema,
  }),
]);
export type SkillBuildSource = v.InferOutput<typeof skillBuildSourceSchema>;

/** What makes two entries the same source. */
export const skillBuildSourceKey = (source: SkillBuildSource): string => {
  const { reference } = source;
  switch (reference.type) {
    case "eli":
      return `${source.kind}:eli:${reference.eli}`;
    case "decision":
      return `${source.kind}:decision:${reference.decisionId}`;
    case "library_edition":
      return `${source.kind}:library_edition:${reference.editionId}`;
    case "file":
      return `${source.kind}:file:${reference.path}`;
    case "external":
      return `${source.kind}:external:${reference.reference}`;
    case "wanted":
      // A wanted book has no stable reference yet; its title names it.
      return `${source.kind}:wanted:${source.title}`;
    default:
      reference satisfies never;
      return panic("Unknown skill source reference");
  }
};

export const skillBuildFolderEntrySchema = v.strictObject({
  type: v.picklist(["folder", "file"]),
  path: pathSchema,
  /** What the folder or file is for; null when its name says it. */
  note: v.nullable(text(SKILL_BUILD_LIMITS.noteChars)),
});
export type SkillBuildFolderEntry = v.InferOutput<
  typeof skillBuildFolderEntrySchema
>;

const checkFields = {
  /** The file, or the folder, the citation stands in. */
  path: pathSchema,
  citation: text(SKILL_BUILD_LIMITS.citationChars),
};
export const skillBuildCheckSchema = v.variant("state", [
  v.strictObject({ state: v.literal("checked"), ...checkFields }),
  v.strictObject({
    state: v.literal("corrected"),
    ...checkFields,
    before: text(SKILL_BUILD_LIMITS.correctedTextChars),
    after: text(SKILL_BUILD_LIMITS.correctedTextChars),
  }),
  v.strictObject({ state: v.literal("unverified"), ...checkFields }),
]);
export type SkillBuildCheck = v.InferOutput<typeof skillBuildCheckSchema>;

const areDistinct = (keys: readonly string[]) =>
  new Set(keys).size === keys.length;

export const skillBuildSourcesSchema = v.pipe(
  v.array(skillBuildSourceSchema),
  v.maxLength(SKILL_BUILD_LIMITS.sources),
  v.check(
    (sources) => areDistinct(sources.map(skillBuildSourceKey)),
    "Each source is listed once",
  ),
);
export const skillBuildFoldersSchema = v.pipe(
  v.array(skillBuildFolderEntrySchema),
  v.maxLength(SKILL_BUILD_LIMITS.folderEntries),
  v.check(
    (entries) => areDistinct(entries.map(({ path }) => path)),
    "Each path is listed once",
  ),
);
export const skillBuildChecksSchema = v.pipe(
  v.array(skillBuildCheckSchema),
  v.maxLength(SKILL_BUILD_LIMITS.checks),
  v.check(
    (checks) =>
      JSON.stringify(checks).length <= SKILL_BUILD_LIMITS.checksJsonChars,
    "The checks are too long to store together",
  ),
);

/** A country as public law and practice jurisdictions name it: CZE, EU. */
export const skillBuildCountrySchema = v.pipe(
  v.string(),
  v.regex(/^[A-Z]{2,3}$/u),
);
/** A BCP 47 language tag: cs, pt-BR. */
export const skillBuildLanguageSchema = v.pipe(
  v.string(),
  v.maxLength(35),
  v.regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u),
);

/** What a write may change; a field left out keeps its stored value. */
export const skillBuildChangesFields = {
  country: v.optional(v.nullable(skillBuildCountrySchema)),
  language: v.optional(v.nullable(skillBuildLanguageSchema)),
  bookUse: v.optional(v.nullable(v.picklist(SKILL_BUILD_BOOK_USES))),
  sources: v.optional(skillBuildSourcesSchema),
  folders: v.optional(skillBuildFoldersSchema),
  checks: v.optional(skillBuildChecksSchema),
};
export const skillBuildChangesSchema = v.strictObject(skillBuildChangesFields);
export type SkillBuildChanges = v.InferOutput<typeof skillBuildChangesSchema>;
