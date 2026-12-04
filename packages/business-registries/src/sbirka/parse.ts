import { panic, Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { type CheerioAPI, loadWithAllocationBudget } from "@stll/html/bounded";

import { normalizeIco } from "../ares/validation.js";
import type {
  SbirkaAttachment,
  SbirkaFiling,
  SbirkaFilingDetail,
  SbirkaSha256Hex,
} from "./types.js";
import {
  detailUrl,
  downloadUrl,
  filingIdFromLink,
  subjectFromLink,
} from "./urls.js";

const COMPANY_RESULT_COUNT = "#SearchResults .section-h h2 > span:first-child";
const COMPANY_RESULTS = ".search-results li.result";
const LISTING_TABLE = "table.list";
const LISTING_HEADER = "Číslo listiny";
const DIGITAL_MARKER = ".i-document";
const FILING_REFERENCE = "Značka:";
const CONTENT_TITLE = "Obsah";
const DIGITAL_ROW = "Digitální podoba:";
const MAX_DOM_ALLOCATIONS = 120_000;

const clean = (text: string): string => text.replaceAll(/\s+/gu, " ").trim();

export const parseSbirkaHtml = (
  html: string,
): Result<CheerioAPI, "invalid_page"> =>
  Result.try({
    try: () =>
      loadWithAllocationBudget(html, {
        maxDomAllocations: MAX_DOM_ALLOCATIONS,
        // The parser stops only by throwing; the catch below reads that
        // stop as a page this adapter will not read.
        reject: () => panic("Register page exceeds the HTML parse budget"),
      }),
    catch: () => "invalid_page" as const,
  });

// Any page that carries the register's own results is read as an answer.
const RESULT_CONTAINER = `#SearchResults, .search-results, ${LISTING_TABLE}, table th.title`;
const CHALLENGE_CONTROL =
  'form[action*="captcha" i], input[name*="captcha" i], input[id*="captcha" i], iframe[src*="captcha" i], img[src*="captcha" i], .g-recaptcha, .h-captcha';

/** A page without results that asks the reader to prove it is a person. */
export const isSbirkaBlockPage = ($: CheerioAPI): boolean =>
  $(RESULT_CONTAINER).length === 0 && $(CHALLENGE_CONTROL).length > 0;

type SubjectResult =
  | { type: "found"; subjectId: string }
  | { type: "not_found" }
  | { type: "invalid_page" };

export const parseSbirkaSubject = (
  $: CheerioAPI,
  ico: string,
): SubjectResult => {
  const count = clean($(COMPANY_RESULT_COUNT).text());
  const companies = $(COMPANY_RESULTS).toArray();
  if (count === "0" && companies.length === 0) {
    return { type: "not_found" };
  }

  const matchedIds = new Set<string>();
  for (const company of companies) {
    const icoCell = $(company)
      .find(".result-details th")
      .filter((_index, cell) => clean($(cell).text()) === "IČO:")
      .next("td");
    if (normalizeIco(clean(icoCell.text())) !== ico) {
      continue;
    }
    const hrefs = $(company).find(
      'ul.result-links a[href^="./vypis-sl-firma?"]',
    );
    for (const link of hrefs) {
      const subject = subjectFromLink($(link).attr("href") ?? "");
      if (subject === null) {
        return { type: "invalid_page" };
      }
      matchedIds.add(subject);
    }
  }
  const subjectId = matchedIds.values().next().value;
  return matchedIds.size === 1 && subjectId !== undefined
    ? { type: "found", subjectId }
    : { type: "invalid_page" };
};

const SOURCE_DATE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u;
const isoDate = (text: string): string | null | undefined => {
  if (text === "") {
    return null;
  }
  const [, day, month, year] = SOURCE_DATE.exec(text) ?? [];
  if (day === undefined || month === undefined || year === undefined) {
    return undefined;
  }
  const unsigned = { sign: "unsigned" } as const;
  return Result.gen(function* () {
    const fields = {
      day: yield* parseIntegerToken(day, unsigned),
      month: yield* parseIntegerToken(month, unsigned),
      year: yield* parseIntegerToken(year, unsigned),
    };
    return Result.try(() =>
      Temporal.PlainDate.from(fields, { overflow: "reject" }).toString(),
    );
  }).unwrapOr(undefined);
};

const optionalCount = (text: string): number | null =>
  parseIntegerToken(text, { sign: "unsigned" }).unwrapOr(null);

export const parseSbirkaFilings = (
  $: CheerioAPI,
  subjectId: string,
): SbirkaFiling[] | null => {
  const table = $(LISTING_TABLE).filter(
    (_index, node) =>
      clean($(node).find("thead tr th").first().text()) === LISTING_HEADER,
  );
  if (table.length !== 1) {
    return null;
  }

  const filings: SbirkaFiling[] = [];
  const seenIds = new Set<string>();
  for (const row of table.find("tbody > tr")) {
    const cells = $(row).children("td");
    const link = cells.eq(0).find('a[href^="./vypis-sl-detail?"]');
    const id = filingIdFromLink(link.attr("href") ?? "", subjectId);
    const sourceUrl = id === null ? null : detailUrl(id);
    const reference = clean(link.text());
    const types = cells
      .eq(1)
      .find("span.symbol")
      .toArray()
      .map((node) => clean($(node).text()))
      .filter(Boolean);
    const note = clean(
      cells
        .eq(1)
        .children("span")
        .filter((_index, node) => $(node).find("span.symbol").length === 0)
        .toArray()
        .map((node) => $(node).text())
        .join(" "),
    );
    const createdOn = isoDate(clean(cells.eq(2).text()));
    const receivedOn = isoDate(clean(cells.eq(3).text()));
    const filedOn = isoDate(clean(cells.eq(4).text()));
    const pageText = clean(cells.eq(5).text());
    const pages = optionalCount(pageText);
    if (
      cells.length !== 7 ||
      link.length !== 1 ||
      id === null ||
      sourceUrl === null ||
      reference === "" ||
      types.length === 0 ||
      createdOn === undefined ||
      receivedOn === undefined ||
      filedOn === undefined ||
      (pageText !== "" && pages === null) ||
      seenIds.has(id)
    ) {
      return null;
    }
    seenIds.add(id);
    filings.push({
      id,
      reference,
      types,
      note: note === "" ? null : note,
      createdOn,
      receivedOn,
      filedOn,
      pages,
      hasDigitalCopy: cells.eq(6).find(DIGITAL_MARKER).length > 0,
      sourceUrl: sourceUrl.href,
    });
  }
  return filings;
};

const ATTACHMENT_SIZE = /\((\d+)\s*kB\b/iu;
const ATTACHMENT_PAGES = /počet stran:\s*(\d+)\)/iu;
const MAX_FILENAME_LENGTH = 255;

const isSafeFilename = (filename: string): boolean =>
  filename.length > 0 &&
  filename.length <= MAX_FILENAME_LENGTH &&
  filename !== "." &&
  filename !== ".." &&
  !/[\\/\p{Cc}]/u.test(filename);

type ParseSbirkaDetailOptions = {
  document: CheerioAPI;
  id: string;
  sourceUrl: string;
  sha256Hex: SbirkaSha256Hex;
};

export const parseSbirkaDetail = ({
  document: $,
  id,
  sourceUrl,
  sha256Hex,
}: ParseSbirkaDetailOptions): SbirkaFilingDetail | null => {
  const referenceCell = $("table tr > th")
    .filter((_index, node) => clean($(node).text()) === FILING_REFERENCE)
    .next("td");
  const reference = clean(referenceCell.text());
  if (referenceCell.length !== 1 || reference === "") {
    return null;
  }

  const content = $("table tr > th.title")
    .filter((_index, node) => clean($(node).text()) === CONTENT_TITLE)
    .closest("table");
  const digital = content
    .find("tr > th")
    .filter((_index, node) => clean($(node).text()) === DIGITAL_ROW)
    .next("td");
  if (content.length > 1 || digital.length > 1) {
    return null;
  }
  const attachments: SbirkaAttachment[] = [];
  const filenameOccurrences = new Map<string, number>();
  for (const node of digital.find("a")) {
    const link = $(node);
    const url = downloadUrl(link.attr("href") ?? "");
    const filename = link.children("span").first().text().trim();
    if (url === null || !isSafeFilename(filename)) {
      return null;
    }
    const sizeAndPages = clean(link.children("span").eq(1).text());
    const sizeKb = optionalCount(ATTACHMENT_SIZE.exec(sizeAndPages)?.[1] ?? "");
    const pages = optionalCount(ATTACHMENT_PAGES.exec(sizeAndPages)?.[1] ?? "");
    const occurrence = (filenameOccurrences.get(filename) ?? 0) + 1;
    filenameOccurrences.set(filename, occurrence);
    attachments.push({
      id: `cz-sbirka-attachment:${sha256Hex(JSON.stringify([filename, occurrence]))}`,
      filename,
      pages,
      advertisedSizeBytes:
        sizeKb === null || !Number.isSafeInteger(sizeKb * 1024)
          ? null
          : sizeKb * 1024,
      downloadUrl: url.href,
    });
  }
  return { id, reference, sourceUrl, attachments };
};
