import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION,
  CONTACT_IMPORT_FIELDS,
  CONTACT_IMPORT_IGNORE_DESTINATION,
  CONTACT_IMPORT_ISSUE_CODE,
  CONTACT_IMPORT_LABELED_FIELDS,
  CONTACT_IMPORT_MAX_COLUMNS,
  CONTACT_IMPORT_MAX_ROWS,
  CONTACT_IMPORT_VOCABULARIES,
  CONTACT_IMPORT_WARNING_CODE,
  type ContactImportField,
  type ContactImportIssueCode,
  type ContactImportLabeledField,
  type ContactImportMapping,
  type ContactImportTargetField,
  type ContactImportTaxIdScheme,
  type ContactImportWarningCode,
  type ContactType,
  parseContactImportMapping,
} from "@stll/api-contract";
import { maxOf } from "@stll/collections";
import { isCountryCode } from "@stll/country-codes";
import {
  CSV_DELIMITERS,
  CSV_PARSE_STATUS,
  parseCSVWithMetadata,
} from "@stll/spreadsheet/csv";
import type { CSVDelimiter } from "@stll/spreadsheet/csv";
import { normalizeUnicode } from "@stll/text-normalize";

import type {
  ContactAddress,
  ContactCustomField,
  ContactEmail,
  ContactMetadata,
  ContactPhone,
} from "@/api/db/schema-validators";
import { classifyBrazilianTaxId } from "@/api/handlers/contacts/contact-import-receipt";
import { isValidDateOfBirth } from "@/api/handlers/contacts/person-details";
import { contactTaxIdentifiers } from "@/api/lib/billing/invoice-prefill.logic";
import type { DateOfBirth } from "@/api/lib/business-registries/date-of-birth";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const CONTACT_IMPORT_SAMPLE_LIMIT = 3;
const CONTACT_IMPORT_SAMPLE_LENGTH_LIMIT = 200;
const CONTACT_IMPORT_HEADER_LENGTH_LIMIT = 256;
const CONTACT_IMPORT_NOTES_LIMIT = 50_000;
const CONTACT_IMPORT_TAG_LENGTH_LIMIT = 256;
const CONTACT_IMPORT_TAGS_LIMIT = 50;
const CONTACT_IMPORT_TAGS_CELL_LIMIT = 13_000;

// Mirror `contactCustomFieldSchema` / `contactMetadataSchema`, so a row this
// module previews as valid also passes the commit handler's body schema. The
// contact-import-file test asserts these against the schemas themselves.
const CONTACT_IMPORT_CUSTOM_FIELD_ID_LIMIT = 64;
const CONTACT_IMPORT_CUSTOM_FIELD_LABEL_LIMIT = 128;
const CONTACT_IMPORT_CUSTOM_FIELD_VALUE_LIMIT = 2000;
const CONTACT_IMPORT_CUSTOM_FIELDS_LIMIT = 50;

/**
 * How the uploaded document was read, as reported back to the mapping UI.
 * `labeled` is not a delimiter: it is the `Label: value` block format, whose
 * distinct labels become the column set.
 */
const CONTACT_IMPORT_LABELED_SOURCE = "labeled" as const;

const CONTACT_IMPORT_DELIMITER_TYPE = {
  ",": "comma",
  ";": "semicolon",
  "\t": "tab",
} as const satisfies Record<CSVDelimiter, string>;

type ContactImportDelimiter =
  | (typeof CONTACT_IMPORT_DELIMITER_TYPE)[CSVDelimiter]
  | typeof CONTACT_IMPORT_LABELED_SOURCE;

export type ContactImportIssue = {
  code: ContactImportIssueCode;
  duplicateOfRowNumber?: number | undefined;
  field: ContactImportField | null;
  rowNumber: number;
};

export type ContactImportCandidate = {
  type: ContactType;
  displayName: string;
  prefix?: string | undefined;
  firstName?: string | undefined;
  middleName?: string | undefined;
  lastName?: string | undefined;
  suffix?: string | undefined;
  organizationName?: string | undefined;
  notes?: string | undefined;
  emails?: ContactEmail[] | undefined;
  phones?: ContactPhone[] | undefined;
  addresses?: ContactAddress[] | undefined;
  tags?: string[] | undefined;
  registrationNumber?: string | undefined;
  taxId?: string | undefined;
  dateOfBirth?: DateOfBirth | undefined;
  nationalityCodes?: string[] | undefined;
  metadata?: ContactMetadata | undefined;
};

export type ContactImportPreviewRow = {
  contact: ContactImportCandidate;
  issues: ContactImportIssue[];
  rowNumber: number;
  warnings: ContactImportWarning[];
};

type ContactImportWarning = {
  code: ContactImportWarningCode;
  column?: string | undefined;
  duplicateOfRowNumber?: number | undefined;
  rowNumber: number;
};

/** The mapping travels as a JSON string in the multipart body. */
export const parseContactImportMappingText = (
  text: string,
): Result<ContactImportMapping, HandlerError> => {
  const parsed = Result.try((): unknown => JSON.parse(text));
  if (Result.isError(parsed)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid contact import mapping",
      }),
    );
  }
  const mapping = parseContactImportMapping(parsed.value);
  if (!mapping.success) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid contact import mapping",
      }),
    );
  }
  return Result.ok(mapping.mapping);
};

type ContactImportDocument = {
  source:
    | { kind: "delimited"; delimiter: CSVDelimiter }
    | { kind: typeof CONTACT_IMPORT_LABELED_SOURCE };
  headers: string[];
  rows: string[][];
  rowNumbers: number[];
  skippedBlankRowCount: number;
};

const emailSchema = v.pipe(v.string(), v.email(), v.maxLength(320));

const normalizeToken = (value: string): string =>
  normalizeUnicode(value, "NFD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");

const CONTACT_IMPORT_HEADER_VOCABULARIES = {
  en: {
    type: ["type", "kind", "contact type"],
    display_name: ["displayname", "fullname", "name", "contact name"],
    prefix: ["prefix", "title", "salutation", "titul"],
    first_name: ["first name", "given name", "forename"],
    middle_name: ["middlename", "secondname"],
    last_name: ["last name", "surname", "family name"],
    suffix: ["suffix", "namesuffix"],
    organization_name: [
      "organizationname",
      "organisationname",
      "company",
      "companyname",
      "firm",
    ],
    primary_email: ["email", "emailaddress", "primaryemail", "mail"],
    primary_phone: ["phone", "phonenumber", "telephone", "mobile"],
    address_line_1: ["address", "addressline1", "street"],
    address_line_2: ["addressline2", "street2"],
    city: ["city", "town"],
    state: ["state", "province", "region"],
    postal_code: ["postal code", "postcode", "zip code", "zip"],
    country: ["country", "country name"],
    notes: ["notes", "note", "comment"],
    tags: ["tags", "labels", "categories"],
    registration_number: ["registrationnumber", "companynumber", "businessid"],
    tax_id: ["tax id", "vat id", "vat number", "cpf", "cnpj", "cpf/cnpj"],
    date_of_birth: ["date of birth", "birth date", "dob"],
    nationality_codes: ["nationality codes", "nationalities"],
  },
  cs: {
    type: ["Typ", "Druh"],
    display_name: ["Celé jméno", "Název"],
    first_name: ["Jméno"],
    last_name: ["Příjmení"],
    organization_name: [
      "Organizace",
      "Název organizace",
      "Společnost",
      "Firma",
    ],
    primary_email: ["E-mail", "E-mailová adresa"],
    primary_phone: ["Telefon", "Telefonní číslo", "Mobil"],
    address_line_1: ["Adresa", "Ulice"],
    city: ["Město", "Obec"],
    state: ["Kraj"],
    postal_code: ["PSČ"],
    country: ["Země", "Stát"],
    notes: ["Poznámka"],
    tags: ["Štítky"],
    registration_number: ["IČO"],
    tax_id: ["DIČ"],
  },
  sk: {
    type: ["Typ", "Druh"],
    display_name: ["Celé meno", "Názov"],
    first_name: ["Meno"],
    last_name: ["Priezvisko"],
    organization_name: [
      "Organizácia",
      "Názov organizácie",
      "Spoločnosť",
      "Firma",
    ],
    primary_email: ["E-mail", "E-mailová adresa"],
    primary_phone: ["Telefón", "Telefónne číslo", "Mobil"],
    address_line_1: ["Adresa", "Ulica"],
    city: ["Mesto", "Obec"],
    state: ["Kraj"],
    postal_code: ["PSČ"],
    country: ["Krajina", "Štát"],
    notes: ["Poznámka"],
    tags: ["Štítky"],
    registration_number: ["IČO"],
    tax_id: ["DIČ"],
  },
  de: {
    display_name: ["Anzeigename", "Vollständiger Name"],
    first_name: ["Vorname"],
    last_name: ["Nachname", "Familienname"],
    organization_name: ["Organisation", "Unternehmen", "Firma"],
    primary_email: ["E-Mail", "E-Mail-Adresse"],
    primary_phone: ["Telefon", "Telefonnummer", "Mobiltelefon"],
    address_line_1: ["Adresse", "Straße"],
    city: ["Stadt", "Ort"],
    state: ["Bundesland"],
    postal_code: ["Postleitzahl", "PLZ"],
    country: ["Land"],
    notes: ["Notizen"],
    tax_id: ["Steuernummer", "USt-IdNr."],
  },
  pl: {
    display_name: ["Nazwa wyświetlana", "Pełna nazwa"],
    first_name: ["Imię"],
    last_name: ["Nazwisko"],
    organization_name: ["Organizacja", "Nazwa organizacji", "Firma"],
    primary_email: ["E-mail", "Adres e-mail"],
    primary_phone: ["Telefon", "Numer telefonu", "Komórka"],
    address_line_1: ["Adres", "Ulica"],
    city: ["Miasto", "Miejscowość"],
    state: ["Województwo"],
    postal_code: ["Kod pocztowy"],
    country: ["Państwo"],
    notes: ["Notatki", "Uwagi"],
    tax_id: ["NIP"],
    registration_number: ["REGON"],
  },
  pt: {
    display_name: ["Nome"],
    address_line_1: ["Endereço"],
  },
} as const satisfies Record<
  string,
  Partial<Record<ContactImportField, readonly string[]>>
>;

/** Every (field, alias) pair the vocabularies declare, field by field. */
const collectHeaderAliases = (
  vocabularies: readonly Partial<
    Record<ContactImportField, readonly string[]>
  >[],
) => {
  const aliases: { field: ContactImportField; alias: string }[] = [];
  for (const field of CONTACT_IMPORT_FIELDS) {
    for (const vocabulary of vocabularies) {
      const labels = vocabulary[field];
      if (labels === undefined) {
        continue;
      }
      for (const alias of labels) {
        aliases.push({ field, alias });
      }
    }
  }
  return aliases;
};

const headerAliases = collectHeaderAliases(
  Object.values(CONTACT_IMPORT_HEADER_VOCABULARIES),
);

export const assertContactImportHeaderAliases = (
  vocabularies: readonly Partial<
    Record<ContactImportField, readonly string[]>
  >[],
): void => {
  const destinationByToken = new Map<string, ContactImportField>();
  for (const field of CONTACT_IMPORT_FIELDS) {
    destinationByToken.set(normalizeToken(field), field);
  }
  for (const { field, alias } of collectHeaderAliases(vocabularies)) {
    const token = normalizeToken(alias);
    const previous = destinationByToken.get(token);
    if (previous !== undefined && previous !== field) {
      panic("Contact import header aliases must map to one field");
    }
    destinationByToken.set(token, field);
  }
};

assertContactImportHeaderAliases(
  Object.values(CONTACT_IMPORT_HEADER_VOCABULARIES),
);

/**
 * What a column header can suggest. `ignore` is absent on purpose: it is the
 * fallback for a header nothing recognizes, never something an alias declares.
 */
export type ContactImportSuggestedTarget =
  ContactImportField | typeof CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION;

/**
 * Where each label of a `Label: value` vocabulary lands. The five identity
 * labels a Brazilian procuração carries (RG, nationality, marital status,
 * civil union, occupation) retain their raw text as custom fields. In
 * particular, free-text nationality cannot be safely inferred as ISO codes.
 */
const LABELED_FIELD_DESTINATION = {
  display_name: "display_name",
  tax_id: "tax_id",
  identity_document: CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION,
  nationality: CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION,
  marital_status: CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION,
  civil_union: CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION,
  occupation: CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION,
  primary_email: "primary_email",
  address_line_1: "address_line_1",
} as const satisfies Record<
  ContactImportLabeledField,
  ContactImportSuggestedTarget
>;

const BRAZILIAN_VOCABULARY_ID = "BR:pt-BR";

const BRAZILIAN_TAX_ID_TOKENS = new Set(
  CONTACT_IMPORT_VOCABULARIES[BRAZILIAN_VOCABULARY_ID].fields.tax_id.labels.map(
    normalizeToken,
  ),
);

// Each field's own name is seeded first, so the export's header row (exactly
// `CONTACT_IMPORT_FIELDS`) maps back to itself whatever the aliases list.
const TARGET_FOR_ALIAS = new Map<string, ContactImportSuggestedTarget>(
  CONTACT_IMPORT_FIELDS.map((field) => [normalizeToken(field), field]),
);
for (const { field, alias } of headerAliases) {
  const token = normalizeToken(alias);
  const previous = TARGET_FOR_ALIAS.get(token);
  if (previous !== undefined && previous !== field) {
    panic("Contact import header aliases must map to one field");
  }
  TARGET_FOR_ALIAS.set(token, field);
}
// Vocabulary labels are the source of truth for the labeled-text format; the
// loop above already covers the ones that reach a first-class field, so this
// only adds destinations `FIELD_ALIASES` cannot express (custom fields).
for (const vocabulary of Object.values(CONTACT_IMPORT_VOCABULARIES)) {
  for (const labeledField of CONTACT_IMPORT_LABELED_FIELDS) {
    for (const label of vocabulary.fields[labeledField].labels) {
      const token = normalizeToken(label);
      const destination = LABELED_FIELD_DESTINATION[labeledField];
      const previous = TARGET_FOR_ALIAS.get(token);
      if (previous !== undefined && previous !== destination) {
        panic("Contact import header aliases must map to one field");
      }
      TARGET_FOR_ALIAS.set(token, destination);
    }
  }
}

/** The destination inspection suggests for a column header, if any. */
export const suggestedTargetForHeader = (
  header: string,
): ContactImportSuggestedTarget | undefined =>
  TARGET_FOR_ALIAS.get(normalizeToken(header));

const delimiterScore = (rows: readonly string[][]): number => {
  const first = rows.at(0);
  if (!first) {
    return 0;
  }
  const width = first.length;
  const consistentRows = rows.filter((row) => row.length === width).length;
  return width * 10_000 + consistentRows;
};

// A `Label: value` line: the label carries no delimiter character, so a real
// CSV/TSV record can never be mistaken for one.
const LABELED_LINE_RE = /^[^:\t,;]{1,64}:/u;
const LABELED_REPEAT_SEPARATOR = "; ";

const splitLines = (text: string): string[] =>
  text.replaceAll("\r\n", "\n").split("\n");

/** Blocks of non-blank lines, separated by one or more blank lines. */
const splitLabeledBlocks = (text: string): string[][] => {
  const blocks: string[][] = [];
  let block: string[] = [];

  for (const rawLine of splitLines(text)) {
    const line = rawLine.trim();
    if (line.length > 0) {
      block.push(line);
      continue;
    }
    if (block.length > 0) {
      blocks.push(block);
      block = [];
    }
  }

  if (block.length > 0) {
    blocks.push(block);
  }
  return blocks;
};

type LabeledDocumentShape = {
  everyLineIsLabeled: boolean;
  hasBlockSeparator: boolean;
};

const labeledDocumentShape = (text: string): LabeledDocumentShape => {
  const lines = splitLines(text).map((line) => line.trim());
  const nonBlank = lines.filter((line) => line.length > 0);
  return {
    everyLineIsLabeled:
      nonBlank.length > 0 &&
      nonBlank.every((line) => LABELED_LINE_RE.test(line)),
    hasBlockSeparator: splitLabeledBlocks(text).length > 1,
  };
};

const parseLabeledDocument = (text: string): ContactImportDocument => {
  const blocks = splitLabeledBlocks(text).map((lines) =>
    lines.flatMap((line) => {
      const colonIndex = line.indexOf(":");
      if (colonIndex === -1) {
        return [];
      }
      const label = line.slice(0, colonIndex).trim();
      return [
        {
          label,
          token: normalizeToken(label),
          value: line.slice(colonIndex + 1).trim(),
        },
      ];
    }),
  );

  // Labels that alias the same first-class field (a person block's `CPF`
  // and a company block's `CNPJ`) share one column, keyed by the field, so
  // the mapping step sees a single tax-id column instead of two half-empty
  // ones. Custom-field and unknown labels stay keyed by their own token.
  const columnKey = (token: string): string => {
    const target = TARGET_FOR_ALIAS.get(token);
    return target === undefined ||
      target === CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION
      ? `label:${token}`
      : `field:${target}`;
  };

  const headers: string[] = [];
  const headerIndexes = new Map<string, number>();
  for (const block of blocks) {
    for (const { label, token } of block) {
      const key = columnKey(token);
      if (!headerIndexes.has(key)) {
        headerIndexes.set(key, headers.length);
        headers.push(label);
      }
    }
  }

  // A label repeated inside one block (two `E-mail:` lines) keeps every
  // value, joined so the reviewer sees both; for a single-valued field the
  // validator then reports the combined value instead of a value vanishing.
  const rows = blocks.map((block) => {
    const row = Array.from({ length: headers.length }, () => "");
    for (const { token, value } of block) {
      const index = headerIndexes.get(columnKey(token));
      if (index === undefined) {
        continue;
      }
      const existing = row[index];
      row[index] =
        existing && value
          ? `${existing}${LABELED_REPEAT_SEPARATOR}${value}`
          : existing || value;
    }
    return row;
  });

  return {
    source: { kind: CONTACT_IMPORT_LABELED_SOURCE },
    headers,
    rows,
    rowNumbers: rows.map((_, index) => index + 1),
    skippedBlankRowCount: 0,
  };
};

const boundedDocument = (
  document: ContactImportDocument,
): Result<ContactImportDocument, HandlerError> => {
  if (document.rows.length > CONTACT_IMPORT_MAX_ROWS) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Too many contacts. Maximum ${CONTACT_IMPORT_MAX_ROWS} per import.`,
      }),
    );
  }
  if (document.headers.length > CONTACT_IMPORT_MAX_COLUMNS) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Too many columns. Maximum ${CONTACT_IMPORT_MAX_COLUMNS}.`,
      }),
    );
  }
  if (
    document.headers.some(
      (header) => header.length > CONTACT_IMPORT_HEADER_LENGTH_LIMIT,
    )
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `A column name is too long. Maximum ${CONTACT_IMPORT_HEADER_LENGTH_LIMIT} characters.`,
      }),
    );
  }
  return Result.ok(document);
};

export const parseContactImportDocument = (
  text: string,
): Result<ContactImportDocument, HandlerError> => {
  if (text.includes("\0")) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid contact import file" }),
    );
  }

  const normalizedText = text.replace(/^\uFEFF/u, "");
  const candidates: {
    delimiter: CSVDelimiter;
    rows: string[][];
    rowNumbers: number[];
    skippedBlankRowCount: number;
    score: number;
    status:
      | typeof CSV_PARSE_STATUS.SUCCESS
      | typeof CSV_PARSE_STATUS.ROW_LIMIT_EXCEEDED;
  }[] = [];
  for (const delimiter of CSV_DELIMITERS) {
    const parsed = parseCSVWithMetadata(normalizedText, {
      delimiter,
      maxRows: CONTACT_IMPORT_MAX_ROWS + 1,
    });
    if (parsed.status === CSV_PARSE_STATUS.INVALID) {
      continue;
    }
    candidates.push({
      delimiter,
      rows: parsed.rows,
      rowNumbers: parsed.rowNumbers,
      skippedBlankRowCount: parsed.skippedBlankRowCount,
      score: delimiterScore(parsed.rows),
      status: parsed.status,
    });
  }

  // A tabular reading only wins when some delimiter yields a real table: at
  // least two columns, held by every record. Otherwise a `Label: value` file
  // (whose lines carry no delimiter) would parse as a one-column CSV.
  const hasTabularReading = candidates.some(({ rows }) => {
    const first = rows.at(0);
    return (
      first !== undefined &&
      first.length > 1 &&
      rows.every((row) => row.length === first.length)
    );
  });
  const { everyLineIsLabeled, hasBlockSeparator } =
    labeledDocumentShape(normalizedText);
  if (everyLineIsLabeled && (hasBlockSeparator || !hasTabularReading)) {
    return boundedDocument(parseLabeledDocument(normalizedText));
  }

  const bestScore = maxOf(candidates.map(({ score }) => score));
  const bestCandidates = candidates.filter(({ score }) => score === bestScore);
  const selected = bestCandidates.at(0);

  const firstRow = selected?.rows.at(0);
  if (!selected || !firstRow) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid or empty contact import file",
      }),
    );
  }
  if (bestCandidates.length > 1 && firstRow.length > 1) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Ambiguous contact import delimiter",
      }),
    );
  }
  if (selected.status === CSV_PARSE_STATUS.ROW_LIMIT_EXCEEDED) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Too many contacts. Maximum ${CONTACT_IMPORT_MAX_ROWS} per import.`,
      }),
    );
  }

  // The parser keeps whitespace as data; for contacts a record of only
  // whitespace carries nothing to import, so it counts as a blank row.
  const dataRows = selected.rows.slice(1);
  const dataRowNumbers = selected.rowNumbers.slice(1);
  const keep = dataRows.map((row) =>
    row.some((value) => value.trim().length > 0),
  );
  return boundedDocument({
    source: { kind: "delimited", delimiter: selected.delimiter },
    headers: firstRow.map((header, index) =>
      (index === 0 ? header.replace(/^\uFEFF/u, "") : header).trim(),
    ),
    rows: dataRows.filter((_, index) => keep[index] === true),
    rowNumbers: dataRowNumbers.filter((_, index) => keep[index] === true),
    skippedBlankRowCount:
      selected.skippedBlankRowCount + keep.filter((kept) => !kept).length,
  });
};

export const inspectContactImportDocument = ({
  source,
  headers,
  rows,
  skippedBlankRowCount,
}: ContactImportDocument) => {
  const assigned = new Set<ContactImportField>();
  const columns = headers.map((name, sourceIndex) => {
    const suggested = suggestedTargetForHeader(name);
    const targetField = ((): ContactImportTargetField => {
      if (suggested === undefined) {
        return CONTACT_IMPORT_IGNORE_DESTINATION;
      }
      if (suggested === CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION) {
        return suggested;
      }
      return assigned.has(suggested)
        ? CONTACT_IMPORT_IGNORE_DESTINATION
        : suggested;
    })();
    if (
      targetField !== CONTACT_IMPORT_IGNORE_DESTINATION &&
      targetField !== CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION
    ) {
      assigned.add(targetField);
    }

    const samples: string[] = [];
    for (const row of rows) {
      const sample = row.at(sourceIndex)?.trim();
      const samplePreview = sample?.slice(
        0,
        CONTACT_IMPORT_SAMPLE_LENGTH_LIMIT,
      );
      if (samplePreview && !samples.includes(samplePreview)) {
        samples.push(samplePreview);
      }
      if (samples.length === CONTACT_IMPORT_SAMPLE_LIMIT) {
        break;
      }
    }

    return { name, samples, sourceIndex, targetField };
  });

  const hasOrganizationName = columns.some(
    ({ targetField }) => targetField === "organization_name",
  );
  const hasPersonalName = columns.some(
    ({ targetField }) =>
      targetField === "first_name" || targetField === "last_name",
  );
  const hasBrazilianTaxId = headers.some((name) =>
    BRAZILIAN_TAX_ID_TOKENS.has(normalizeToken(name)),
  );

  return {
    columns,
    defaultType:
      hasOrganizationName && !hasPersonalName ? "organization" : "person",
    delimiter: (source.kind === CONTACT_IMPORT_LABELED_SOURCE
      ? CONTACT_IMPORT_LABELED_SOURCE
      : CONTACT_IMPORT_DELIMITER_TYPE[
          source.delimiter
        ]) satisfies ContactImportDelimiter,
    generateDisplayName: !assigned.has("display_name"),
    rowCount: rows.length,
    skippedBlankRowCount,
    taxIdScheme: hasBrazilianTaxId ? "br_cpf_cnpj" : "none",
  } as const;
};

const valueOrUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed || undefined;
};

const parseImportDateOfBirth = (value: string): DateOfBirth | null => {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/u.exec(value);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  if (year < 1000) {
    return null;
  }
  if (match[2] === undefined) {
    return { precision: "year", year };
  }
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    return null;
  }
  if (match[3] === undefined) {
    return { precision: "month", year, month };
  }
  const dateOfBirth = {
    precision: "day",
    year,
    month,
    day: Number(match[3]),
  } as const;
  return dateOfBirth.day >= 1 && isValidDateOfBirth(dateOfBirth)
    ? dateOfBirth
    : null;
};

const parseImportNationalityCodes = (value: string): string[] | null => {
  const parsed = Result.try((): unknown => JSON.parse(value));
  return !Result.isError(parsed) &&
    Array.isArray(parsed.value) &&
    parsed.value.every(isCountryCode) &&
    new Set(parsed.value).size === parsed.value.length
    ? parsed.value
    : null;
};

const typeFromValue = (value: string | undefined): ContactType | undefined => {
  const token = normalizeToken(value ?? "");
  if (
    ["person", "individual", "privateperson", "osoba", "fyzickaosoba"].includes(
      token,
    )
  ) {
    return "person";
  }
  if (
    [
      "organization",
      "organisation",
      "company",
      "business",
      "firm",
      "firma",
      "spolecnost",
      "pravnickaosoba",
    ].includes(token)
  ) {
    return "organization";
  }
  return undefined;
};

const tagsFromValue = (
  value: string | undefined,
): { tags: string[] | undefined; invalid: boolean } => {
  const trimmed = value?.trim();
  if (!trimmed) {
    return { tags: undefined, invalid: false };
  }

  const parsed = Result.try((): unknown => JSON.parse(trimmed));
  if (!Result.isError(parsed) && Array.isArray(parsed.value)) {
    if (!parsed.value.every((item) => typeof item === "string")) {
      return { tags: undefined, invalid: true };
    }
    const tags = parsed.value.flatMap((item) =>
      item.trim() ? [item.trim()] : [],
    );
    return { tags, invalid: false };
  }

  return {
    tags: trimmed
      .split(/[;|]/u)
      .map((tag) => tag.trim())
      .filter(Boolean),
    invalid: false,
  };
};

const FIELD_MAX_LENGTH = {
  type: 64,
  display_name: 512,
  prefix: 32,
  first_name: 256,
  middle_name: 256,
  last_name: 256,
  suffix: 32,
  organization_name: 512,
  primary_email: 320,
  primary_phone: 32,
  address_line_1: 512,
  address_line_2: 512,
  city: 256,
  state: 256,
  postal_code: 32,
  country: 128,
  notes: CONTACT_IMPORT_NOTES_LIMIT,
  tags: CONTACT_IMPORT_TAGS_CELL_LIMIT,
  registration_number: 64,
  tax_id: 64,
  date_of_birth: 10,
  nationality_codes: CONTACT_IMPORT_TAGS_CELL_LIMIT,
} as const satisfies Record<ContactImportField, number>;

/**
 * The candidate's own string for each field whose bound can be measured on a
 * built contact. `type` and `tags` are absent on purpose: their bound applies
 * to the source cell (a free-text type word, a serialized tag list), which no
 * candidate carries, so `previewContactImport` measures those two itself.
 */
const CANDIDATE_FIELD_VALUE = {
  display_name: ({ displayName }) => displayName,
  prefix: ({ prefix }) => prefix,
  first_name: ({ firstName }) => firstName,
  middle_name: ({ middleName }) => middleName,
  last_name: ({ lastName }) => lastName,
  suffix: ({ suffix }) => suffix,
  organization_name: ({ organizationName }) => organizationName,
  primary_email: ({ emails }) => emails?.at(0)?.address,
  primary_phone: ({ phones }) => phones?.at(0)?.number,
  address_line_1: ({ addresses }) => addresses?.at(0)?.line1,
  address_line_2: ({ addresses }) => addresses?.at(0)?.line2,
  city: ({ addresses }) => addresses?.at(0)?.city,
  state: ({ addresses }) => addresses?.at(0)?.state,
  postal_code: ({ addresses }) => addresses?.at(0)?.postalCode,
  country: ({ addresses }) => addresses?.at(0)?.country,
  notes: ({ notes }) => notes,
  registration_number: ({ registrationNumber }) => registrationNumber,
  tax_id: ({ taxId }) => taxId,
} as const satisfies Record<
  Exclude<
    ContactImportField,
    "tags" | "type" | "date_of_birth" | "nationality_codes"
  >,
  (candidate: ContactImportCandidate) => string | undefined
>;

type MeasurableImportField = keyof typeof CANDIDATE_FIELD_VALUE;

const isMeasurableImportField = (
  field: ContactImportField,
): field is MeasurableImportField => field in CANDIDATE_FIELD_VALUE;

const MEASURABLE_IMPORT_FIELDS = CONTACT_IMPORT_FIELDS.filter(
  isMeasurableImportField,
);

/** The fields whose bound only the source cell can carry; see above. */
const SOURCE_CELL_ONLY_FIELDS = CONTACT_IMPORT_FIELDS.filter(
  (field) => !isMeasurableImportField(field),
);

export type ContactImportValidation = {
  contact: ContactImportCandidate;
  issues: ContactImportIssue[];
};

/**
 * Every content-level check a contact must pass before it may be committed,
 * over the built candidate rather than a source row: the same rules apply to
 * a mapped CSV row, an AI-extracted contact, and a row the reviewer edited by
 * hand. Never mutates its input; under `br_cpf_cnpj` the returned contact
 * carries the tax id's bare digits.
 */
export const validateContactImportCandidate = ({
  candidate,
  taxIdScheme,
  rowNumber,
}: {
  candidate: ContactImportCandidate;
  taxIdScheme: ContactImportTaxIdScheme;
  rowNumber: number;
}): ContactImportValidation => {
  const issues: ContactImportIssue[] = [];
  const report = (
    code: ContactImportIssueCode,
    field: ContactImportField | null,
  ) => {
    issues.push({ code, field, rowNumber });
  };

  for (const field of MEASURABLE_IMPORT_FIELDS) {
    const value = CANDIDATE_FIELD_VALUE[field](candidate);
    if (value && value.length > FIELD_MAX_LENGTH[field]) {
      report(CONTACT_IMPORT_ISSUE_CODE.TOO_LONG, field);
    }
  }

  if (!candidate.displayName) {
    report(CONTACT_IMPORT_ISSUE_CODE.DISPLAY_NAME_REQUIRED, "display_name");
  }
  if (
    candidate.dateOfBirth &&
    (candidate.type !== "person" || !isValidDateOfBirth(candidate.dateOfBirth))
  ) {
    report(CONTACT_IMPORT_ISSUE_CODE.INVALID_DATE_OF_BIRTH, "date_of_birth");
  }
  if (
    candidate.nationalityCodes &&
    (candidate.type !== "person" ||
      !candidate.nationalityCodes.every(isCountryCode) ||
      new Set(candidate.nationalityCodes).size !==
        candidate.nationalityCodes.length)
  ) {
    report(
      CONTACT_IMPORT_ISSUE_CODE.INVALID_NATIONALITY_CODES,
      "nationality_codes",
    );
  }

  if (candidate.emails?.some(({ address }) => !v.is(emailSchema, address))) {
    report(CONTACT_IMPORT_ISSUE_CODE.INVALID_EMAIL, "primary_email");
  }
  if (
    candidate.phones?.some(
      ({ number }) => number.length > FIELD_MAX_LENGTH.primary_phone,
    )
  ) {
    report(CONTACT_IMPORT_ISSUE_CODE.INVALID_PHONE, "primary_phone");
  }
  if (candidate.addresses?.some(({ line1 }) => !line1.trim())) {
    report(CONTACT_IMPORT_ISSUE_CODE.ADDRESS_LINE_REQUIRED, "address_line_1");
  }

  const { tags } = candidate;
  if (
    tags &&
    (tags.length > CONTACT_IMPORT_TAGS_LIMIT ||
      tags.some((tag) => tag.length > CONTACT_IMPORT_TAG_LENGTH_LIMIT))
  ) {
    report(CONTACT_IMPORT_ISSUE_CODE.TOO_MANY_TAGS, "tags");
  }

  const customFields = candidate.metadata?.customFields;
  if (customFields) {
    if (customFields.length > CONTACT_IMPORT_CUSTOM_FIELDS_LIMIT) {
      report(CONTACT_IMPORT_ISSUE_CODE.TOO_MANY_CUSTOM_FIELDS, null);
    }
    if (
      customFields.some(
        ({ label, value }) =>
          label.length > CONTACT_IMPORT_CUSTOM_FIELD_LABEL_LIMIT ||
          value.length > CONTACT_IMPORT_CUSTOM_FIELD_VALUE_LIMIT,
      )
    ) {
      report(CONTACT_IMPORT_ISSUE_CODE.TOO_LONG, null);
    }
  }

  if (taxIdScheme === "none") {
    return { contact: candidate, issues };
  }
  // Under a checksum scheme the tax id is the row's identity: a row without
  // one cannot be deduplicated or committed, so it is an issue here rather
  // than a surprise skip at commit time.
  if (!candidate.taxId) {
    report(CONTACT_IMPORT_ISSUE_CODE.TAX_ID_REQUIRED, "tax_id");
    return { contact: candidate, issues };
  }
  const classified = classifyBrazilianTaxId(candidate.taxId);
  if (!classified) {
    report(CONTACT_IMPORT_ISSUE_CODE.INVALID_TAX_ID, "tax_id");
    return { contact: candidate, issues };
  }
  if (classified.type !== candidate.type) {
    report(CONTACT_IMPORT_ISSUE_CODE.INVALID_TAX_ID, "tax_id");
  }
  return { contact: { ...candidate, taxId: classified.digits }, issues };
};

type DuplicateEvidence =
  | "email"
  | "registrationId"
  | "taxId"
  | "contactId"
  | "nameAndBirthDate"
  | "nameAndPhone";

type InFileDuplicateDecision<Row> =
  | { kind: "duplicate"; of: Row; by: DuplicateEvidence }
  | { kind: "possibleDuplicate"; of: Row; by: "nameOnly" }
  | { kind: "distinct" };

// Structured parts are the name only when they are complete (first and last);
// a partial set ("John") would make different people look alike, so the full
// display name decides then.
const normalizedName = (candidate: ContactImportCandidate): string =>
  normalizeToken(
    candidate.firstName && candidate.lastName
      ? [candidate.firstName, candidate.middleName, candidate.lastName]
          .filter(Boolean)
          .join(" ")
      : candidate.displayName,
  );

const normalizedValue = (value: string | undefined): string | undefined => {
  const normalized = normalizeToken(value ?? "");
  return normalized || undefined;
};

const conflicting = (left: string | undefined, right: string | undefined) =>
  Boolean(left && right && left !== right);

// Every entry counts as identity evidence, not only the first one listed.
const emailSet = (contact: ContactImportCandidate): ReadonlySet<string> =>
  new Set(
    contact.emails
      ?.map(({ address }) => address.trim().toLocaleLowerCase())
      .filter((address) => address !== ""),
  );

const phoneSet = (contact: ContactImportCandidate): ReadonlySet<string> =>
  new Set(
    contact.phones?.flatMap(({ number }) => {
      const normalized = normalizedValue(number);
      return normalized === undefined ? [] : [normalized];
    }),
  );

const shares = (left: ReadonlySet<string>, right: ReadonlySet<string>) => {
  for (const value of left) {
    if (right.has(value)) {
      return true;
    }
  }
  return false;
};

type PreparedRowEvidence<Row extends ContactImportPreviewRow> = {
  row: Row;
  emails: ReadonlySet<string>;
  registration: string | undefined;
  taxId: string | undefined;
  birthDate: string | undefined;
  name: string | undefined;
  phones: ReadonlySet<string>;
  hasIdentifier: boolean;
};

const prepareRowEvidence = <Row extends ContactImportPreviewRow>(
  row: Row,
): PreparedRowEvidence<Row> => {
  const contact = row.contact;
  const emails = emailSet(contact);
  const registration = normalizedValue(contact.registrationNumber);
  const taxId = normalizedValue(contact.taxId);
  const birthDate = contact.dateOfBirth
    ? JSON.stringify(contact.dateOfBirth)
    : undefined;
  const name = normalizedName(contact);
  const phones = phoneSet(contact);
  const hasIdentifier = Boolean(
    emails.size > 0 || registration || taxId || birthDate || phones.size > 0,
  );
  return {
    row,
    emails,
    registration,
    taxId,
    birthDate,
    name,
    phones,
    hasIdentifier,
  };
};

const decidePreparedInFileDuplicate = <Row extends ContactImportPreviewRow>(
  earlier: PreparedRowEvidence<Row>,
  later: PreparedRowEvidence<ContactImportPreviewRow>,
): InFileDuplicateDecision<Row> => {
  const sharedEmail = shares(earlier.emails, later.emails);
  const conflictingEmails =
    earlier.emails.size > 0 && later.emails.size > 0 && !sharedEmail;

  if (
    conflictingEmails ||
    conflicting(earlier.registration, later.registration) ||
    conflicting(earlier.taxId, later.taxId) ||
    conflicting(earlier.birthDate, later.birthDate)
  ) {
    return { kind: "distinct" };
  }
  if (sharedEmail) {
    return { kind: "duplicate", of: earlier.row, by: "email" };
  }
  if (earlier.registration && earlier.registration === later.registration) {
    return { kind: "duplicate", of: earlier.row, by: "registrationId" };
  }
  if (earlier.taxId && earlier.taxId === later.taxId) {
    return { kind: "duplicate", of: earlier.row, by: "taxId" };
  }
  if (!earlier.name || earlier.name !== later.name) {
    return { kind: "distinct" };
  }
  if (earlier.birthDate && earlier.birthDate === later.birthDate) {
    return { kind: "duplicate", of: earlier.row, by: "nameAndBirthDate" };
  }
  if (shares(earlier.phones, later.phones)) {
    return { kind: "duplicate", of: earlier.row, by: "nameAndPhone" };
  }
  return earlier.hasIdentifier || later.hasIdentifier
    ? { kind: "distinct" }
    : { kind: "possibleDuplicate", of: earlier.row, by: "nameOnly" };
};

/** The sole owner of the evidence grade used for in-file duplicate review. */
export const decideInFileDuplicate = <Row extends ContactImportPreviewRow>(
  earlier: Row,
  later: ContactImportPreviewRow,
): InFileDuplicateDecision<Row> =>
  decidePreparedInFileDuplicate(
    prepareRowEvidence(earlier),
    prepareRowEvidence(later),
  );

export const validateContactImportCandidates = ({
  candidates,
  rowNumbers,
  taxIdScheme,
}: {
  candidates: ContactImportCandidate[];
  rowNumbers: number[];
  taxIdScheme: ContactImportTaxIdScheme;
}): ContactImportPreviewRow[] => {
  const validatedRows = candidates.map((candidate, index) => {
    const rowNumber = rowNumbers.at(index) ?? index + 1;
    const validated = validateContactImportCandidate({
      candidate,
      taxIdScheme,
      rowNumber,
    });
    return {
      contact: validated.contact,
      issues: validated.issues,
      rowNumber,
      warnings: [],
    };
  });
  return markInFileDuplicates(validatedRows);
};

const TAX_ID_ISSUE_CODES: ReadonlySet<ContactImportIssueCode> = new Set([
  CONTACT_IMPORT_ISSUE_CODE.INVALID_TAX_ID,
  CONTACT_IMPORT_ISSUE_CODE.TAX_ID_REQUIRED,
]);

/**
 * Why a row the validator rejects is skipped (it is never partially stored).
 * Tax-id problems and repeats of an earlier row keep their own reason so the
 * receipt says which rule failed; a repeat found by its tax id stays
 * `duplicate_tax_id`, and a repeat that also breaks another rule is
 * `invalid_row`.
 */
export const contactImportSkipReason = (
  issues: readonly ContactImportIssue[],
):
  | "duplicate_tax_id"
  | "in_file_duplicate"
  | "invalid_row"
  | "invalid_tax_id" => {
  if (issues.some(({ code }) => TAX_ID_ISSUE_CODES.has(code))) {
    return "invalid_tax_id";
  }
  const repeats = issues.filter(
    ({ code }) => code === CONTACT_IMPORT_ISSUE_CODE.IN_FILE_DUPLICATE,
  );
  if (repeats.length === 0 || repeats.length < issues.length) {
    return "invalid_row";
  }
  return repeats.some(({ field }) => field === "tax_id")
    ? "duplicate_tax_id"
    : "in_file_duplicate";
};

const pushIndexEntry = (
  index: Map<string, number[]>,
  key: string | undefined,
  rowIndex: number,
) => {
  if (key === undefined) {
    return;
  }
  const bucket = index.get(key);
  if (bucket === undefined) {
    index.set(key, [rowIndex]);
  } else {
    bucket.push(rowIndex);
  }
};

const addCandidateIndices = (
  target: Set<number>,
  index: ReadonlyMap<string, number[]>,
  key: string | undefined,
) => {
  if (key === undefined) {
    return;
  }
  const bucket = index.get(key);
  if (bucket === undefined) {
    return;
  }
  for (const rowIndex of bucket) {
    target.add(rowIndex);
  }
};

const markInFileDuplicates = (
  rows: ContactImportPreviewRow[],
): ContactImportPreviewRow[] => {
  const earlierEvidence: PreparedRowEvidence<ContactImportPreviewRow>[] = [];
  const byEmail = new Map<string, number[]>();
  const byRegistration = new Map<string, number[]>();
  const byTaxId = new Map<string, number[]>();
  const byName = new Map<string, number[]>();

  return rows.map((row) => {
    const evidence = prepareRowEvidence(row);
    const candidateIndices = new Set<number>();
    for (const email of evidence.emails) {
      addCandidateIndices(candidateIndices, byEmail, email);
    }
    addCandidateIndices(
      candidateIndices,
      byRegistration,
      evidence.registration,
    );
    addCandidateIndices(candidateIndices, byTaxId, evidence.taxId);
    addCandidateIndices(candidateIndices, byName, evidence.name);

    let decision: InFileDuplicateDecision<ContactImportPreviewRow> | undefined;
    if (candidateIndices.size > 0) {
      const ordered =
        candidateIndices.size === 1
          ? [...candidateIndices]
          : [...candidateIndices].toSorted((left, right) => left - right);
      for (const candidateIndex of ordered) {
        const earlier = earlierEvidence.at(candidateIndex);
        if (earlier === undefined) {
          continue;
        }
        const candidateDecision = decidePreparedInFileDuplicate(
          earlier,
          evidence,
        );
        if (candidateDecision.kind !== "distinct") {
          decision = candidateDecision;
          break;
        }
      }
    }

    const validatedRow: ContactImportPreviewRow = {
      contact: row.contact,
      issues:
        decision?.kind !== "duplicate"
          ? row.issues
          : [
              ...row.issues,
              {
                code: CONTACT_IMPORT_ISSUE_CODE.IN_FILE_DUPLICATE,
                field: decision.by === "taxId" ? "tax_id" : null,
                rowNumber: row.rowNumber,
                duplicateOfRowNumber: decision.of.rowNumber,
              },
            ],
      rowNumber: row.rowNumber,
      warnings:
        decision?.kind === "possibleDuplicate"
          ? [
              ...row.warnings,
              {
                code: CONTACT_IMPORT_WARNING_CODE.POSSIBLE_IN_FILE_DUPLICATE,
                rowNumber: row.rowNumber,
                duplicateOfRowNumber: decision.of.rowNumber,
              },
            ]
          : row.warnings,
    };
    if (validatedRow.issues.length === 0) {
      const idx = earlierEvidence.length;
      earlierEvidence.push({ ...evidence, row: validatedRow });
      for (const email of evidence.emails) {
        pushIndexEntry(byEmail, email, idx);
      }
      pushIndexEntry(byRegistration, evidence.registration, idx);
      pushIndexEntry(byTaxId, evidence.taxId, idx);
      pushIndexEntry(byName, evidence.name, idx);
    }
    return validatedRow;
  });
};

type CustomFieldColumn = {
  id: string;
  label: string;
  sourceIndex: number;
};

/**
 * Deterministic per-column id: the same column yields the same custom-field id
 * on every preview, and the source index keeps two columns whose labels
 * normalize alike from colliding inside one contact.
 */
const customFieldId = (label: string, sourceIndex: number): string => {
  const token = normalizeToken(label).slice(
    0,
    CONTACT_IMPORT_CUSTOM_FIELD_ID_LIMIT - 8,
  );
  return `${token || "field"}-${sourceIndex}`;
};

export const previewContactImport = ({
  document,
  mapping,
}: {
  document: ContactImportDocument;
  mapping: ContactImportMapping;
}) => {
  const targetFields = new Set<ContactImportField>();
  const sourceIndexes = new Set<number>();
  const customFieldColumns: CustomFieldColumn[] = [];
  for (const column of mapping.columns) {
    if (column.sourceIndex >= document.headers.length) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Import mapping references a missing column",
        }),
      );
    }
    if (sourceIndexes.has(column.sourceIndex)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Import mapping contains a duplicate source column",
        }),
      );
    }
    sourceIndexes.add(column.sourceIndex);
    if (column.targetField === CONTACT_IMPORT_IGNORE_DESTINATION) {
      continue;
    }
    if (column.targetField === CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION) {
      const label =
        document.headers[column.sourceIndex]?.trim() ||
        `Column ${column.sourceIndex + 1}`;
      if (label.length > CONTACT_IMPORT_CUSTOM_FIELD_LABEL_LIMIT) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: `A custom field label is too long. Maximum ${CONTACT_IMPORT_CUSTOM_FIELD_LABEL_LIMIT} characters.`,
          }),
        );
      }
      customFieldColumns.push({
        id: customFieldId(label, column.sourceIndex),
        label,
        sourceIndex: column.sourceIndex,
      });
      continue;
    }
    if (targetFields.has(column.targetField)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Each stella field can only be mapped once",
        }),
      );
    }
    targetFields.add(column.targetField);
  }
  if (customFieldColumns.length > CONTACT_IMPORT_CUSTOM_FIELDS_LIMIT) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Too many custom field columns. Maximum ${CONTACT_IMPORT_CUSTOM_FIELDS_LIMIT}.`,
      }),
    );
  }

  const rows = document.rows.map((row, rowIndex): ContactImportPreviewRow => {
    const rowNumber = document.rowNumbers.at(rowIndex) ?? rowIndex + 1;
    const issues: ContactImportIssue[] = [];
    const warnings: ContactImportWarning[] = [];
    const values = new Map<ContactImportField, string>();
    if (row.length !== document.headers.length) {
      issues.push({
        code: CONTACT_IMPORT_ISSUE_CODE.ROW_LENGTH_MISMATCH,
        field: null,
        rowNumber,
      });
    }
    for (const { sourceIndex, targetField } of mapping.columns) {
      if (
        targetField === CONTACT_IMPORT_IGNORE_DESTINATION &&
        valueOrUndefined(row.at(sourceIndex))
      ) {
        warnings.push({
          code: CONTACT_IMPORT_WARNING_CODE.IGNORED_POPULATED_COLUMN,
          column:
            document.headers.at(sourceIndex) ?? `Column ${sourceIndex + 1}`,
          rowNumber,
        });
      }
      if (
        targetField !== CONTACT_IMPORT_IGNORE_DESTINATION &&
        targetField !== CONTACT_IMPORT_CUSTOM_FIELD_DESTINATION
      ) {
        values.set(targetField, row.at(sourceIndex) ?? "");
      }
    }

    // Only the two fields whose bound belongs to the source cell; every other
    // length check runs on the built candidate, in one place.
    for (const field of SOURCE_CELL_ONLY_FIELDS) {
      const value = valueOrUndefined(values.get(field));
      if (value && value.length > FIELD_MAX_LENGTH[field]) {
        issues.push({
          code: CONTACT_IMPORT_ISSUE_CODE.TOO_LONG,
          field,
          rowNumber,
        });
      }
    }

    const taxId = valueOrUndefined(values.get("tax_id"));
    // Classified here only to DERIVE the type of a row with no type column;
    // whether the number itself is acceptable is the validator's call.
    const classifiedTaxId =
      mapping.taxIdScheme === "br_cpf_cnpj" && taxId
        ? classifyBrazilianTaxId(taxId)
        : null;

    const mappedType = valueOrUndefined(values.get("type"));
    const declaredType = mappedType ? typeFromValue(mappedType) : undefined;
    // An unmapped type column takes the tax id's own kind over the batch
    // default; a mapped one that contradicts the tax id is a row-level error,
    // since the commit handler cannot store both readings.
    const type = mappedType
      ? declaredType
      : (classifiedTaxId?.type ?? mapping.defaultType);
    if (!type) {
      issues.push({
        code: CONTACT_IMPORT_ISSUE_CODE.INVALID_TYPE,
        field: "type",
        rowNumber,
      });
    }

    const prefix = valueOrUndefined(values.get("prefix"));
    const firstName = valueOrUndefined(values.get("first_name"));
    const middleName = valueOrUndefined(values.get("middle_name"));
    const lastName = valueOrUndefined(values.get("last_name"));
    const suffix = valueOrUndefined(values.get("suffix"));
    const organizationName = valueOrUndefined(values.get("organization_name"));
    const mappedDisplayName = valueOrUndefined(values.get("display_name"));
    const generatedDisplayName =
      type === "organization"
        ? organizationName
        : [prefix, firstName, middleName, lastName, suffix]
            .filter(Boolean)
            .join(" ");
    const displayName =
      mappedDisplayName ??
      (mapping.generateDisplayName ? generatedDisplayName : undefined) ??
      "";

    const email = valueOrUndefined(values.get("primary_email"));
    const phone = valueOrUndefined(values.get("primary_phone"));

    const line1 = valueOrUndefined(values.get("address_line_1"));
    const line2 = valueOrUndefined(values.get("address_line_2"));
    const city = valueOrUndefined(values.get("city"));
    const state = valueOrUndefined(values.get("state"));
    const postalCode = valueOrUndefined(values.get("postal_code"));
    const country = valueOrUndefined(values.get("country"));
    const hasAddress = [line1, line2, city, state, postalCode, country].some(
      Boolean,
    );

    const parsedTags = tagsFromValue(values.get("tags"));
    const tags = parsedTags.tags;
    if (parsedTags.invalid) {
      issues.push({
        code: CONTACT_IMPORT_ISSUE_CODE.INVALID_TAGS,
        field: "tags",
        rowNumber,
      });
    }
    const birthDateCell = valueOrUndefined(values.get("date_of_birth"));
    const dateOfBirth = birthDateCell
      ? parseImportDateOfBirth(birthDateCell)
      : undefined;
    if (birthDateCell && !dateOfBirth) {
      issues.push({
        code: CONTACT_IMPORT_ISSUE_CODE.INVALID_DATE_OF_BIRTH,
        field: "date_of_birth",
        rowNumber,
      });
    }
    const nationalityCodesCell = valueOrUndefined(
      values.get("nationality_codes"),
    );
    const nationalityCodes = nationalityCodesCell
      ? parseImportNationalityCodes(nationalityCodesCell)
      : undefined;
    if (nationalityCodesCell && !nationalityCodes) {
      issues.push({
        code: CONTACT_IMPORT_ISSUE_CODE.INVALID_NATIONALITY_CODES,
        field: "nationality_codes",
        rowNumber,
      });
    }

    const customFields: ContactCustomField[] = [];
    for (const { id, label, sourceIndex } of customFieldColumns) {
      const value = valueOrUndefined(row.at(sourceIndex));
      if (value) {
        customFields.push({ id, label, value });
      }
    }

    const candidate: ContactImportCandidate = {
      type: type ?? mapping.defaultType,
      displayName,
      prefix,
      firstName,
      middleName,
      lastName,
      suffix,
      organizationName,
      notes: valueOrUndefined(values.get("notes")),
      emails: email
        ? [{ type: "work", address: email, isPrimary: true }]
        : undefined,
      phones: phone
        ? [{ type: "mobile", number: phone, isPrimary: true }]
        : undefined,
      // A row carrying address parts but no street still gets an address, with
      // an empty `line1` the validator rejects: dropping it would hide the
      // fault and lose what the row did say.
      addresses: hasAddress
        ? [
            {
              type: "office",
              line1: line1 ?? "",
              isPrimary: true,
              ...(line2 && { line2 }),
              ...(city && { city }),
              ...(state && { state }),
              ...(postalCode && { postalCode }),
              ...(country && { country }),
            },
          ]
        : undefined,
      tags,
      registrationNumber: valueOrUndefined(values.get("registration_number")),
      taxId,
      ...(dateOfBirth ? { dateOfBirth } : {}),
      ...(nationalityCodes ? { nationalityCodes } : {}),
      metadata: customFields.length > 0 ? { customFields } : undefined,
    };

    const validated = validateContactImportCandidate({
      candidate,
      taxIdScheme: mapping.taxIdScheme,
      rowNumber,
    });

    return {
      contact: validated.contact,
      issues: [...issues, ...validated.issues],
      rowNumber,
      warnings,
    };
  });

  const deduplicatedRows = markInFileDuplicates(rows);
  return Result.ok({
    errorCount: deduplicatedRows.reduce(
      (total, row) => total + row.issues.length,
      0,
    ),
    rows: deduplicatedRows,
    validCount: deduplicatedRows.filter(({ issues }) => issues.length === 0)
      .length,
  });
};

/**
 * An import's single tax column holds a national tax number or an EU VAT
 * number; it is stored the way every contact writer stores the pair
 * (`contactTaxIdentifiers`). Brazilian tax ids stay tax ids.
 */
export const importedTaxIdentifiers = (
  taxId: string | undefined,
  taxIdScheme: ContactImportTaxIdScheme,
) =>
  taxIdScheme === "none"
    ? contactTaxIdentifiers({ taxId: taxId ?? null, vatId: null })
    : { taxId: taxId ?? null, vatId: null };
