import { Result, TaggedError } from "better-result";
import { decodeHTML } from "entities";

import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
/**
 * The insolvency register's public page of one proceeding, read as its docket:
 * the published filings with their documents, the incidental disputes
 * (incidenční spory, ICm) they belong to, and what the page states about the
 * proceeding itself.
 *
 * The page lists a file in five sections. A to D are read; P, the creditors'
 * claims, names individual creditors and is never read into a value. A page
 * that does not match the layout below is refused whole, so a changed layout
 * is an error and never a shorter docket: each section states how many filings
 * it holds, and the rows read must be exactly that many.
 */
import { pushEach } from "@stll/collections";
import { declareFingerprintFields } from "@stll/errors";
import { Temporal } from "@stll/time";

import { parseIsirFileNumber } from "./entity-checks";

export const ISIR_ORIGIN = "https://isir.justice.cz";
const REGISTER_ZONE = "Europe/Prague";

const SECTIONS = ["A", "B", "C", "D"] as const;
type Section = (typeof SECTIONS)[number];
const DISPUTE_SECTION = "C" satisfies Section;

/** The table above the sections: the proceeding's own details. */
const DETAILS = "table.evidenceUpadcuDetail";
const TRUSTEES_HEADING = "Insolvenční správce";
/** Starts a label of something about the trustee above it, such as an office. */
const TRUSTEE_DETAIL = "-";
/** Starts the link after a trustee's name, to the list of trustees. */
const TRUSTEE_LINK = "(viz ";
const CLAIMS_DEADLINE = "Konec lhůty pro přihlášení pohledávek";
const ENDED_ON = "Datum skončení insolvenčního řízení";

const SECTION_HEADING = 'h4[id^="zalozka_a_nadpis_oddil_"]';
const LISTING = "table.evidenceUpadcuDetailTable";
/** Marks a row the register has since replaced, under the same number. */
const REPLACED = "span.posledniCislo";
const SHARED_COLUMNS = [
  "",
  "Okamžik zveřejnění",
  "Popis",
  "ID události",
  "Dokument",
  "Vedlejší dokument *)",
  "Datum právní moci",
] as const;
const COURT_MARK_COLUMN = "Senátní značka VS/NS";
const COLUMNS = [...SHARED_COLUMNS, COURT_MARK_COLUMN];
const DISPUTE_COLUMNS = [
  ...SHARED_COLUMNS,
  "Spisová značka incidenčního sporu",
  COURT_MARK_COLUMN,
];

const LISTED_COUNT = /Zobrazené záznamy: \d+-\d+ z \d+/u;
const NUMBER = /^\d+\.$/u;
const DISPUTE_NUMBER = /^(C\d+) - (\d+)\.$/u;
const DATE = /^(\d{2})\.(\d{2})\.(\d{4})$/u;
const TIME = /^\d{2}:\d{2}$/u;
const DOCUMENT_PATH = /^\/isir\/doc\/dokument\.PDF\?id=\d+$/u;
const DISPUTE_FILE_NUMBER = /^(\d+) ICM (\d+) \/ (\d{4})$/u;
const COURT_MARK = /^(\d+) (\S+) (\d+) \/ (\d{4})$/u;
/** What the page prints for an appeal's register it does not know. */
const UNKNOWN_REGISTER = "null";

/** Keeps the lines of one cell apart; no whitespace, so cleaning keeps it. */
const LINE_BREAK = "\u001F";

/** The bytes one turn of the event loop parses. */
const CHUNK_BYTES = 64 * 1024;

type IsirEntry = { publishedAt: string; title: string };

export type IsirFiling = IsirEntry & {
  /** The filing's number in the court file, e.g. "B-12" or "C3-2". */
  number: string;
  /** What the register showed for the filing before, where it differs. */
  earlierEntries: IsirEntry[];
  documentUrl: string | null;
  attachmentUrl: string | null;
  /** When the decisions the filing holds became final. */
  finalOn: string[];
  /** The incidental dispute the filing belongs to. */
  disputeFileNumber: string | null;
  /** The appeal's file number at a high court or the Supreme Court. */
  appealFileNumber: string | null;
};

type IsirDispute = {
  fileNumber: string;
  openedAt: string;
  latestFilingAt: string;
  filings: number;
};

type IsirDetails = {
  /**
   * Everyone named as a trustee, with the role the register prints. Null when
   * the page has no section for them.
   */
  trustees: { role: string; name: string }[] | null;
  claimsDeadline: string | null;
  proceedingEndedOn: string | null;
};

export type IsirDocket = {
  /** Null when the page's details are not laid out as known. */
  details: IsirDetails | null;
  /** Newest first. */
  filings: IsirFiling[];
  /** Most recently active first. */
  disputes: IsirDispute[];
};

/** The part of a page that did not match the layout. */
type UnreadablePart =
  | "file-number"
  | "section"
  | "columns"
  | "count"
  | "row"
  | "dispute"
  | "details";

export class IsirDocketPageError extends TaggedError("IsirDocketPageError")<{
  message: string;
  reason: UnreadablePart;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const unreadable = (reason: UnreadablePart, message: string) =>
  Result.err(new IsirDocketPageError({ message, reason }));

type Cell = { text: string; links: string[]; isReplaced: boolean };
type Listing = { columns: Cell[]; rows: Cell[][]; trailer: string };

const clean = (text: string): string =>
  decodeHTML(text).replaceAll(/\s+/gu, " ").trim();

const lines = (cell: Cell): string[] =>
  cell.text.split(LINE_BREAK).map(clean).filter(Boolean);

const isSection = (value: string | undefined): value is Section =>
  SECTIONS.some((section) => section === value);

/** Hands the page over in parts, so a long one never holds the process. */
const inParts = (page: Uint8Array): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream({
    pull: async (controller) => {
      if (offset >= page.length) {
        controller.close();
        return;
      }
      controller.enqueue(page.slice(offset, offset + CHUNK_BYTES));
      offset += CHUNK_BYTES;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    },
  });
};

const readListings = async (page: Uint8Array) => {
  const headings: Cell[] = [];
  const details: Cell[][] = [];
  const listings = new Map<Section, Listing>();
  let isRepeated = false;
  let listing: Listing | null = null;
  let row: Cell[] = [];
  let cell: Cell | null = null;
  let detail: Cell | null = null;
  let reachedSections = false;

  const collect = (into: Cell[], element: HTMLRewriterTypes.Element) => {
    const opened: Cell = { text: "", links: [], isReplaced: false };
    into.push(opened);
    cell = opened;
    element.onEndTag(() => {
      cell = null;
    });
  };

  const rewriter = new HTMLRewriter()
    .on("strong", {
      element: (element) => {
        if (!reachedSections) {
          collect(headings, element);
        }
      },
    })
    .on(`${DETAILS} tr`, {
      element: () => {
        details.push([]);
      },
    })
    .on(`${DETAILS} td`, {
      element: (element) => {
        const opened: Cell = { text: "", links: [], isReplaced: false };
        details.at(-1)?.push(opened);
        detail = opened;
        element.onEndTag(() => {
          detail = null;
        });
      },
    })
    .on(SECTION_HEADING, {
      element: (element) => {
        reachedSections = true;
        const section = element.getAttribute("id")?.at(-1);
        listing = isSection(section)
          ? { columns: [], rows: [], trailer: "" }
          : null;
        if (listing !== null && isSection(section)) {
          isRepeated ||= listings.has(section);
          listings.set(section, listing);
        }
      },
    })
    .on(`${LISTING} tr`, {
      element: () => {
        row = [];
      },
    })
    .on(`${LISTING} th`, {
      element: (element) => {
        if (listing !== null) {
          collect(listing.columns, element);
        }
      },
    })
    .on(`${LISTING} td`, {
      element: (element) => {
        if (listing === null) {
          return;
        }
        if (row.length === 0) {
          listing.rows.push(row);
        }
        collect(row, element);
      },
    })
    .on(`${LISTING} td br`, {
      element: () => {
        if (cell !== null) {
          cell.text += LINE_BREAK;
        }
      },
    })
    .on(`${LISTING} td ${REPLACED}`, {
      element: () => {
        if (cell !== null) {
          cell.isReplaced = true;
        }
      },
    })
    .on(`${LISTING} td a`, {
      element: (element) => {
        cell?.links.push(element.getAttribute("href") ?? "");
      },
    })
    .onDocument({
      text: ({ text }) => {
        if (detail !== null) {
          detail.text += text;
        }
        if (cell !== null) {
          cell.text += text;
        } else if (listing !== null) {
          listing.trailer += text;
        }
      },
    });
  await rewriter.transform(new Response(inParts(page))).arrayBuffer();
  return { headings, details, listings, isRepeated };
};

const readDate = (text: string): string | null =>
  DATE.test(text)
    ? Result.try(() =>
        Temporal.PlainDate.from(text.replace(DATE, "$3-$2-$1")).toString(),
      ).unwrapOr(null)
    : null;

type Moment = { printed: string; epochMs: number };

const readMoment = (date: string, time: string): Moment | null => {
  const day = readDate(date);
  return day === null || !TIME.test(time)
    ? null
    : Result.try(() => {
        const moment = Temporal.PlainDateTime.from(
          `${day}T${time}`,
        ).toZonedDateTime(REGISTER_ZONE);
        return {
          printed: moment.toString({ timeZoneName: "never" }),
          epochMs: moment.epochMilliseconds,
        };
      }).unwrapOr(null);
};

/** A day the details print, null where they print none. */
const readDetailDate = (text: string): string | null | undefined =>
  text === "" ? null : (readDate(text) ?? undefined);

/**
 * The proceeding's details. Their history is printed for every proceeding,
 * each label with or without a value, so a label that is missing means
 * another layout and never an unstated date. A page without the trustees'
 * heading states none, which is not the same as having none.
 */
const readDetails = (rows: readonly Cell[][]): IsirDetails | null => {
  let trustees: IsirDetails["trustees"] = null;
  const values = new Map<string, string>();
  let heading = "";
  for (const row of rows) {
    const texts = row.map((cell) => lines(cell).join(" "));
    if (texts.length !== 3) {
      heading = texts.at(-1) ?? "";
      if (heading === TRUSTEES_HEADING) {
        trustees ??= [];
      }
      continue;
    }
    const [, label = "", value = ""] = texts;
    if (label === "") {
      continue;
    }
    values.set(label, value);
    const name = value.split(TRUSTEE_LINK, 1).join("").trim();
    if (
      heading === TRUSTEES_HEADING &&
      !label.startsWith(TRUSTEE_DETAIL) &&
      name !== ""
    ) {
      trustees?.push({ role: label, name });
    }
  }
  const deadline = values.get(CLAIMS_DEADLINE);
  const ended = values.get(ENDED_ON);
  if (deadline === undefined || ended === undefined) {
    return null;
  }
  const claimsDeadline = readDetailDate(deadline);
  const proceedingEndedOn = readDetailDate(ended);
  return claimsDeadline === undefined || proceedingEndedOn === undefined
    ? null
    : { trustees, claimsDeadline, proceedingEndedOn };
};

/** Whether a path is a document's at the register. */
export const isIsirDocumentPath = (path: string): boolean =>
  DOCUMENT_PATH.test(path);

/** The cell's document, null without one, undefined when it is not readable. */
const readDocument = ({ links }: Cell): string | null | undefined => {
  const [path, ...others] = links;
  if (path === undefined) {
    return null;
  }
  return others.length === 0 && isIsirDocumentPath(path)
    ? `${ISIR_ORIGIN}${path}`
    : undefined;
};

const readAppeal = (text: string): string | null | undefined => {
  if (text === "") {
    return null;
  }
  if (!COURT_MARK.test(text)) {
    return undefined;
  }
  return text.replace(COURT_MARK, "$2") === UNKNOWN_REGISTER
    ? null
    : text.replace(COURT_MARK, "$1 $2 $3/$4");
};

/** Where a row holds each value; the moment is two cells under one column. */
const CELL = {
  number: 0,
  date: 1,
  time: 2,
  title: 3,
  document: 5,
  attachment: 6,
  finality: 7,
  dispute: 8,
} as const;

type FilingRow = Omit<
  IsirFiling,
  "disputeFileNumber" | "earlierEntries" | "publishedAt"
> & {
  published: Moment;
  isReplaced: boolean;
  /** The dispute's place in section C, null for a filing of the main file. */
  dispute: { key: string; fileNumber: string | null } | null;
};

const readRow = (section: Section, cells: readonly Cell[]) => {
  const isDispute = section === DISPUTE_SECTION;
  const texts = cells.map((cell) => lines(cell).join(" "));
  const disputeText = isDispute ? texts.at(CELL.dispute) : "";
  const number = texts.at(CELL.number);
  const date = texts.at(CELL.date);
  const time = texts.at(CELL.time);
  const title = cells.at(CELL.title);
  const document = cells.at(CELL.document);
  const attachment = cells.at(CELL.attachment);
  const finality = cells.at(CELL.finality);
  const appeal = readAppeal(texts.at(-1) ?? "");
  if (
    cells.length !== (isDispute ? DISPUTE_COLUMNS : COLUMNS).length + 1 ||
    number === undefined ||
    date === undefined ||
    time === undefined ||
    disputeText === undefined ||
    title === undefined ||
    document === undefined ||
    attachment === undefined ||
    finality === undefined ||
    appeal === undefined
  ) {
    return null;
  }
  const published = readMoment(date, time);
  const documentUrl = readDocument(document);
  const attachmentUrl = readDocument(attachment);
  const finalOn = lines(finality).map(readDate);
  const titles = lines(title);
  if (
    !(isDispute ? DISPUTE_NUMBER : NUMBER).test(number) ||
    published === null ||
    documentUrl === undefined ||
    attachmentUrl === undefined ||
    finalOn.includes(null) ||
    titles.length === 0 ||
    (disputeText !== "" && !DISPUTE_FILE_NUMBER.test(disputeText))
  ) {
    return null;
  }
  return {
    number: isDispute
      ? number.replace(DISPUTE_NUMBER, "$1-$2")
      : `${section}-${number.slice(0, -1)}`,
    published,
    isReplaced: cells.at(CELL.number)?.isReplaced === true,
    title: titles.join("; "),
    documentUrl,
    attachmentUrl,
    finalOn: [...new Set(finalOn.filter((day) => day !== null))],
    appealFileNumber: appeal,
    dispute: isDispute
      ? {
          key: number.replace(DISPUTE_NUMBER, "$1"),
          fileNumber:
            disputeText === ""
              ? null
              : disputeText.replace(DISPUTE_FILE_NUMBER, "$1 ICm $2/$3"),
        }
      : null,
  } satisfies FilingRow;
};

const readSection = (
  section: Section,
  { columns, rows, trailer }: Listing,
): Result<FilingRow[], IsirDocketPageError> => {
  const expected = section === DISPUTE_SECTION ? DISPUTE_COLUMNS : COLUMNS;
  const printed = columns.map((column) => lines(column).join(" "));
  if (
    printed.length !== expected.length ||
    printed.some((column, index) => column !== expected[index])
  ) {
    return unreadable("columns", `Section ${section} has other columns`);
  }
  const whole =
    rows.length === 0
      ? undefined
      : `Zobrazené záznamy: 1-${rows.length} z ${rows.length}`;
  if (LISTED_COUNT.exec(clean(trailer))?.at(0) !== whole) {
    return unreadable("count", `Section ${section} is not listed whole`);
  }
  const filings: FilingRow[] = [];
  for (const cells of rows) {
    const filing = readRow(section, cells);
    if (filing === null) {
      return unreadable("row", `A filing of section ${section} is unreadable`);
    }
    filings.push(filing);
  }
  return Result.ok(filings);
};

/** The file number of each dispute, by its place in section C. */
const disputeFileNumbers = (
  rows: readonly FilingRow[],
): Result<ReadonlyMap<string, string>, IsirDocketPageError> => {
  const fileNumbers = new Map<string, string>();
  for (const { dispute } of rows) {
    if (typeof dispute?.fileNumber !== "string") {
      continue;
    }
    const known = fileNumbers.get(dispute.key);
    if (known !== undefined && known !== dispute.fileNumber) {
      return unreadable("dispute", "One dispute has two file numbers");
    }
    fileNumbers.set(dispute.key, dispute.fileNumber);
  }
  return Result.ok(fileNumbers);
};

/**
 * Newest first. The register lists oldest first, so of two rows published in
 * the same minute the later one comes first.
 */
const newestFirst = (rows: readonly FilingRow[]) =>
  rows
    .toReversed()
    .toSorted(
      (left, right) => right.published.epochMs - left.published.epochMs,
    );

type CurrentRow = { row: FilingRow; replaced: FilingRow[] };

/**
 * The rows of each filing under its current one, newest first. The register
 * keeps a row it replaced, with its time and title but without its documents.
 * A filing it withdrew has such rows only, so its newest one stands for it.
 */
const currentRows = (
  rows: readonly FilingRow[],
): Result<CurrentRow[], IsirDocketPageError> => {
  const newest = newestFirst(rows);
  const replacedBy = new Map<FilingRow, FilingRow[]>();
  for (const listed of Map.groupBy(newest, ({ number }) => number).values()) {
    const [row, ...replaced] = [
      ...listed.filter(({ isReplaced }) => !isReplaced),
      ...listed.filter(({ isReplaced }) => isReplaced),
    ];
    if (row === undefined || replaced.some(({ isReplaced }) => !isReplaced)) {
      return unreadable("row", "Two filings have one number");
    }
    replacedBy.set(row, replaced);
  }
  return Result.ok(
    newest.flatMap((row) => {
      const replaced = replacedBy.get(row);
      return replaced === undefined ? [] : [{ row, replaced }];
    }),
  );
};

const entryOf = ({ published, title }: FilingRow): IsirEntry => ({
  publishedAt: published.printed,
  title,
});

const earlierEntries = ({ row, replaced }: CurrentRow): IsirEntry[] => {
  const shown = [entryOf(row)];
  for (const entry of replaced.map(entryOf)) {
    if (
      !shown.some(
        ({ publishedAt, title }) =>
          publishedAt === entry.publishedAt && title === entry.title,
      )
    ) {
      shown.push(entry);
    }
  }
  return shown.slice(1);
};

const assembleDocket = (
  rows: readonly FilingRow[],
): Result<Omit<IsirDocket, "details">, IsirDocketPageError> => {
  if (rows.length === 0) {
    return unreadable("count", "The page lists no filings");
  }
  const fileNumbers = disputeFileNumbers(rows);
  if (fileNumbers.isErr()) {
    return Result.err(fileNumbers.error);
  }
  const current = currentRows(rows);
  if (current.isErr()) {
    return Result.err(current.error);
  }

  const filings: IsirFiling[] = [];
  const disputes = new Map<
    string,
    { opened: Moment; latestFilingAt: string; filings: number }
  >();
  for (const filing of current.value) {
    const { dispute, published, isReplaced: _current, ...row } = filing.row;
    const fileNumber =
      dispute === null ? null : fileNumbers.value.get(dispute.key);
    if (fileNumber === undefined) {
      return unreadable("dispute", "A dispute has no file number");
    }
    const publishedAt = published.printed;
    filings.push({
      ...row,
      publishedAt,
      earlierEntries: earlierEntries(filing),
      disputeFileNumber: fileNumber,
    });
    if (fileNumber === null) {
      continue;
    }
    const opened =
      newestFirst([filing.row, ...filing.replaced]).at(-1)?.published ??
      published;
    const listed = disputes.get(fileNumber);
    disputes.set(fileNumber, {
      opened:
        listed === undefined || opened.epochMs < listed.opened.epochMs
          ? opened
          : listed.opened,
      latestFilingAt: listed?.latestFilingAt ?? publishedAt,
      filings: (listed?.filings ?? 0) + 1,
    });
  }
  return Result.ok({
    filings,
    disputes: [...disputes].map(([fileNumber, { opened, ...dispute }]) => ({
      fileNumber,
      openedAt: opened.printed,
      ...dispute,
    })),
  });
};

const isFileNumberOf = (text: string, docket: CzInsolvencyFileNumber) =>
  parseIsirFileNumber({ fileNumber: text })
    .map(
      (printed) =>
        printed.courtCode === docket.courtCode &&
        printed.senate === docket.senate &&
        printed.serial === docket.serial &&
        printed.year === docket.year,
    )
    .unwrapOr(false);

/** Reads the page of `docket`, with sections A to D shown whole. */
export const readIsirDocketPage = async (
  page: Uint8Array,
  docket: CzInsolvencyFileNumber,
): Promise<Result<IsirDocket, IsirDocketPageError>> => {
  const read = await Result.tryPromise(async () => await readListings(page));
  if (read.isErr()) {
    return unreadable("section", "The page is not readable HTML");
  }
  const { headings, details, listings, isRepeated } = read.value;
  if (
    !headings.some((heading) =>
      isFileNumberOf(lines(heading).join(" "), docket),
    )
  ) {
    return unreadable("file-number", "The page is not the proceeding's own");
  }
  if (isRepeated) {
    return unreadable("section", "The page lists a section twice");
  }
  const rows: FilingRow[] = [];
  for (const section of SECTIONS) {
    const listing = listings.get(section);
    if (listing === undefined) {
      return unreadable("section", `The page has no section ${section}`);
    }
    const filings = readSection(section, listing);
    if (filings.isErr()) {
      return Result.err(filings.error);
    }
    pushEach(rows, filings.value);
  }
  return assembleDocket(rows).map((listed) => ({
    details: readDetails(details),
    ...listed,
  }));
};
