import { Result } from "better-result";

import type { LibraryCitationResolutionReason } from "@stll/api-contract/library";
import { LIBRARY_MARKDOWN_MAX_LISTED_LINKS } from "@stll/api-contract/library-markdown";
import type { Temporal } from "@stll/time";

import { getAppOrigins } from "@/api/lib/mcp-connectors/app-origins";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { readPublicActProvisions } from "./act-provisions";
import { type ActProvisionsReader, readCitedActs } from "./cited-acts";
import { readPublicHeldLaws } from "./held-laws";
import type { IngestMarkdownError } from "./ingest-markdown";
import type { MarkdownBook } from "./markdown-book";
import {
  actsOfStatedLinks,
  bookWordingOf,
  countStatedLinks,
  type HeldLawReader,
  locateStatedLinks,
  type StatedLinkCounts,
  statedTargetFields,
} from "./stated-citations";

/**
 * What an import would make of the links a book's author stated, told before
 * the import: the same reading, with nothing stored.
 */

const STATED_LINK_CHECK_SINK = failureSink({
  event: "library.stated_link_check_failed",
  expected: [],
});

type UnconfirmedLink = {
  /** The line of the file. */
  line: number;
  text: string;
  /** The address the link leads to, or null for a key without one. */
  address: string | null;
  reason: LibraryCitationResolutionReason;
};

export type StatedLinkReport =
  | ({
      type: "checked";
      /** The links that were not found or not checked, in that order. */
      unconfirmed: UnconfirmedLink[];
      /** The file has more unconfirmed links than are listed. */
      truncated: boolean;
    } & StatedLinkCounts)
  /** The file cannot be imported as it is; the message says why. */
  | { type: "unreadable"; message: string }
  /** The corpus did not answer. The import checks again before it saves. */
  | { type: "unavailable" };

type ReadStatedTargetsOptions = {
  books: readonly MarkdownBook[];
  /** The day of the edition the books would be imported into. */
  editorialCutoffDate: string | null;
  now: Temporal.Instant;
  readActProvisions: ActProvisionsReader;
  readHeldLaws: HeldLawReader;
};

/**
 * What every stated link of the books leads to; an error means that the corpus
 * did not answer. All books are read together, each act and law once.
 */
export const readStatedTargets = async ({
  books,
  editorialCutoffDate,
  now,
  readActProvisions,
  readHeldLaws,
}: ReadStatedTargetsOptions) => {
  const read = await Result.gen(async function* () {
    const located = yield* Result.await(
      locateStatedLinks({
        links: books.flatMap(({ links, description }) => {
          const bookWording = bookWordingOf({
            editorialCutoffDate,
            lawDay: description.lawAsOf.type,
            now,
          });
          return links.map((link) => ({ link, bookWording }));
        }),
        readerOrigins: getAppOrigins(),
        readHeldLaws,
      }),
    );
    const citedActs = yield* Result.await(
      readCitedActs(actsOfStatedLinks(located), readActProvisions),
    );
    return Result.ok(
      located.map((link) => ({
        link: link.link,
        target: statedTargetFields(link, citedActs),
      })),
    );
  });
  if (Result.isError(read)) {
    observeFailure(read.error, { sink: STATED_LINK_CHECK_SINK });
  }
  return read;
};

type ReportStatedLinksOptions = {
  book: Result<MarkdownBook, IngestMarkdownError>;
  /** The day of the edition the book would be imported into. */
  editorialCutoffDate: string | null;
  now: Temporal.Instant;
  readActProvisions?: ActProvisionsReader;
  readHeldLaws?: HeldLawReader;
};

export const reportStatedLinks = async ({
  book,
  editorialCutoffDate,
  now,
  readActProvisions = readPublicActProvisions,
  readHeldLaws = readPublicHeldLaws,
}: ReportStatedLinksOptions): Promise<StatedLinkReport> => {
  if (Result.isError(book)) {
    return { type: "unreadable", message: book.error.message };
  }
  const checked = await readStatedTargets({
    books: [book.value],
    editorialCutoffDate,
    now,
    readActProvisions,
    readHeldLaws,
  });
  if (Result.isError(checked)) {
    return { type: "unavailable" };
  }
  const unconfirmed = checked.value.flatMap(
    ({
      link: { line, text },
      target: { resolutionReason, statedAddress },
    }): UnconfirmedLink[] =>
      resolutionReason === null
        ? []
        : [{ line, text, address: statedAddress, reason: resolutionReason }],
  );
  const notChecked = unconfirmed.filter(
    ({ reason }) => reason === "not_checked",
  );
  const notFound = unconfirmed.filter(({ reason }) => reason !== "not_checked");
  return {
    type: "checked",
    ...countStatedLinks(
      checked.value.map(({ target }) => target.resolutionReason),
    ),
    unconfirmed: [...notFound, ...notChecked].slice(
      0,
      LIBRARY_MARKDOWN_MAX_LISTED_LINKS,
    ),
    truncated: unconfirmed.length > LIBRARY_MARKDOWN_MAX_LISTED_LINKS,
  };
};
