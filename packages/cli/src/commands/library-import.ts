import { buildCommand } from "@stricli/core";
import type { Command } from "@stricli/core";
import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { scopeGranted } from "../auth/command-scopes.js";
import type { Context } from "../context.js";
import {
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
  LIBRARY_WORK_KINDS,
} from "../generated/mcp-contract.js";
import {
  CLI_LIBRARY_IMPORT_MODES,
  type CliLibraryImportMode,
  type CliLibraryWorkKind,
  createImportLibraryDependencies,
  importLibraryFiles,
} from "../import-library.js";
import { EXIT_CODES } from "../mcp-constants.js";
import { buildCommonFlags, type CommonFlagValues } from "../output-flags.js";
import { buildRenderPlan, renderResult, terminalWidth } from "../output.js";
import {
  readOutputFormat,
  reservedFlagUsageError,
  setExit,
  writersFor,
} from "../run-leaf-command.js";
import { renderNestedFailure } from "./upload.js";

const COMMAND = "library import";
const REQUIRED_SCOPE = "knowledge_write";

const parseString = (input: string): string => input;

const validateImportMode = (
  raw: string | undefined,
): Result<CliLibraryImportMode | undefined, string> => {
  if (raw === undefined) {
    return Result.ok(undefined);
  }
  for (const mode of CLI_LIBRARY_IMPORT_MODES) {
    if (mode === raw) {
      return Result.ok(mode);
    }
  }
  return Result.err(
    `Invalid --mode "${raw}". Expected one of: ${CLI_LIBRARY_IMPORT_MODES.join(", ")}.`,
  );
};

const validateWorkKind = (
  raw: string | undefined,
): Result<CliLibraryWorkKind | undefined, string> => {
  if (raw === undefined) {
    return Result.ok(undefined);
  }
  for (const kind of LIBRARY_WORK_KINDS) {
    if (kind === raw) {
      return Result.ok(kind);
    }
  }
  return Result.err(
    `Invalid --work-kind "${raw}". Expected one of: ${LIBRARY_WORK_KINDS.join(", ")}.`,
  );
};

const validatePublicationYear = (
  raw: string | undefined,
): Result<number | undefined, string> => {
  if (raw === undefined) {
    return Result.ok(undefined);
  }
  const parsed = parseIntegerToken(raw);
  if (
    Result.isError(parsed) ||
    parsed.value < LIBRARY_PUBLICATION_YEAR_MIN ||
    parsed.value > LIBRARY_PUBLICATION_YEAR_MAX
  ) {
    return Result.err(
      `Invalid --year "${raw}". Expected an integer between ${String(LIBRARY_PUBLICATION_YEAR_MIN)} and ${String(LIBRARY_PUBLICATION_YEAR_MAX)}.`,
    );
  }
  return Result.ok(parsed.value);
};

type LibraryImportFlags = CommonFlagValues & {
  readonly file: readonly string[];
  readonly mode: string | undefined;
  readonly workId: string | undefined;
  readonly editionId: string | undefined;
  readonly title: string | undefined;
  readonly author: readonly string[] | undefined;
  readonly workKind: string | undefined;
  readonly editionLabel: string | undefined;
  readonly year: string | undefined;
  readonly publisher: string | undefined;
  readonly isbn: string | undefined;
  readonly language: string | undefined;
  readonly jurisdiction: string | undefined;
  readonly primaryActEli: string | undefined;
  readonly collection: readonly string[] | undefined;
  readonly dryRun: boolean | undefined;
};

export const libraryImportCommand: Command<Context> = buildCommand<
  LibraryImportFlags,
  [],
  Context
>({
  docs: {
    brief:
      "Import local DOCX, PDF, EPUB, or Markdown files into the internal library",
    fullDescription:
      "Reserves presigned uploads for one or more local .docx, .pdf, .epub, or .md files, uploads them to object storage, inspects bibliographic metadata and part order via MCP, and commits them as a new work, a new edition, or additional parts. The links to the law a Markdown book states are checked and those not found are listed with their line. Pass --dry-run to preview derived metadata and that list without committing.",
  },
  func: async function func(this: Context, flags) {
    const writers = writersFor(this);
    const usageError = reservedFlagUsageError(flags);
    if (usageError !== null) {
      writers.stderr(`${usageError}\n`);
      setExit(this, EXIT_CODES.validation);
      return;
    }
    if (this.serverUrl === undefined || this.token === undefined) {
      writers.stderr(
        "Not signed in. Run 'stella auth login' to authenticate.\n",
      );
      setExit(this, EXIT_CODES.auth);
      return;
    }
    if (
      !scopeGranted({
        effectiveGrants: this.effectiveGrants,
        scope: REQUIRED_SCOPE,
      })
    ) {
      writers.stderr(
        `Missing scope stella:${REQUIRED_SCOPE}. Re-run 'stella auth login' to grant stella:${REQUIRED_SCOPE}.\n`,
      );
      setExit(this, EXIT_CODES.auth);
      return;
    }
    const modeResult = validateImportMode(flags.mode);
    if (Result.isError(modeResult)) {
      writers.stderr(`${modeResult.error}\n`);
      setExit(this, EXIT_CODES.validation);
      return;
    }
    const workKindResult = validateWorkKind(flags.workKind);
    if (Result.isError(workKindResult)) {
      writers.stderr(`${workKindResult.error}\n`);
      setExit(this, EXIT_CODES.validation);
      return;
    }
    const yearResult = validatePublicationYear(flags.year);
    if (Result.isError(yearResult)) {
      writers.stderr(`${yearResult.error}\n`);
      setExit(this, EXIT_CODES.validation);
      return;
    }

    const format = readOutputFormat(flags, this);
    const outcome = await importLibraryFiles({
      dependencies: createImportLibraryDependencies({
        serverUrl: this.serverUrl,
        token: this.token,
      }),
      input: {
        filePaths: flags.file,
        mode: modeResult.value,
        workId: flags.workId,
        editionId: flags.editionId,
        title: flags.title,
        authors: flags.author,
        workKind: workKindResult.value,
        editionLabel: flags.editionLabel,
        publicationYear: yearResult.value,
        publisher: flags.publisher,
        isbn: flags.isbn,
        language: flags.language,
        jurisdiction: flags.jurisdiction,
        primaryActEli: flags.primaryActEli,
        collectionIds: flags.collection,
        dryRun: flags.dryRun,
      },
    });

    if (Result.isOk(outcome)) {
      const payload = outcome.value.dryRun
        ? outcome.value.preview
        : outcome.value.imported;
      renderResult({
        width: terminalWidth(this),
        plan: buildRenderPlan({
          payload,
          itemsKey: undefined,
          textPath: undefined,
          singleReadActive: true,
          columns: undefined,
        }),
        format,
        writers,
        allActive: false,
      });
      if (!outcome.value.dryRun) {
        const { workId, editionId, revisionId, parseStatus, parseError } =
          outcome.value.imported;
        if (parseStatus === "failed") {
          const detail =
            parseError ?? "Revision assembly failed on the server.";
          writers.stderr(
            `Import persisted (workId=${workId}, editionId=${editionId}, revisionId=${revisionId}), but parsing failed: ${detail}\n`,
          );
          setExit(this, EXIT_CODES.server);
          return;
        }
        if (outcome.value.imported.statedLinks.type === "not_stored") {
          writers.stderr(
            `Import persisted (workId=${workId}, editionId=${editionId}, revisionId=${revisionId}), but its links to the law were not stored. Delete the edition and import the files again.\n`,
          );
          setExit(this, EXIT_CODES.server);
        }
        if (outcome.value.imported.collectionError !== undefined) {
          writers.stderr(
            `Import persisted (workId=${workId}, editionId=${editionId}, revisionId=${revisionId}), but collection assignment failed: ${outcome.value.imported.collectionError}\n`,
          );
          setExit(this, EXIT_CODES.server);
        }
      }
      return;
    }

    renderNestedFailure({
      command: COMMAND,
      context: this,
      failure: outcome.error,
      format,
    });
  },
  parameters: {
    flags: {
      ...buildCommonFlags(),
      file: {
        brief:
          "Local DOCX, PDF, EPUB, or Markdown file (repeat for multi-part books)",
        kind: "parsed",
        variadic: true,
        parse: parseString,
      },
      mode: {
        brief: "Import mode: new_work, new_edition, or append_parts",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      workId: {
        brief: "Existing library work ID (for new_edition or append_parts)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      editionId: {
        brief: "Existing library edition ID (for append_parts)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      title: {
        brief: "Override the derived work title",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      author: {
        brief: "Override derived authors (repeat for multiple authors)",
        kind: "parsed",
        optional: true,
        variadic: true,
        parse: parseString,
      },
      workKind: {
        brief: "Work kind: commentary, monograph, textbook, manual, or other",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      editionLabel: {
        brief: "Override the derived edition label",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      year: {
        brief: `Override the derived publication year (${String(LIBRARY_PUBLICATION_YEAR_MIN)}-${String(LIBRARY_PUBLICATION_YEAR_MAX)})`,
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      publisher: {
        brief: "Override the derived publisher name",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      isbn: {
        brief: "Override the derived ISBN",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      language: {
        brief: "Override the derived language code (e.g. en, cs, de, fr)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      jurisdiction: {
        brief: "Override the derived jurisdiction code",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      primaryActEli: {
        brief: "Override the primary legislation ELI URI",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      collection: {
        brief: "Assign committed work to collection ID (repeatable)",
        kind: "parsed",
        optional: true,
        variadic: true,
        parse: parseString,
      },
      dryRun: {
        brief: "Upload and inspect files without committing them",
        kind: "boolean",
        optional: true,
      },
    },
  },
});
