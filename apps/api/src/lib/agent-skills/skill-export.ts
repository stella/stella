import { Result } from "better-result";

import {
  SKILL_EXPORT_TOO_LARGE_CODE,
  type SkillState,
} from "@stll/api-contract";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/bun";
import {
  isKnownBinaryResourcePath,
  SKILL_PACKAGE_LIMITS,
} from "@stll/skills/format";
import { buildSkillPackage } from "@stll/skills/package";
import type {
  SkillArchiveEntry,
  SkillPackageSource,
} from "@stll/skills/package";

import type { Transaction } from "@/api/db/types";
import { skillIconOf } from "@/api/lib/agent-skills/fixed-skill-icon";
import { originalFromColumns } from "@/api/lib/agent-skills/resource-originals";
import type { SkillResourceOriginal } from "@/api/lib/agent-skills/resource-originals";
import { renderSkillFile } from "@/api/lib/agent-skills/skill-file";
import {
  readSkillCopy,
  readSkillFolderFiles,
  requireReadableSkill,
  type SkillFileSelection,
} from "@/api/lib/agent-skills/skill-folder";
import type { SkillUse } from "@/api/lib/agent-skills/skill-publication";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readTenantS3ArrayBuffer } from "@/api/lib/s3-presign";

const UTF8_ENCODER = new TextEncoder();

/** How long one original's read from object storage may take. */
const ORIGINAL_READ_TIMEOUT_MS = 30_000;

/**
 * Where a stored text file goes in a package. A file kept as the text
 * extracted from a PDF or DOCX holds Markdown, not the format its name says,
 * so it is exported under `.md` rather than as a file no reader could open:
 * `report.pdf` becomes `report.md`, or `report.pdf.md` when that is taken,
 * or the first free `report-2.md`, `report-3.md` and so on.
 */
export const exportedResourcePath = (
  path: string,
  taken: ReadonlySet<string>,
): string => {
  if (!isKnownBinaryResourcePath(path)) {
    return path;
  }
  const stem = path.slice(0, path.lastIndexOf("."));
  for (const candidate of [`${stem}.md`, `${path}.md`]) {
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  // Each step names a path not yet taken or moves past one that is, and the
  // set is finite, so the loop ends.
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}-${String(suffix)}.md`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
};

/** A character that can continue a file path written in prose. */
const PATH_CHARACTER = /[\w/-]/u;

/**
 * Whether `path` stands whole at `index` of `text`: not the tail or head of
 * a longer path. A dot after it continues the path only when a path
 * character follows (`a.pdf.md`), not when it ends a sentence (`a.pdf.`).
 */
const standsWhole = (text: string, index: number, path: string): boolean => {
  const before = text.charAt(index - 1);
  const after = text.charAt(index + path.length);
  const next = text.charAt(index + path.length + 1);
  return (
    !PATH_CHARACTER.test(before) &&
    before !== "." &&
    !PATH_CHARACTER.test(after) &&
    !(after === "." && PATH_CHARACTER.test(next))
  );
};

/**
 * The skill's instructions with every whole mention of a file the export
 * renamed pointed at its new path, so the package's instructions name files
 * it contains. Mentions of files that keep their path are untouched.
 */
const withRenamedReferences = (
  body: string,
  renamed: ReadonlyMap<string, string>,
): string => {
  let text = body;
  for (const [from, to] of renamed) {
    const parts: string[] = [];
    let start = 0;
    let index = text.indexOf(from);
    while (index !== -1) {
      if (standsWhole(text, index, from)) {
        parts.push(text.slice(start, index), to);
        start = index + from.length;
      }
      index = text.indexOf(from, index + from.length);
    }
    parts.push(text.slice(start));
    text = parts.join("");
  }
  return text;
};

/** A skill with more files or bytes than one package carries. */
const skillTooLargeToExport = () =>
  new HandlerError({
    code: SKILL_EXPORT_TOO_LARGE_CODE,
    status: 413,
    message: "Skill is too large to export as one package",
  });

/**
 * A skill as read for export: everything but the originals' bytes, which
 * live in object storage and are read outside the transaction.
 */
type LoadedSkillPackage = Required<SkillPackageSource> & {
  /** Files kept with their original bytes, by their path in the skill. */
  originals: readonly { original: SkillResourceOriginal; path: string }[];
  /** Whether the skill was ever published. */
  publication: SkillUse["publication"];
  resourceCount: number;
};

/**
 * One skill as the package it exports to, read in one transaction under the
 * caller's row security: a skill the caller cannot read (another member's
 * private skill, a skill bound to a matter or client the caller does not
 * reach, another organization's) is not found. The package carries no
 * binding and no matter data: the importer chooses where it lands.
 */
export const loadSkillPackageSource = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    selection,
    state = "published",
    publicationOnly = false,
    userId,
  }: {
    organizationId: SafeId<"organization">;
    skillId: SafeId<"agentSkill">;
    selection?: SkillFileSelection;
    state?: SkillState;
    publicationOnly?: boolean;
    userId: SafeId<"user">;
  },
): Promise<Result<LoadedSkillPackage, HandlerError>> => {
  // Bounded by the per-skill file cap; a package must never drop a file
  // silently, so a skill past it is refused below. Each file's text and its
  // original come from the same row read, so an edit committing during the
  // export cannot pair the old text with the new original state.
  const ids =
    selection && "resourceIds" in selection
      ? [...new Set(selection.resourceIds)]
      : undefined;
  const copy = await readSkillCopy(
    tx,
    { organizationId, skillId, state, publicationOnly },
    async ({ skill }) => {
      const readable = requireReadableSkill(skill, userId);
      if (Result.isError(readable)) {
        return readable;
      }
      const files = await readSkillFolderFiles(tx, {
        selection,
        skillId,
        state,
      });
      return files.mapError(skillTooLargeToExport);
    },
  );
  if (Result.isError(copy)) {
    return copy;
  }
  const { contents, skill } = copy.value;
  if (
    selection &&
    (!contents.length || (ids && contents.length !== ids.length))
  ) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Refresh the skill and select the files again.",
      }),
    );
  }
  const rows = contents.map((file) => ({
    content: file.content,
    original: originalFromColumns({
      mediaType: file.originalMediaType,
      s3Key: file.originalS3Key,
      sha256: file.originalSha256,
      sizeBytes: file.originalSizeBytes,
    }),
    path: file.path,
  }));
  const packageBytes = rows.reduce(
    (total, { content, original }) =>
      total + (original?.sizeBytes ?? UTF8_ENCODER.encode(content).byteLength),
    0,
  );
  // Writes are held to the package size now; a skill saved before that
  // could hold more than one package carries.
  if (packageBytes > SKILL_PACKAGE_LIMITS.packageFilesMaxBytes) {
    return Result.err(skillTooLargeToExport());
  }
  const taken = new Set(rows.map(({ path }) => path));
  const resources: SkillArchiveEntry[] = [];
  const kept: { original: SkillResourceOriginal; path: string }[] = [];
  const renamed = new Map<string, string>();
  for (const { content, original, path } of rows) {
    // A file kept with its original travels as those bytes at its own path;
    // the text beside it was derived from them.
    if (original !== undefined) {
      kept.push({ original, path });
      continue;
    }
    // Resource downloads keep the tree path. Only an installable package
    // needs Markdown names and matching references for extracted text.
    const exported = selection ? path : exportedResourcePath(path, taken);
    taken.add(exported);
    if (exported !== path) {
      renamed.set(path, exported);
    }
    resources.push({ bytes: UTF8_ENCODER.encode(content), path: exported });
  }
  return Result.ok({
    command: skill.command,
    displayName: skill.name,
    icon: skillIconOf(skill),
    originals: kept,
    publication: skill.publication,
    resourceCount: rows.length,
    resources,
    skillMd: renderSkillFile({
      ...skill,
      body: withRenamedReferences(skill.body, renamed),
    }),
    slug: skill.slug,
  });
};

/** Reads one stored original's bytes, within its organization's keys. */
export type SkillOriginalReader = (input: {
  key: string;
  organizationId: SafeId<"organization">;
  signal: AbortSignal;
}) => Promise<ArrayBuffer>;

/**
 * An original read with the tenant client, which refuses any key outside
 * the organization's prefix. The bytes are only checked against their
 * recorded digest and archived, never parsed.
 */
export const readStoredSkillOriginal: SkillOriginalReader = async ({
  key,
  organizationId,
  signal,
}: {
  key: string;
  organizationId: SafeId<"organization">;
  signal: AbortSignal;
}) =>
  await readTenantS3ArrayBuffer({
    key,
    scope: { organizationId, workspaceId: null },
    signal,
  });

export const readVerifiedSkillOriginal = async (
  original: SkillResourceOriginal,
  organizationId: SafeId<"organization">,
  readObject: SkillOriginalReader,
): Promise<Result<Uint8Array<ArrayBuffer>, HandlerError>> => {
  const read = await Result.tryPromise(
    async () =>
      await readObject({
        key: original.s3Key,
        organizationId,
        signal: AbortSignal.timeout(ORIGINAL_READ_TIMEOUT_MS),
      }),
  );
  if (Result.isError(read)) {
    return Result.err(
      new HandlerError({
        status: 503,
        code: "upstream_unavailable",
        message: "A file of the skill could not be read. Retry the request.",
        cause: read.error,
      }),
    );
  }
  const bytes = new Uint8Array(read.value);
  if (
    bytes.byteLength !== original.sizeBytes ||
    sha256Hex(bytes) !== original.sha256
  ) {
    return Result.err(
      new HandlerError({
        status: 500,
        code: "internal_error",
        message: "A stored file of the skill no longer matches its record.",
      }),
    );
  }
  return Result.ok(bytes);
};

/**
 * The package source with every original's bytes in place, each checked
 * against the digest and size recorded when it was stored. An original that
 * cannot be read or no longer matches fails the export instead of shipping a
 * package that would silently differ from the skill.
 */
export const withSkillOriginals = async ({
  loaded,
  organizationId,
  readObject,
}: {
  loaded: LoadedSkillPackage;
  organizationId: SafeId<"organization">;
  readObject: SkillOriginalReader;
}): Promise<Result<SkillPackageSource, HandlerError>> => {
  const originals: SkillArchiveEntry[] = [];
  for (const { original, path } of loaded.originals) {
    const result = await readVerifiedSkillOriginal(
      original,
      organizationId,
      readObject,
    );
    if (Result.isError(result)) {
      return Result.err(result.error);
    }
    const bytes = result.value;
    originals.push({ bytes, path });
  }
  return Result.ok({
    command: loaded.command,
    displayName: loaded.displayName,
    icon: loaded.icon,
    resources: [...loaded.resources, ...originals],
    skillMd: loaded.skillMd,
    slug: loaded.slug,
  });
};

/** The package as zip bytes; `.zip` and `.skill` hold the same archive. */
export const writeSkillPackageArchive = async (
  source: SkillPackageSource,
): Promise<Uint8Array> => await writeSkillArchive(buildSkillPackage(source));

export const writeSkillArchive = async (
  entries: readonly SkillArchiveEntry[],
) => {
  const zip = new ZipArchive();
  for (const entry of entries) {
    zip.set(entry.path, entry.bytes);
  }
  return await zip.generate();
};
