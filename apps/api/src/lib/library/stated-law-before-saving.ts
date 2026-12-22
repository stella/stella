import { Result } from "better-result";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { mapWithConcurrency } from "@stll/concurrency";
import type { Temporal } from "@stll/time";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { runBeforeRequestDeadline } from "@/api/lib/load/request-latency-budget";

import { readPublicActProvisions } from "./act-provisions";
import type {
  ActProvisions,
  ActProvisionsReader,
  CitedAct,
} from "./cited-acts";
import { readPublicHeldLaws } from "./held-laws";
import { parseMarkdownBook } from "./ingest-markdown";
import type { MarkdownBook } from "./markdown-book";
import {
  corpusNamedLawKey,
  type HeldLaw,
  type HeldLawReader,
} from "./stated-citations";
import { readStatedTargets } from "./stated-link-report";

/** The two reads of the public corpus a book's links are resolved with. */
export type LawReaders = {
  readActProvisions: ActProvisionsReader;
  readHeldLaws: HeldLawReader;
};

const PUBLIC_LAW_READERS: LawReaders = {
  readActProvisions: readPublicActProvisions,
  readHeldLaws: readPublicHeldLaws,
};

/** Readers that ask the corpus once for each law; a failed read is not kept. */
export const rememberLawReads = ({
  readActProvisions,
  readHeldLaws,
}: LawReaders): LawReaders => {
  const wordings = new Map<string, ActProvisions>();
  const askedLaws = new Set<string>();
  const heldLaws = new Map<string, HeldLaw>();
  return {
    readActProvisions: async (act: CitedAct) => {
      const key = JSON.stringify([act.jurisdiction, act.eli, act.citedOn]);
      const known = wordings.get(key);
      if (known !== undefined) {
        return Result.ok(known);
      }
      const read = await readActProvisions(act);
      if (Result.isOk(read)) {
        wordings.set(key, read.value);
      }
      return read;
    },
    readHeldLaws: async (laws) => {
      const unasked = laws.filter(
        (law) => !askedLaws.has(corpusNamedLawKey(law)),
      );
      if (unasked.length > 0) {
        const read = await readHeldLaws(unasked);
        if (Result.isError(read)) {
          return read;
        }
        for (const law of unasked) {
          askedLaws.add(corpusNamedLawKey(law));
        }
        for (const [key, held] of read.value) {
          heldLaws.set(key, held);
        }
      }
      return Result.ok(heldLaws);
    },
  };
};

/** Each book is parsed in a process of its own; one runs at a time. */
const PARSE_CONCURRENCY = 1;

/** The Markdown books among files that are not described yet. */
export const readMarkdownBooks = async (
  files: readonly ScannedFile[],
): Promise<MarkdownBook[]> => {
  const books = await mapWithConcurrency({
    items: files.filter(({ mimeType }) => mimeType === MARKDOWN_MIME_TYPE),
    limit: PARSE_CONCURRENCY,
    operation: parseMarkdownBook,
  });
  // One that cannot be parsed fails its own import, which says why.
  return books.flatMap((book) => (Result.isOk(book) ? [book.value] : []));
};

/** Kept from the request's time for storing and parsing the checked book. */
const SAVE_RESERVE_MS = 120_000;

type ReadStatedLawOptions = {
  books: readonly MarkdownBook[];
  /** The day of the edition the books are imported into. */
  editorialCutoffDate: string | null;
  now: Temporal.Instant;
  readers?: LawReaders;
};

/**
 * Read the law the books' links name before anything of them is stored, so a
 * corpus that does not answer refuses the import instead of leaving a book
 * without its links. Nothing reads them later: the readers returned answer the
 * import from what was read here.
 */
export const readStatedLawBeforeSaving = async ({
  books,
  editorialCutoffDate,
  now,
  readers = PUBLIC_LAW_READERS,
}: ReadStatedLawOptions): Promise<Result<LawReaders, HandlerError>> => {
  const remembered = rememberLawReads(readers);
  return await runBeforeRequestDeadline(
    { label: "library.stated_law", reserveMs: SAVE_RESERVE_MS },
    async () => {
      const targets = await readStatedTargets({
        books,
        editorialCutoffDate,
        now,
        ...remembered,
      });
      if (Result.isError(targets)) {
        return Result.err(
          new HandlerError({
            status: 503,
            code: "upstream_unavailable",
            message:
              "The book was not imported and nothing was saved: its links to the law could not be checked now.",
            hint: "Import the book again in a few minutes. If it still fails, split the book into several files or import fewer files at once.",
            retryable: true,
          }),
        );
      }
      return Result.ok(remembered);
    },
  );
};
