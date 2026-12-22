import { Result } from "better-result";

import type { LibraryCitationResolutionReason } from "@stll/api-contract/library";
import type { Temporal } from "@stll/time";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { getAppOrigins } from "@/api/lib/mcp-connectors/app-urls";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { readPublicActProvisions } from "./act-provisions";
import { type ActProvisionsReader, readCitedActs } from "./cited-acts";
import { citationDay } from "./extract-citations";
import { readPublicHeldLaws } from "./held-laws";
import { parseMarkdownBook } from "./ingest-markdown";
import {
  actsOfStatedLinks,
  type HeldLawReader,
  locateStatedLinks,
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

/** A book with more is wrong in one way many times; the count tells how many. */
const MAX_LISTED_LINKS = 200;

type UnconfirmedLink = {
  /** The line of the file. */
  line: number;
  text: string;
  /** The address the link leads to, or null for a key without one. */
  address: string | null;
  reason: LibraryCitationResolutionReason;
};

export type StatedLinkReport =
  | {
      type: "checked";
      stated: number;
      found: number;
      /** Links to law this deployment holds no text of, such as EU acts. */
      notChecked: number;
      notFound: number;
      /** The links that were not found or not checked, in that order. */
      unconfirmed: UnconfirmedLink[];
      /** The file has more unconfirmed links than are listed. */
      truncated: boolean;
    }
  /** The file cannot be imported as it is; the message says why. */
  | { type: "unreadable"; message: string }
  /** The corpus did not answer. The import itself is not affected. */
  | { type: "unavailable" };

type ReportStatedLinksOptions = {
  file: ScannedFile;
  /** The day of the law the book says it describes. */
  lawAsOf: string | null;
  now: Temporal.Instant;
  readActProvisions?: ActProvisionsReader;
  readHeldLaws?: HeldLawReader;
};

export const reportStatedLinks = async ({
  file,
  lawAsOf,
  now,
  readActProvisions = readPublicActProvisions,
  readHeldLaws = readPublicHeldLaws,
}: ReportStatedLinksOptions): Promise<StatedLinkReport> => {
  const book = await parseMarkdownBook(file);
  if (Result.isError(book)) {
    return { type: "unreadable", message: book.error.message };
  }
  const checked = await Result.gen(async function* () {
    const located = yield* Result.await(
      locateStatedLinks({
        links: book.value.links,
        bookWording: {
          citedOn: citationDay(lawAsOf, now),
          temporalBasis: lawAsOf === null ? "unknown" : "editorial_cutoff",
        },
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
  if (Result.isError(checked)) {
    observeFailure(checked.error, { sink: STATED_LINK_CHECK_SINK });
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
    stated: checked.value.length,
    found: checked.value.length - unconfirmed.length,
    notChecked: notChecked.length,
    notFound: notFound.length,
    unconfirmed: [...notFound, ...notChecked].slice(0, MAX_LISTED_LINKS),
    truncated: unconfirmed.length > MAX_LISTED_LINKS,
  };
};
