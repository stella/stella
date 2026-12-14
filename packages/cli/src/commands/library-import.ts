import { buildCommand } from "@stricli/core";
import type { Command } from "@stricli/core";
import { Result } from "better-result";

import { scopeGranted } from "../auth/command-scopes.js";
import type { Context } from "../context.js";
import {
  createImportLibraryDependencies,
  importLibraryFiles,
  LIBRARY_IMPORT_MODES,
  LIBRARY_WORK_KINDS,
  type LibraryImportMode,
  type LibraryWorkKind,
} from "../import-library.js";
import { EXIT_CODES, resolveMcpErrorCodeExit } from "../mcp-constants.js";
import { buildCommonFlags, type CommonFlagValues } from "../output-flags.js";
import { buildRenderPlan, renderResult, terminalWidth } from "../output.js";
import {
  readOutputFormat,
  reservedFlagUsageError,
  setExit,
  writersFor,
} from "../run-leaf-command.js";

const REQUIRED_SCOPE = "knowledge_write";

const parseString = (input: string): string => input;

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

const isImportMode = (value: string): value is LibraryImportMode =>
  LIBRARY_IMPORT_MODES.some((mode) => mode === value);

const isWorkKind = (value: string): value is LibraryWorkKind =>
  LIBRARY_WORK_KINDS.some((kind) => kind === value);

const parseYearFlag = (
  raw: string | undefined,
): Result<number | undefined, string> => {
  if (raw === undefined) {
    return Result.ok(undefined);
  }
  if (!/^\d{4}$/u.test(raw.trim())) {
    return Result.err("--year must be a 4-digit year (e.g. 2025).");
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (parsed < 1400 || parsed > 2100) {
    return Result.err("--year must be between 1400 and 2100.");
  }
  return Result.ok(parsed);
};

export const libraryImportCommand: Command<Context> = buildCommand<
  LibraryImportFlags,
  [],
  Context
>({
  docs: {
    brief: "Import DOCX, PDF, or EPUB reference works into the firm library",
    fullDescription:
      "Inspects one or more local DOCX, text-native PDF, or EPUB files to derive bibliographic metadata and natural chapter order, then commits them into the active organization's internal library. Repeat --file to assemble a multi-part commentary into a single book. Use --dry-run to preview derived metadata without writing.",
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

    if (flags.mode !== undefined && !isImportMode(flags.mode)) {
      writers.stderr(
        `Invalid --mode "${flags.mode}". Expected one of: ${LIBRARY_IMPORT_MODES.join(", ")}.\n`,
      );
      setExit(this, EXIT_CODES.validation);
      return;
    }
    if (flags.workKind !== undefined && !isWorkKind(flags.workKind)) {
      writers.stderr(
        `Invalid --work-kind "${flags.workKind}". Expected one of: ${LIBRARY_WORK_KINDS.join(", ")}.\n`,
      );
      setExit(this, EXIT_CODES.validation);
      return;
    }
    const yearResult = parseYearFlag(flags.year);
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
        mode: flags.mode,
        workId: flags.workId,
        editionId: flags.editionId,
        title: flags.title,
        authors: flags.author,
        workKind: flags.workKind,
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
      if (
        !outcome.value.dryRun &&
        outcome.value.imported.parseStatus === "failed"
      ) {
        const detail =
          outcome.value.imported.parseError ??
          "Revision assembly failed on the server.";
        writers.stderr(
          `Import persisted (workId=${outcome.value.imported.workId}, editionId=${outcome.value.imported.editionId}, revisionId=${outcome.value.imported.revisionId}), but parsing failed: ${detail}\n`,
        );
        setExit(this, EXIT_CODES.server);
      }
      return;
    }

    writers.stderr(`${outcome.error.message}\n`);
    switch (outcome.error.type) {
      case "validation":
        setExit(this, EXIT_CODES.validation);
        return;
      case "auth":
        setExit(this, EXIT_CODES.auth);
        return;
      case "server":
        setExit(
          this,
          (outcome.error.code !== undefined
            ? resolveMcpErrorCodeExit(outcome.error.code)
            : undefined) ?? EXIT_CODES.server,
        );
        return;
      case "network":
        setExit(this, EXIT_CODES.server);
        return;
    }
  },
  parameters: {
    flags: {
      ...buildCommonFlags(),
      file: {
        brief: "Local DOCX, PDF, or EPUB file (repeat for multi-part books)",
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
        brief: "Existing library work id (for new_edition)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      editionId: {
        brief: "Existing library edition id (for append_parts)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      title: {
        brief: "Override the derived book title",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      author: {
        brief: "Override derived author name (repeat for multiple authors)",
        kind: "parsed",
        variadic: true,
        optional: true,
        parse: parseString,
      },
      workKind: {
        brief: "Work kind: commentary, monograph, textbook, or manual",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      editionLabel: {
        brief: "Edition label (e.g. '2nd edition, 2025')",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      year: {
        brief: "4-digit publication year",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      publisher: {
        brief: "Publisher name",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      isbn: {
        brief: "ISBN-10 or ISBN-13",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      language: {
        brief: "ISO language code (e.g. en, cs, de)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      jurisdiction: {
        brief: "Jurisdiction code (e.g. CZ, DE, EU)",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      primaryActEli: {
        brief: "Primary statute ELI for statutory commentaries",
        kind: "parsed",
        optional: true,
        parse: parseString,
      },
      collection: {
        brief: "Collection id to file the imported work into (repeatable)",
        kind: "parsed",
        variadic: true,
        optional: true,
        parse: parseString,
      },
      dryRun: {
        brief: "Inspect files and print derived metadata without importing",
        kind: "boolean",
        optional: true,
      },
    },
  },
});
