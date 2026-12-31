import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { wordSchemaRefusal } from "@stll/agent-input";
import {
  SKILL_BUILD_BOOK_USES,
  SKILL_BUILD_LIMITS,
  type SkillBuildChanges,
  skillBuildChangesSchema,
  type SkillBuildCheck,
  type SkillBuildDefaults,
} from "@stll/api-contract/skill-build";
import type { UiLocale } from "@stll/locales";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { skillBuilds } from "@/api/db/schema";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { ReadWithdrawnCopies } from "@/api/lib/case-law/withdrawn-copy-read";
import { ChatToolError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { toJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import {
  createSkillBuild,
  findThreadSkillBuild,
  loadSkillBuildDefaults,
  type SkillBuildOwner,
  updateSkillBuild,
} from "@/api/lib/skill-builds/store";
import { extractValibotIssues } from "@/api/mcp/tool-utils";

export const SKILL_BUILD_TOOL_NAME = "skill_build";

/** Checks a read names one by one; the rest are counted by path. */
const UNVERIFIED_LISTED_MAX = 50;

const REFERENCE_TYPES = [
  "eli",
  "decision",
  "library_edition",
  "file",
  "external",
  "wanted",
] as const;

// The model writes flat rows; `skillBuildChangesSchema` holds the stored,
// discriminated shapes and refuses what does not fit them.
const sourceInputSchema = v.strictObject({
  kind: v.picklist(["statute", "case_law", "book", "extra"]),
  title: v.string(),
  referenceType: v.pipe(
    v.picklist(REFERENCE_TYPES),
    v.description(
      "statute: eli or external. case_law: decision or external. book: library_edition, file, or wanted (a book the user has not added). extra: file.",
    ),
  ),
  reference: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "The ELI, decision id, edition id, file name, or for external the citation or address. Omit for wanted.",
      ),
    ),
  ),
  lawAsOf: v.optional(
    v.pipe(
      v.string(),
      v.description("YYYY-MM-DD the source states the law as of."),
    ),
  ),
  note: v.optional(v.string()),
});

const folderInputSchema = v.strictObject({
  type: v.picklist(["folder", "file"]),
  path: v.string(),
  note: v.optional(v.string()),
});

const checkInputSchema = v.strictObject({
  state: v.picklist(["checked", "corrected", "unverified"]),
  citation: v.string(),
  before: v.optional(v.string()),
  after: v.optional(v.string()),
});

const skillBuildToolInputSchema = v.strictObject({
  basedOn: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "updatedAt of the build you last read. Required to change a build that exists.",
      ),
    ),
  ),
  country: v.optional(
    v.pipe(
      v.string(),
      v.description("ISO 3166-1 alpha-3 code such as CZE, or EU."),
    ),
  ),
  language: v.optional(
    v.pipe(
      v.string(),
      v.description("Language code of the skill, such as cs."),
    ),
  ),
  bookUse: v.optional(v.picklist(SKILL_BUILD_BOOK_USES)),
  sources: v.optional(
    v.pipe(
      v.array(sourceInputSchema),
      v.maxLength(SKILL_BUILD_LIMITS.sources),
      v.description("The whole list; it replaces the stored one."),
    ),
  ),
  folders: v.optional(
    v.pipe(
      v.array(folderInputSchema),
      v.maxLength(SKILL_BUILD_LIMITS.folderEntries),
      v.description("The whole proposal; it replaces the stored one."),
    ),
  ),
  checks: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          path: v.string(),
          citations: v.pipe(
            v.array(checkInputSchema),
            v.maxLength(SKILL_BUILD_LIMITS.checks),
          ),
        }),
      ),
      v.maxLength(SKILL_BUILD_LIMITS.folderEntries),
      v.description(
        "Per file, every citation in it. Replaces that file's checks; other files keep theirs. corrected carries the text before and after.",
      ),
    ),
  ),
});
type SkillBuildToolInput = v.InferOutput<typeof skillBuildToolInputSchema>;
type SourceInput = v.InferOutput<typeof sourceInputSchema>;
type SkillBuildRow = typeof skillBuilds.$inferSelect;

const DESCRIPTION =
  "Read or change this chat's skill build: the record the page beside the " +
  "chat shows (country, language, use of books, sources, proposed folders, " +
  "citation checks). Without fields it reads; before the first write " +
  "`defaults` holds the country and language that write stores. Record " +
  "what you know as soon " +
  "as you know it; the user may change it on the page at any time, so on " +
  "status stale nothing was written: apply your change to the build " +
  "returned, or call without basedOn when none is left.";

const toReference = ({ reference, referenceType }: SourceInput) => {
  switch (referenceType) {
    case "eli":
      return { type: referenceType, eli: reference };
    case "decision":
      return { type: referenceType, decisionId: reference };
    case "library_edition":
      return { type: referenceType, editionId: reference };
    case "file":
      return { type: referenceType, path: reference };
    case "external":
      return { type: referenceType, reference };
    case "wanted":
      return { type: referenceType };
    default:
      referenceType satisfies never;
      return panic("Unknown skill source reference");
  }
};

/** The stored list with each named file's checks replaced by the given ones. */
const mergeChecks = (
  stored: readonly SkillBuildCheck[],
  written: NonNullable<SkillBuildToolInput["checks"]>,
) => {
  const paths = new Set(written.map(({ path }) => path));
  return [
    ...stored.filter(({ path }) => !paths.has(path)),
    ...written.flatMap(({ citations, path }) =>
      citations.map((citation) => ({ path, ...citation })),
    ),
  ];
};

const toChanges = (
  input: SkillBuildToolInput,
  stored: readonly SkillBuildCheck[],
): Result<SkillBuildChanges, ChatToolError> => {
  const parsed = v.safeParse(skillBuildChangesSchema, {
    ...(input.country === undefined ? {} : { country: input.country }),
    ...(input.language === undefined ? {} : { language: input.language }),
    ...(input.bookUse === undefined ? {} : { bookUse: input.bookUse }),
    ...(input.sources === undefined
      ? {}
      : {
          sources: input.sources.map((source) => ({
            kind: source.kind,
            title: source.title,
            lawAsOf: source.lawAsOf ?? null,
            note: source.note ?? null,
            reference: toReference(source),
          })),
        }),
    ...(input.folders === undefined
      ? {}
      : {
          folders: input.folders.map(({ note, path, type }) => ({
            type,
            path,
            note: note ?? null,
          })),
        }),
    ...(input.checks === undefined
      ? {}
      : { checks: mergeChecks(stored, input.checks) }),
  });
  if (parsed.success) {
    return Result.ok(parsed.output);
  }
  const jsonSchema = toJsonSchema(skillBuildChangesSchema, {
    errorMode: "ignore",
    target: "draft-07",
    typeMode: "input",
  });
  const worded = wordSchemaRefusal(
    { ...jsonSchema },
    extractValibotIssues(parsed.issues),
  );
  return Result.err(
    new ChatToolError({
      kind: "invalid-input",
      message: `Nothing was written. ${worded.message} ${worded.hint}`,
    }),
  );
};

/** What a call answers: checks are counted, never repeated in full. */
const toToolBuild = (build: SkillBuildRow) => {
  const byPath = new Map<string, Record<SkillBuildCheck["state"], number>>();
  for (const { path, state } of build.checks) {
    const counts = byPath.get(path) ?? {
      checked: 0,
      corrected: 0,
      unverified: 0,
    };
    counts[state] += 1;
    byPath.set(path, counts);
  }
  return {
    updatedAt: build.updatedAt.toISOString(),
    mode: build.mode,
    skillId: build.skillId,
    country: build.country,
    language: build.language,
    bookUse: build.bookUse,
    sources: build.sources,
    folders: build.folders,
    checks: [...byPath].map(([path, counts]) => ({ path, ...counts })),
    unverified: build.checks
      .filter(({ state }) => state === "unverified")
      .slice(0, UNVERIFIED_LISTED_MAX)
      .map(({ citation, path }) => ({ path, citation })),
  };
};

const UNPROJECTED_SKILL_BUILD_COLUMNS = [
  // The model names its build by the chat it runs in, never by an id.
  "id",
  "threadId",
  // The tool reads only the build of the author whose turn it is.
  "organizationId",
  "userId",
  // `updatedAt` is what a change is based on; the start date decides nothing.
  "createdAt",
  // The skill page dates the result. The tool works from the checks themselves.
  "checkBasis",
  "checkedAt",
] as const satisfies readonly (keyof SkillBuildRow)[];

/** Picked out of `checks`, which itself carries only counts. */
type DerivedToolBuildField = "unverified";
type ProjectedToolBuild = Omit<
  ReturnType<typeof toToolBuild>,
  DerivedToolBuildField
>;

true satisfies UnprojectedColumns<
  SkillBuildRow,
  ProjectedToolBuild,
  (typeof UNPROJECTED_SKILL_BUILD_COLUMNS)[number]
> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<
  SkillBuildRow,
  ProjectedToolBuild,
  (typeof UNPROJECTED_SKILL_BUILD_COLUMNS)[number]
> extends never
  ? true
  : never;

type CreateSkillBuildToolProps = {
  readWithdrawnCopies?: ReadWithdrawnCopies | undefined;
  interfaceLanguage: UiLocale | null;
  memberRole: AuthorizedMemberRole;
  owner: SkillBuildOwner;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  /** The turn's own chat; the tool takes no other from the model. */
  threadId: SafeId<"chatThread">;
};

type ToolAnswer = Result<
  {
    build: SkillBuildRow | null;
    /** What the first write stores; null once it has. */
    defaults: SkillBuildDefaults | null;
    status: "read" | "stale" | "updated";
  },
  ChatToolError | HandlerError
>;

const writesNothing = (input: SkillBuildToolInput) =>
  input.country === undefined &&
  input.language === undefined &&
  input.bookUse === undefined &&
  input.sources === undefined &&
  input.folders === undefined &&
  input.checks === undefined;

/**
 * The build chat's own record, shared with the page beside it. It holds only
 * the author's working notes on one skill, so it runs without asking; saving
 * the skill's files is what asks.
 */
export const createSkillBuildTool = ({
  readWithdrawnCopies,
  interfaceLanguage,
  memberRole,
  owner,
  recordAuditEvent,
  safeDb,
  threadId,
}: CreateSkillBuildToolProps) => ({
  [SKILL_BUILD_TOOL_NAME]: toolDefinition({
    name: SKILL_BUILD_TOOL_NAME,
    description: DESCRIPTION,
    inputSchema: toTanStackToolSchema(skillBuildToolInputSchema),
  }).server(async (input) => {
    const outcome = await safeDb(async (tx): Promise<ToolAnswer> => {
      const answer = async (
        status: "read" | "stale",
        build: SkillBuildRow | null,
      ): Promise<ToolAnswer> =>
        Result.ok({
          status,
          build,
          defaults:
            build === null
              ? await loadSkillBuildDefaults(tx, { interfaceLanguage, owner })
              : null,
        });
      const stored = await findThreadSkillBuild(tx, {
        readWithdrawnCopies,
        interfaceLanguage,
        owner,
        threadId,
      });
      if (writesNothing(input)) {
        return await answer("read", stored);
      }
      const changes = toChanges(input, stored === null ? [] : stored.checks);
      if (Result.isError(changes)) {
        return Result.err(changes.error);
      }
      // Written from a state that no longer holds: a build the call has not
      // read, or one that is gone. Only a call that read none starts one.
      if ((stored === null) !== (input.basedOn === undefined)) {
        return await answer("stale", stored);
      }
      const written =
        stored === null || input.basedOn === undefined
          ? await createSkillBuild(tx, {
              build: {
                mode: "stella",
                threadId,
                changes: changes.value,
              },
              readWithdrawnCopies,
              interfaceLanguage,
              memberRole,
              owner,
              recordAuditEvent,
            })
          : await updateSkillBuild(tx, {
              readWithdrawnCopies,
              interfaceLanguage,
              changes: changes.value,
              // A new check for one file cannot renew the other files.
              keepsEarlierChecks: stored.checks.some(
                ({ path }) => !input.checks?.some((file) => file.path === path),
              ),
              expectedUpdatedAt: input.basedOn,
              id: stored.id,
              owner,
              recordAuditEvent,
            });
      if (Result.isOk(written)) {
        return Result.ok({
          status: "updated",
          build: written.value,
          defaults: null,
        });
      }
      return written.error.code === VERSION_CONFLICT_ERROR_CODE
        ? await answer(
            "stale",
            await findThreadSkillBuild(tx, {
              readWithdrawnCopies,
              interfaceLanguage,
              owner,
              threadId,
            }),
          )
        : Result.err(written.error);
    });
    const settled = Result.isError(outcome)
      ? raiseChatToolError(
          new ChatToolError({
            kind: "transient",
            message: "The skill build could not be read or written; try again.",
            cause: outcome.error,
          }),
        )
      : outcome.value;
    if (Result.isError(settled)) {
      return raiseChatToolError(
        HandlerError.is(settled.error)
          ? new ChatToolError(
              settled.error.status === 422
                ? {
                    kind: "invalid-input",
                    message: `Nothing was written. ${settled.error.message}`,
                  }
                : {
                    kind: "unavailable",
                    message:
                      "This chat holds no skill build of the user's own.",
                  },
            )
          : settled.error,
      );
    }
    const { build, defaults, status } = settled.value;
    return build === null
      ? { status, build, defaults }
      : { status, build: toToolBuild(build) };
  }),
});
