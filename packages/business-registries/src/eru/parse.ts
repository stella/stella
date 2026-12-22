import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  parseDecimalToken,
  parseIntegerToken,
} from "@stll/agent-input/numeric-token";

import {
  collapseWhitespace,
  decodeEntities,
  htmlAttribute,
  type HtmlRow,
  type HtmlTable,
  htmlText,
  linesOf,
  pageExcerpt,
  rowsOf,
  rowsWithClass,
  stripComments,
  tablesNamed,
  tablesOf,
} from "./html.js";
import {
  ERU_LICENCE_STATUSES,
  ERU_LICENCE_TYPES,
  type EruAddress,
  type EruCadastreEntry,
  type EruCapacityAttribute,
  type EruCapacityRow,
  type EruCapacityTable,
  type EruCapacityValue,
  type EruFacility,
  type EruHolder,
  type EruLicenceDetail,
  type EruLicenceStatus,
  type EruListPage,
  type EruListRow,
} from "./types.js";
import { licenceTypeCodeOf, validateLicenceNumber } from "./validation.js";

/** The register's origin; detail links on its pages are relative to it. */
export const ERU_ORIGIN = "https://licence.eru.gov.cz";

const PRAGUE_TIME_ZONE = "Europe/Prague";

/** Why a page could not be read as the register's markup. */
export type EruMarkupProblem = string;

// The register masks a natural-person holder's name and seat with dashes.
const MASK_RE = /^-{3,}$/u;
const TOTAL_RE = /celkem\s+(\d+(?:\s\d{3})*)\s+záznam/u;
const UPDATED_RE =
  /Poslední aktualizace dat proběhla\s+(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})/u;
const DATE_RE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u;
const ICO_RE = /IČO:\s*(\d+)/u;
const H1_RE = /<h1\b[^>]*>([\s\S]*?)<\/h1>/iu;
const DIV_RE = /<div\b[^>]*>([\s\S]*?)<\/div>/giu;
const HREF_RE = /<a\b[^>]*\shref\s*=\s*"([^"]*)"/iu;
const POSTAL_CITY_RE = /^(\d{3}\s?\d{2})\s+(\S.*)$/u;
const FACILITY_NUMBER_RE = /^Evidenční číslo:\s*(\S.*)$/u;
const SEQUENCE_RE = /^\d+(?:,\d+)*$/u;
const UNIT_RE = /\[([^\][]+)\]|\b(MW|kW|GW)\b/u;

const isStatus = (value: string): value is EruLicenceStatus =>
  ERU_LICENCE_STATUSES.some((status) => status === value);

const isMasked = (value: string): boolean => MASK_RE.test(value);

const maskedToNull = (value: string): string | null =>
  value.length === 0 || isMasked(value) ? null : value;

// Digits a pattern captured, or the problem when they are not a number.
const capturedDigits = (
  digits: string | undefined,
  problem: EruMarkupProblem,
): Result<number, EruMarkupProblem> =>
  parseIntegerToken(digits, { sign: "unsigned" }).mapError(() => problem);

/** Parse a register number: spaces group thousands, a dot or comma decimals. */
export const parseRegisterNumber = (text: string): number | null => {
  const compact = text.replaceAll(/\s/gu, "");
  const normalized =
    compact.includes(",") && !compact.includes(".")
      ? compact.replace(",", ".")
      : compact;
  return parseDecimalToken(normalized).unwrapOr(null);
};

/** `dd.mm.yyyy` → ISO date; `null` when empty, an error when malformed. */
export const parseRegisterDate = (
  text: string,
): Result<string | null, EruMarkupProblem> => {
  const value = collapseWhitespace(text);
  if (value.length === 0) {
    return Result.ok(null);
  }
  const match = DATE_RE.exec(value);
  if (!match) {
    return Result.err(`unrecognised date "${pageExcerpt(value)}"`);
  }
  const [, day, month, year] = match;
  const invalid = `invalid date "${pageExcerpt(value)}"`;
  return Result.gen(function* () {
    const date = {
      year: yield* capturedDigits(year, invalid),
      month: yield* capturedDigits(month, invalid),
      day: yield* capturedDigits(day, invalid),
    };
    const iso = yield* Result.try({
      try: () =>
        Temporal.PlainDate.from(date, { overflow: "reject" }).toString(),
      catch: () => invalid,
    });
    return Result.ok(iso);
  });
};

/** The register's data refresh time, a Prague wall-clock time, as ISO. */
export const parseDataUpdatedAt = (html: string): string | null => {
  const match = UPDATED_RE.exec(htmlText(html));
  if (!match) {
    return null;
  }
  const [, day, month, year, hour, minute, second] = match;
  const invalid = "invalid data update time";
  return Result.gen(function* () {
    const time = {
      year: yield* capturedDigits(year, invalid),
      month: yield* capturedDigits(month, invalid),
      day: yield* capturedDigits(day, invalid),
      hour: yield* capturedDigits(hour, invalid),
      minute: yield* capturedDigits(minute, invalid),
      second: yield* capturedDigits(second, invalid),
    };
    const iso = yield* Result.try({
      try: () =>
        Temporal.PlainDateTime.from(time, { overflow: "reject" })
          .toZonedDateTime(PRAGUE_TIME_ZONE)
          .toString({ timeZoneName: "never" }),
      catch: () => invalid,
    });
    return Result.ok(iso);
  }).unwrapOr(null);
};

/** Read address parts the register prints ("okres …", "kraj …", "země …"). */
export const parseAddressParts = (
  parts: readonly string[],
): EruAddress | null => {
  const cleaned = parts
    .map(collapseWhitespace)
    .filter((part) => part.length > 0 && !isMasked(part));
  if (cleaned.length === 0) {
    return null;
  }
  let postalCode: string | null = null;
  let city: string | null = null;
  let district: string | null = null;
  let region: string | null = null;
  let country: string | null = null;
  const streets: string[] = [];
  for (const part of cleaned) {
    const postal = POSTAL_CITY_RE.exec(part);
    if (part.startsWith("okres ")) {
      district = part.slice("okres ".length).trim();
    } else if (part.startsWith("kraj ")) {
      region = part.slice("kraj ".length).trim();
    } else if (part.startsWith("země ")) {
      country = part.slice("země ".length).trim();
    } else if (postal && postalCode === null) {
      postalCode = (postal[1] ?? "").replaceAll(/\s/gu, "");
      city = (postal[2] ?? "").trim();
    } else {
      streets.push(part);
    }
  }
  return {
    street: streets.length > 0 ? streets.join(", ") : null,
    postalCode,
    city,
    district,
    region,
    country,
    textAddress: cleaned.join(", "),
  };
};

// ---------------------------------------------------------------------------
// List page
// ---------------------------------------------------------------------------

const parseListRow = (row: HtmlRow): Result<EruListRow, EruMarkupProblem> => {
  const [link, name, city, district, region, status] = row.cells;
  if (!link || !name || !city || !district || !region || !status) {
    return Result.err("list row without its six columns");
  }
  const licenceNumber = link.text;
  if (!validateLicenceNumber(licenceNumber)) {
    return Result.err(
      `list row with licence number "${pageExcerpt(licenceNumber)}"`,
    );
  }
  const href = HREF_RE.exec(link.html)?.[1];
  if (href === undefined) {
    return Result.err(`list row ${licenceNumber} without a detail link`);
  }
  const detailUrl = Result.try(
    () => new URL(decodeEntities(href), `${ERU_ORIGIN}/index.php`),
  ).unwrapOr(null);
  if (
    detailUrl?.origin !== ERU_ORIGIN ||
    detailUrl.pathname !== "/detail.php" ||
    detailUrl.searchParams.get("lic-id") !== licenceNumber
  ) {
    return Result.err(`list row ${licenceNumber} with an unexpected link`);
  }
  if (!isStatus(status.text)) {
    return Result.err(
      `list row ${licenceNumber} with status "${pageExcerpt(status.text)}"`,
    );
  }
  const sequence = detailUrl.searchParams.get("sequence") ?? "";
  if (sequence.length > 0 && !SEQUENCE_RE.test(sequence)) {
    return Result.err(
      `list row ${licenceNumber} with facilities "${pageExcerpt(sequence)}"`,
    );
  }
  return Result.ok({
    licenceNumber,
    holderName: maskedToNull(name.text),
    city: maskedToNull(city.text),
    district: maskedToNull(district.text),
    region: maskedToNull(region.text),
    status: status.text,
    // Rebuilt from the validated values; the page's link is never echoed.
    detailUrl: `${ERU_ORIGIN}/detail.php?lic-id=${licenceNumber}&sequence=${sequence}`,
    facilityNumbers: sequence.length === 0 ? [] : sequence.split(","),
  });
};

/**
 * Read the filtered list page: the matched total and the rows of this page.
 * The caller has already checked the page echoes the filter it sent. An empty
 * list is read only from the list's own header row, and a list with rows only
 * with its record count, so a page that lost either is not read as a result.
 */
export const parseListPage = (
  rawHtml: string,
): Result<EruListPage, EruMarkupProblem> => {
  const html = stripComments(rawHtml);
  const rows: EruListRow[] = [];
  for (const row of rowsWithClass(html, ["indexOddRow", "indexEvenRow"])) {
    const parsed = parseListRow(row);
    if (parsed.isErr()) {
      return Result.err(parsed.error);
    }
    rows.push(parsed.value);
  }
  if (rows.length === 0 && html.includes("detail.php?lic-id=")) {
    return Result.err("list links without recognisable rows");
  }
  const totalMatch = TOTAL_RE.exec(htmlText(html));
  const counted =
    totalMatch === null
      ? Result.ok(null)
      : capturedDigits(
          totalMatch[1]?.replaceAll(/\s/gu, ""),
          "list total does not cover its rows",
        );
  if (counted.isErr()) {
    return Result.err(counted.error);
  }
  const total = counted.value;
  if (rows.length === 0) {
    if (rowsWithClass(html, ["indexHeader"]).length !== 1) {
      return Result.err("list without its header row");
    }
    if (total !== null && total !== 0) {
      return Result.err("list total does not cover its rows");
    }
    return Result.ok({ total: 0, rows });
  }
  if (total === null) {
    return Result.err("list without its record count");
  }
  if (total < rows.length) {
    return Result.err("list total does not cover its rows");
  }
  return Result.ok({ total, rows });
};

/**
 * The text and select values the list page's filter form shows. The register
 * echoes a text filter with the `*` it appends for its prefix match.
 */
export const parseFilterEcho = (
  rawHtml: string,
): Result<ReadonlyMap<string, string>, EruMarkupProblem> => {
  const html = stripComments(rawHtml);
  const formStart = html.search(/<form\b[^>]*\sname="filterFrm"/u);
  if (formStart === -1) {
    return Result.err("page without the filter form");
  }
  const formEnd = html.indexOf("</form>", formStart);
  const form = html.slice(formStart, formEnd === -1 ? undefined : formEnd);
  const values = new Map<string, string>();
  for (const match of form.matchAll(/<input\b[^>]*>/giu)) {
    const tag = match[0];
    const name = htmlAttribute(tag, "name");
    const type = htmlAttribute(tag, "type");
    if (name !== null && type === "text") {
      values.set(name, htmlAttribute(tag, "value") ?? "");
    }
    // A radio group echoes the option the page shows as checked.
    if (name !== null && type === "radio" && /\schecked\b/iu.test(tag)) {
      values.set(name, htmlAttribute(tag, "value") ?? "");
    }
  }
  for (const match of form.matchAll(
    /<select\b([^>]*)>([\s\S]*?)<\/select>/giu,
  )) {
    const name = htmlAttribute(`<select${match[1] ?? ""}>`, "name");
    if (name === null) {
      continue;
    }
    const selected = [...(match[2] ?? "").matchAll(/<option\b[^>]*>/giu)].find(
      (option) => /\sselected\s*=/iu.test(option[0]),
    );
    values.set(
      name,
      selected === undefined
        ? "__ANY__"
        : (htmlAttribute(selected[0], "value") ?? ""),
    );
  }
  return Result.ok(values);
};

// ---------------------------------------------------------------------------
// Detail page
// ---------------------------------------------------------------------------

const unitOf = (heading: string | null): string | null => {
  if (heading === null) {
    return null;
  }
  const match = UNIT_RE.exec(heading);
  return match ? (match[1] ?? match[2] ?? null) : null;
};

/**
 * Read an installed-capacity table. Its shape differs by licence type: a
 * heading row, a column heading row ("Elektrický", "Tepelný"), value rows per
 * source or output kind, and rows spanning every column ("Počet zdrojů",
 * "Vodní tok"). Rows are read by position, so a table with other columns
 * keeps them.
 */
export const parseCapacityTable = (table: HtmlTable): EruCapacityTable => {
  let heading: string | null = null;
  let columns: string[] = [];
  const rows: EruCapacityRow[] = [];
  const attributes: EruCapacityAttribute[] = [];
  for (const { cells } of rowsOf(table)) {
    const [first, ...rest] = cells;
    if (first === undefined) {
      continue;
    }
    if (rest.length === 0) {
      if (heading === null && columns.length === 0) {
        heading = first.text.length > 0 ? first.text : null;
      } else if (first.text.length > 0) {
        attributes.push({ label: first.text, value: "" });
      }
      continue;
    }
    if (columns.length === 0 && first.text.length === 0) {
      columns = rest.map(({ text }) => text);
      continue;
    }
    const label = first.text;
    const spansColumns =
      rest.length === 1 && columns.length > 1 && (rest[0]?.colspan ?? 1) > 1;
    const values = rest.map(({ text }) => text);
    const numeric = values.map((value) =>
      value.length === 0 ? null : parseRegisterNumber(value),
    );
    if (
      spansColumns ||
      values.some((value, index) => value.length > 0 && numeric[index] === null)
    ) {
      attributes.push({ label, value: values.join(" ").trim() });
      continue;
    }
    rows.push({ label, values: capacityValues(columns, numeric) });
  }
  return { heading, unit: unitOf(heading), rows, attributes };
};

const capacityValues = (
  columns: readonly string[],
  numeric: readonly (number | null)[],
): EruCapacityValue[] =>
  numeric.map((value, index) => ({ column: columns[index] ?? "", value }));

const CADASTRE_COLUMNS = {
  "Katastrální území": "area",
  "Kód katastru": "code",
  Obec: "municipality",
  Vymezení: "parcels",
} as const satisfies Record<string, keyof EruCadastreEntry>;

const isCadastreColumn = (
  label: string,
): label is keyof typeof CADASTRE_COLUMNS =>
  Object.hasOwn(CADASTRE_COLUMNS, label);

const cadastreKeyOf = (label: string): keyof EruCadastreEntry | null =>
  isCadastreColumn(label) ? CADASTRE_COLUMNS[label] : null;

const parseFacilityHeader = (
  table: HtmlTable,
): Result<Omit<EruFacility, "capacities">, EruMarkupProblem> => {
  const [identity, ...rest] = rowsOf(table);
  const divs = [...(identity?.cells[0]?.html ?? "").matchAll(DIV_RE)].map(
    (match) => match[1] ?? "",
  );
  const number = FACILITY_NUMBER_RE.exec(htmlText(divs[0] ?? ""))?.[1]?.trim();
  if (number === undefined || number.length === 0) {
    return Result.err("facility without its register number");
  }
  const name = divs.length >= 3 ? maskedToNull(htmlText(divs[1] ?? "")) : null;
  const addressHtml = divs.length >= 3 ? divs[2] : divs[1];
  const address =
    addressHtml === undefined
      ? null
      : parseAddressParts(htmlText(addressHtml).split(","));
  let keys: (keyof EruCadastreEntry | null)[] = [];
  const cadastre: EruCadastreEntry[] = [];
  for (const { cells } of rest) {
    if (cells.every(({ tag }) => tag === "th")) {
      keys = cells.map(({ text }) => cadastreKeyOf(text));
      continue;
    }
    if (keys.length === 0) {
      continue;
    }
    const columnKeys = keys;
    const valueOf = (key: keyof EruCadastreEntry): string | null => {
      const text = cells[columnKeys.indexOf(key)]?.text ?? "";
      return text.length > 0 ? text : null;
    };
    cadastre.push({
      area: valueOf("area"),
      code: valueOf("code"),
      municipality: valueOf("municipality"),
      parcels: valueOf("parcels"),
    });
  }
  return Result.ok({ number, name, address, cadastre });
};

const parseFacilities = (
  html: string,
): Result<EruFacility[], EruMarkupProblem> => {
  const facilities: EruFacility[] = [];
  for (const table of tablesOf(html)) {
    const classes = (htmlAttribute(table.openTag, "class") ?? "").split(/\s+/u);
    if (classes.includes("lic-tez-header-table")) {
      const header = parseFacilityHeader(table);
      if (header.isErr()) {
        return Result.err(header.error);
      }
      facilities.push({ ...header.value, capacities: null });
    } else if (classes.includes("lic-tez-data-table")) {
      const current = facilities.at(-1);
      const awaitingCapacities = current?.capacities === null;
      if (!awaitingCapacities) {
        return Result.err("facility capacities without their facility");
      }
      current.capacities = parseCapacityTable(table);
    }
  }
  return Result.ok(facilities);
};

// Only the register's dash mask reads as a withheld holder; a missing holder
// row or name is a page this adapter does not recognise.
const parseHolder = (
  html: string | undefined,
  addressHtml: string | undefined,
): Result<EruHolder, EruMarkupProblem> => {
  if (html === undefined) {
    return Result.err("detail page without its holder row");
  }
  const name = htmlText(H1_RE.exec(html)?.[1] ?? "");
  if (isMasked(name)) {
    return Result.ok({ status: "withheld" });
  }
  if (name.length === 0) {
    return Result.err("detail page without its holder name");
  }
  return Result.ok({
    status: "published",
    name,
    ico: ICO_RE.exec(htmlText(html))?.[1] ?? null,
    address:
      addressHtml === undefined
        ? null
        : parseAddressParts(linesOf(addressHtml)),
  });
};

/**
 * Read a licence detail page. The responsible representative (a natural
 * person) is deliberately not read. `expectedLicenceNumber` guards against a
 * page for another licence.
 */
export const parseLicenceDetail = (
  rawHtml: string,
  expectedLicenceNumber: string,
): Result<EruLicenceDetail, EruMarkupProblem> => {
  const html = stripComments(rawHtml);
  const header = tablesNamed(html, "lic-header-table").at(0);
  if (header === undefined) {
    return Result.err("detail page without its licence table");
  }
  const fields = new Map<string, string>();
  let holderAddress: string | undefined;
  let previousLabel: string | null = null;
  for (const { cells } of rowsOf(header)) {
    const label = cells.find(({ tag }) => tag === "th")?.text ?? "";
    const value = cells.find(({ tag }) => tag === "td")?.html;
    if (value === undefined) {
      continue;
    }
    // The holder's address row has an empty heading under the holder.
    if (label.length === 0 && previousLabel === "Držitel licence") {
      holderAddress = value;
    } else if (label.length > 0) {
      fields.set(label, value);
    }
    previousLabel = label.length > 0 ? label : previousLabel;
  }
  const licenceNumber = htmlText(fields.get("Číslo licence") ?? "");
  if (licenceNumber !== expectedLicenceNumber) {
    return Result.err(
      `detail page for licence "${pageExcerpt(licenceNumber)}" instead of ${expectedLicenceNumber}`,
    );
  }
  const code = licenceTypeCodeOf(licenceNumber);
  if (code === null) {
    return Result.err(`licence ${licenceNumber} of an unknown type`);
  }
  const startedOn = parseRegisterDate(
    htmlText(fields.get("Datum zahájení výkonu licencované činnosti") ?? ""),
  );
  if (startedOn.isErr()) {
    return Result.err(startedOn.error);
  }
  const authorisedOn = parseRegisterDate(
    htmlText(fields.get("Den vzniku oprávnění") ?? ""),
  );
  if (authorisedOn.isErr()) {
    return Result.err(authorisedOn.error);
  }
  const versionText = htmlText(fields.get("Verze licence") ?? "");
  const version =
    versionText.length === 0
      ? Result.ok(null)
      : capturedDigits(
          versionText,
          `licence version "${pageExcerpt(versionText)}"`,
        );
  if (version.isErr()) {
    return Result.err(version.error);
  }
  const facilities = parseFacilities(html);
  if (facilities.isErr()) {
    return Result.err(facilities.error);
  }
  const holder = parseHolder(fields.get("Držitel licence"), holderAddress);
  if (holder.isErr()) {
    return Result.err(holder.error);
  }
  const totals = tablesNamed(html, "lic-tez-total-table").at(0);
  return Result.ok({
    licenceNumber,
    type: { code, name: ERU_LICENCE_TYPES[code] },
    startedOn: startedOn.value,
    authorisedOn: authorisedOn.value,
    version: version.value,
    holder: holder.value,
    totals: totals === undefined ? null : parseCapacityTable(totals),
    facilities: facilities.value,
    dataUpdatedAt: parseDataUpdatedAt(html),
  });
};
