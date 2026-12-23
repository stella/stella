import { panic, Result } from "better-result";
import { encode } from "uqr";

import type { SellerLogoFormat } from "@stll/api-contract/seller-logo";
import { NEUTRAL_COLORS } from "@stll/brand";
import { isCountryCode } from "@stll/country-codes";
import {
  formatExchangeRate,
  homeCurrencyVat,
  INVOICE_COUNTRY_PROFILES,
  INVOICE_PDF_LABELS,
  INVOICE_VARIABLE_SYMBOL_PROFILES,
  invoiceCountryOf,
  type InvoiceDocumentType,
  type InvoicePartyId,
  invoiceSellerCountryOf,
  issuerVatStatusOf,
  isVatRateSource,
  legalNotesFor,
  normalizeIban,
  VAT_RATE_QUOTE_BASIS,
  type VatTreatment,
} from "@stll/invoicing";
import { formatMoneyCents } from "@stll/money";

import { sellerLogoPrintSize } from "../../seller-logo/print-size";
import { groupInvoiceLinesByMatter } from "../matter-groups";
import {
  buildInvoicePaymentPayload,
  createInvoiceFormatters,
  invoiceVariableSymbol,
} from "../render-helpers";
import type {
  InvoiceLineKind,
  RenderInvoicePdfOptions,
} from "../render-helpers";
import payBySquareLogo from "./pay-by-square.svg" with { type: "text" };
import { TYPST_INPUT_FILE_PATHS } from "./protocol";

/** The `format` Typst's `image` reads each stored logo format as. */
const TYPST_IMAGE_FORMAT = {
  png: "png",
} as const satisfies Record<SellerLogoFormat, string>;

type TypstImageFormat = (typeof TYPST_IMAGE_FORMAT)[SellerLogoFormat];

type Labels = (typeof INVOICE_PDF_LABELS)[keyof typeof INVOICE_PDF_LABELS];

type Field = { label: string; value: string };

/** A metadata cell: a date never breaks inside, a free-text reference may. */
type MetaField = Field & { wrap: "never" | "allowed" };

type Party = {
  heading: string;
  name: string | null;
  address: string[];
  ids: Field[];
  /** Printed under the IDs of a seller outside VAT, which may still hold a tax ID. */
  vatStatus: string | null;
};

/**
 * Whether the document charges VAT. A seller outside VAT prints no VAT
 * columns and no breakdown, only the statement that it is not a VAT payer.
 */
type VatLayout = "vat_payer" | "non_payer";

type TemplateLine = {
  description: string;
  quantity: string | null;
  unitPrice: string | null;
  vatRate: string;
  /** The footnote under the totals that explains this line's rate. */
  noteMark: number | null;
  vat: string;
  total: string;
};

export type PaymentQr = {
  /** SVG markup of the supported domestic payment QR code. */
  svg: string;
  /** The printed mark: the code's dark modules, or the official frame around them. */
  visibleWidthMm: number;
  visibleHeightMm: number;
  /** White quiet zone the image carries around the printed mark, on every side. */
  quietZoneMm: number;
  /** The scheme's name beside the code; null when its official frame carries it. */
  caption: string | null;
};

/**
 * Everything the invoice template prints, already localised. Templates only
 * lay it out: amounts, dates and rates are formatted by the same functions as
 * the hand-placed renderer, and raw minor units are kept for templates that
 * need arithmetic-free conditions (for example "show the QR only if due > 0").
 */
type InvoiceTemplateData = {
  lang: string;
  dir: "ltr" | "rtl";
  /** The document's ink, which also draws its single accent. */
  ink: string;
  /** Title and number as one string, for the PDF metadata and the link page. */
  title: string;
  heading: {
    title: string;
    /** Null on a draft, which has no final number and otherwise reads as issued. */
    number: string | null;
    /** The tax-document kind where local practice names it, else null. */
    kind: string | null;
  };
  /**
   * The seller's logo, read from the input file at `path` and printed at the
   * size its proportions give (`sellerLogoPrintSize`); the name heads the
   * document without one.
   */
  logo: {
    path: string;
    format: TypstImageFormat;
    widthMm: number;
    heightMm: number;
  } | null;
  sellerName: string | null;
  seller: Party | null;
  buyer: Party;
  dates: MetaField[];
  intro: string | null;
  vatLayout: VatLayout;
  /** A document with no line billed by quantity prints no quantity columns. */
  quantityColumns: "shown" | "omitted";
  labels: {
    description: string;
    quantity: string;
    unitPrice: string;
    vat: string;
    net: string;
    total: string;
    payment: string;
    vatHome: string;
    vatHomeTotal: string;
    rateSource: string;
    rateDate: string;
    page: string;
    pageOf: string;
    dueBy: string;
  };
  lines:
    | { layout: "single"; lines: TemplateLine[] }
    | {
        layout: "by_matter";
        groups: {
          workspaceId: string;
          workspaceName: string;
          vat: string;
          total: string;
          lines: TemplateLine[];
        }[];
      };
  totals: {
    net: string;
    vat: string;
    gross: string;
    grossLabel: string;
    grossMinor: number;
    breakdown: { label: string; net: string; vat: string }[];
    /** Fees and expenses before VAT, when every line says which it bills. */
    feeSplit: { fees: Field; expenses: Field } | null;
    /** Paid advances taken off the lines, before the breakdown that remains. */
    deductions: { label: string; net: string; vat: string; gross: string }[];
    homeVat: {
      total: string;
      breakdown: { label: string; vat: string }[];
      rate: string;
      source: string;
      date: string;
    } | null;
  };
  payment:
    | { status: "not_payable" }
    | {
        status: "settled";
        statement: string;
        /** What the payment was matched on, for reconciling it later. */
        variableSymbol: Field | null;
      }
    | {
        status: "due";
        amountDue: Field;
        dueDate: Field | null;
        accountNumber: Field | null;
        /** Account, IBAN, BIC and symbol in the order the language reads them; empty ones left out. */
        details: Field[];
        qr: PaymentQr | null;
      }
    | null;
  /**
   * Why a rate is what it is, numbered when the lines' rate cells refer to
   * them; a seller outside VAT has no rate cells to mark.
   */
  legalNotes: { mark: number | null; text: string }[];
  footerNotes: string | null;
};

const compact = (values: (string | null | undefined)[]) =>
  values.filter(
    (value): value is string =>
      value !== null && value !== undefined && value !== "",
  );

const fields = (
  entries: readonly (readonly [string, string | null | undefined])[],
): Field[] =>
  entries.flatMap(([label, value]) =>
    value === null || value === undefined || value === ""
      ? []
      : [{ label, value }],
  );

/** Quiet modules around the code, as the QR standard requires. */
const QR_QUIET_MODULES = 4;
/** Printed width of a bare payment QR code's modules, quiet zone excluded. */
const QR_VISIBLE_MM = 22;

export const qrSvg = (payload: string, ecc: "L" | "M" = "M") =>
  qrCode(payload, ecc).svg;

/** One path per dark module run, so the SVG stays small and crisp. */
const qrCode = (payload: string, ecc: "L" | "M") => {
  const qr = encode(payload, { border: QR_QUIET_MODULES, ecc });
  const runs: string[] = [];
  for (const [y, row] of qr.data.entries()) {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < row.length && row[x]) {
        x += 1;
      }
      runs.push(`M${start} ${y}h${x - start}v1h${start - x}z`);
    }
  }
  const size = qr.size;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="${NEUTRAL_COLORS.white}"/><path fill="${NEUTRAL_COLORS.black}" d="${runs.join("")}"/></svg>`,
    modules: size,
  };
};

/** The country's name in the invoice language; an unknown code prints as stored. */
const countryName = (code: string | null, lang: string) => {
  // The column is free text; only an assigned ISO 3166 code has a display name.
  if (code === null || !isCountryCode(code)) {
    return code;
  }
  return new Intl.DisplayNames([lang], { type: "region" }).of(code) ?? code;
};

type PartyOptions = {
  heading: string;
  lang: string;
  labels: Labels;
  value: {
    name: string | null;
    addressLine1: string | null;
    addressLine2: string | null;
    postalCode: string | null;
    city: string | null;
    country: string | null;
    registrationId: string | null;
    taxId: string | null;
    vatId: string | null;
  };
  printedIds: readonly InvoicePartyId[];
  domesticTaxIdLabel: string | null;
  vatStatus: string | null;
};

const party = ({
  heading,
  lang,
  labels: l,
  value,
  printedIds,
  domesticTaxIdLabel,
  vatStatus,
}: PartyOptions): Party => {
  const polishTaxIdLabel =
    domesticTaxIdLabel !== null && invoiceSellerCountryOf(value) === "PL"
      ? domesticTaxIdLabel
      : null;
  // Outside VAT the number identifies a taxpayer, not a VAT registration.
  const vatIdLabel = vatStatus === null ? l.vatId : l.taxId;
  return {
    heading,
    name: value.name,
    vatStatus,
    address: compact([
      value.addressLine1,
      value.addressLine2,
      compact([value.postalCode, value.city]).join(" "),
      countryName(value.country, lang),
    ]),
    ids: fields([
      [
        l.registration,
        printedIds.includes("registration") ? value.registrationId : null,
      ],
      [
        polishTaxIdLabel ?? l.taxId,
        printedIds.includes("taxId") ? value.taxId : null,
      ],
      [
        polishTaxIdLabel ?? vatIdLabel,
        printedIds.includes("vatId") ? value.vatId : null,
      ],
    ]),
  };
};

type HomeCurrencyVatBlockOptions = {
  options: RenderInvoicePdfOptions;
  country: ReturnType<typeof invoiceCountryOf>;
  lang: RenderInvoicePdfOptions["invoice"]["language"];
  labelFor: (row: { vatTreatment: VatTreatment; vatRateBps: number }) => string;
  date: (value: string) => string;
};

/** The home-currency VAT block of an invoice that stores an official rate. */
const homeCurrencyVatBlock = ({
  options: { invoice, totals },
  country,
  lang,
  labelFor,
  date,
}: HomeCurrencyVatBlockOptions) => {
  const profile = INVOICE_COUNTRY_PROFILES[country];
  if (
    invoice.vatExchangeRate === null ||
    invoice.vatExchangeRate === undefined ||
    invoice.vatExchangeRateSource === null ||
    invoice.vatExchangeRateSource === undefined ||
    invoice.vatExchangeRateDate === null ||
    invoice.vatExchangeRateDate === undefined ||
    profile.vatCurrency === null ||
    (country !== "CZ" && country !== "SK" && country !== "PL")
  ) {
    return null;
  }
  const source = invoice.vatExchangeRateSource;
  if (!isVatRateSource(source)) {
    return panic(`Unknown VAT exchange-rate source: ${source}`);
  }
  const converted = homeCurrencyVat({
    country,
    rate: invoice.vatExchangeRate,
    source,
    vatBreakdown: totals.vatBreakdown,
  });
  const homeMoney = (amountCents: number) =>
    formatMoneyCents({
      amountCents,
      currency: profile.vatCurrency,
      locale: lang,
    });
  const displayRate = formatExchangeRate(invoice.vatExchangeRate, lang);
  return {
    total: homeMoney(converted.totalVatAmountMinor),
    breakdown: converted.byRate.map((row) => ({
      label: labelFor(row),
      vat: homeMoney(row.vatAmountMinor),
    })),
    // The rate reads the way its source publishes it.
    rate:
      VAT_RATE_QUOTE_BASIS[source] === "home_per_foreign"
        ? `1 ${invoice.currency} = ${displayRate} ${profile.vatCurrency}`
        : `1 ${profile.vatCurrency} = ${displayRate} ${invoice.currency}`,
    source: invoice.vatExchangeRateSource,
    date: date(invoice.vatExchangeRateDate),
  };
};

/** Encode and frame the domestic payment mark before template layout. */
const PAY_BY_SQUARE_WIDTH_MM = 37.254;

const invoicePaymentQr = (options: RenderInvoicePdfOptions, labels: Labels) => {
  const payment = buildInvoicePaymentPayload(options);
  if (payment === null) {
    return Result.ok(null);
  }
  if (payment.isErr()) {
    return Result.err(payment.error);
  }
  if (payment.value.status !== "payable") {
    return Result.ok(null);
  }
  const { scheme } = payment.value;
  const code = qrCode(payment.value.payload, payment.value.errorCorrection);
  const bare = (caption: string | null) =>
    ({
      svg: code.svg,
      visibleWidthMm: QR_VISIBLE_MM,
      visibleHeightMm: QR_VISIBLE_MM,
      quietZoneMm:
        (QR_VISIBLE_MM * QR_QUIET_MODULES) /
        (code.modules - 2 * QR_QUIET_MODULES),
      caption,
    }) satisfies PaymentQr;
  switch (scheme) {
    case "spayd":
      // The name Czech payers and banking apps know the code by.
      return Result.ok(bare(labels.czechQrCaption));
    case "pay_by_square": {
      // Official print frame: the 62-unit QR box stays inside its 64-unit
      // width with four quiet modules; 37.254 mm is the recommended size.
      // The frame carries the scheme's wordmark, so no caption repeats it,
      // and its border is the visible top.
      const framed = `${code.svg.replace("<svg ", '<svg x="1" y="1" width="62" height="62" ')}</svg>`;
      return Result.ok({
        svg: payBySquareLogo.replace("</svg>", () => framed),
        visibleWidthMm: PAY_BY_SQUARE_WIDTH_MM,
        // The frame is 64 by 75 units.
        visibleHeightMm: (PAY_BY_SQUARE_WIDTH_MM * 75) / 64,
        quietZoneMm: 0,
        caption: null,
      } satisfies PaymentQr);
    }
    case "zbp":
      return Result.ok(bare(null));
    case "epc":
      return Result.ok(bare(labels.epcQrCaption));
    default:
      scheme satisfies never;
      return panic("Unknown payment QR scheme");
  }
};

/** An IBAN as printed: its canonical form in groups of four. */
const printedIban = (iban: string) =>
  (normalizeIban(iban) ?? iban).replace(/(.{4})(?=.)/gu, "$1 ");

type TemplateTotalsOptions = Pick<
  RenderInvoicePdfOptions,
  "totals" | "advanceDeductions"
> & {
  homeVat: InvoiceTemplateData["totals"]["homeVat"];
  feeSplit: InvoiceTemplateData["totals"]["feeSplit"];
  grossLabel: string;
  labels: Labels;
  treatment: (vatTreatment: VatTreatment) => string;
  money: (amountMinor: number) => string;
  vatRate: (vatRateBps: number) => string;
};

/** The totals block: each deducted advance, then what remains per rate and is due. */
const templateTotals = ({
  totals,
  advanceDeductions,
  homeVat,
  feeSplit,
  grossLabel,
  labels,
  treatment,
  money,
  vatRate,
}: TemplateTotalsOptions): InvoiceTemplateData["totals"] => ({
  net: money(totals.netAmountMinor),
  vat: money(totals.vatAmountMinor),
  gross: money(totals.grossAmountMinor),
  grossLabel,
  grossMinor: totals.grossAmountMinor,
  feeSplit,
  breakdown: totals.vatBreakdown.map((row) => ({
    label: `${treatment(row.vatTreatment)} ${vatRate(row.vatRateBps)}`,
    net: money(row.netAmountMinor),
    vat: money(row.vatAmountMinor),
  })),
  deductions: advanceDeductions.map((row) => ({
    label: `${labels.advanceDeducted} ${row.advanceNumber} (${treatment(row.vatTreatment)} ${vatRate(row.vatRateBps)})`,
    // `|| 0` keeps a zero deduction from printing as minus zero.
    net: money(-row.netAmount || 0),
    vat: money(-row.vatAmount || 0),
    gross: money(-row.grossAmount || 0),
  })),
  homeVat,
});

type PdfLine = RenderInvoicePdfOptions["invoice"]["lines"][number];

/**
 * Languages whose readers pay from a domestic account number first; the
 * others read the IBAN first.
 */
const DOMESTIC_ACCOUNT_FIRST: ReadonlySet<string> = new Set(["cs", "sk"]);

// The removal decision reads the same status from the issued lines.
const vatLayoutOf = (lines: readonly PdfLine[]): VatLayout =>
  issuerVatStatusOf(lines.map((line) => line.vatTreatment)) === "vat_payer"
    ? "vat_payer"
    : "non_payer";

const field = (label: string, value: string | null): Field | null =>
  value === null || value === "" ? null : { label, value };

type Formatters = ReturnType<typeof createInvoiceFormatters>;

/**
 * Fees and expenses as separate sums, when every line says which it is and
 * some are expenses; with fees alone, the total is the fee.
 */
const feeSplitOf = (
  lines: readonly PdfLine[],
  labels: Labels,
  money: Formatters["money"],
): InvoiceTemplateData["totals"]["feeSplit"] => {
  if (
    lines.some((line) => line.kind === "unclassified") ||
    !lines.some((line) => line.kind === "expense")
  ) {
    return null;
  }
  const sum = (kind: InvoiceLineKind) =>
    lines
      .filter((line) => line.kind === kind)
      .reduce((total, line) => total + line.netAmount, 0);
  return {
    fees: { label: labels.fees, value: money(sum("fee")) },
    expenses: { label: labels.expenses, value: money(sum("expense")) },
  };
};

type TemplatePaymentOptions = {
  options: RenderInvoicePdfOptions;
  labels: Labels;
  formatters: Formatters;
  variableSymbol: string | null;
  qr: PaymentQr | null;
};

/** What the document says about payment, and how to make it. */
const templatePayment = ({
  options: { invoice, seller, settlement },
  labels: l,
  formatters: { money, date },
  variableSymbol,
  qr,
}: TemplatePaymentOptions): InvoiceTemplateData["payment"] => {
  switch (settlement.status) {
    case "not_payable":
      return { status: "not_payable" };
    case "settled":
      return {
        status: "settled",
        statement: l.paid,
        variableSymbol: field(l.variableSymbol, variableSymbol),
      };
    case "due": {
      if (seller === null) {
        return null;
      }
      // A draft has no symbol until issuing assigns its number.
      const symbol = field(l.variableSymbol, variableSymbol);
      const accountNumber = field(l.accountNumber, seller.accountNumber);
      const iban = field(
        "IBAN",
        seller.iban === null ? null : printedIban(seller.iban),
      );
      const bic = field(l.bic, seller.bic);
      return {
        status: "due",
        amountDue: { label: l.amountDue, value: money(settlement.amountMinor) },
        dueDate: field(
          l.dueDate,
          invoice.dueDate === null ? null : date(invoice.dueDate),
        ),
        accountNumber,
        details: (DOMESTIC_ACCOUNT_FIRST.has(invoice.language)
          ? [accountNumber, iban, bic, symbol]
          : [iban, bic, accountNumber, symbol]
        ).filter((detail) => detail !== null),
        qr,
      };
    }
    default:
      settlement satisfies never;
      return panic("Unknown invoice settlement state");
  }
};

/** How a count of items is written when entered; it prints in the document's language. */
const PIECE_UNIT = /^(?:ks|kus|kusy|pc|pcs|piece|pieces)\.?$/iu;

type TemplateLinesOptions = {
  lines: readonly PdfLine[];
  labels: Labels;
  formatters: Formatters;
  noteMarkOf: (treatment: VatTreatment) => number | null;
};

/** The lines, under matter headings only when the document bills several. */
const templateLines = ({
  lines,
  labels,
  formatters: { money, vatRate, quantity },
  noteMarkOf,
}: TemplateLinesOptions): InvoiceTemplateData["lines"] => {
  const templateLine = (line: PdfLine): TemplateLine => {
    const billed = line.quantity !== null && line.unitPrice !== null;
    return {
      description: line.description,
      quantity:
        billed && line.quantity !== null
          ? compact([
              quantity(line.quantity),
              line.unit !== null && PIECE_UNIT.test(line.unit.trim())
                ? labels.piece
                : line.unit,
            ]).join(" ")
          : null,
      unitPrice:
        billed && line.unitPrice !== null ? money(line.unitPrice) : null,
      // Only the rate: the treatment is named in the VAT breakdown and the
      // legal notes, and a long treatment label would squeeze the description.
      vatRate: vatRate(line.vatRateBps),
      noteMark: noteMarkOf(line.vatTreatment),
      vat: money(line.vatAmount),
      total: money(line.grossAmount),
    };
  };
  const groups = groupInvoiceLinesByMatter([...lines]);
  // One matter needs no heading or subtotal: the invoice total is its total.
  if (groups.length <= 1) {
    return { layout: "single", lines: lines.map(templateLine) };
  }
  return {
    layout: "by_matter",
    groups: groups.map((group) => ({
      workspaceId: group.workspaceId,
      workspaceName: group.workspaceName,
      vat: money(group.vatAmount),
      total: money(group.grossAmount),
      lines: group.lines.map(templateLine),
    })),
  };
};

type TemplateDatesOptions = {
  invoice: RenderInvoicePdfOptions["invoice"];
  originalNumber: string | null;
  supplyDateLabel: string;
  reference: Field | null;
  labels: Labels;
  date: Formatters["date"];
};

/** The dates row: the original document, the dates, then the reference. */
const templateDates = ({
  invoice,
  originalNumber,
  supplyDateLabel,
  reference,
  labels: l,
  date,
}: TemplateDatesOptions): MetaField[] => {
  const fixed = (label: string, value: string | null): MetaField[] =>
    value === null ? [] : [{ label, value, wrap: "never" }];
  return [
    ...fixed(l.original, originalNumber),
    ...fixed(l.issueDate, date(invoice.invoiceDate)),
    ...fixed(
      l.dueDate,
      invoice.dueDate === null ? null : date(invoice.dueDate),
    ),
    ...fixed(
      supplyDateLabel,
      invoice.taxableSupplyDate === null
        ? null
        : date(invoice.taxableSupplyDate),
    ),
    ...(reference === null ? [] : [{ ...reference, wrap: "allowed" as const }]),
  ];
};

type TemplatePartiesOptions = {
  options: RenderInvoicePdfOptions;
  profile: (typeof INVOICE_COUNTRY_PROFILES)[keyof typeof INVOICE_COUNTRY_PROFILES];
  labels: Labels;
  vatLayout: VatLayout;
};

/** Seller and buyer blocks; a seller outside VAT says so beside its IDs. */
const templateParties = ({
  options: { invoice, seller },
  profile,
  labels: l,
  vatLayout,
}: TemplatePartiesOptions) => ({
  seller:
    seller === null
      ? null
      : party({
          heading: l.seller,
          lang: invoice.language,
          labels: l,
          value: { ...seller, name: seller.legalName },
          printedIds: profile.partyIds.seller,
          domesticTaxIdLabel: profile.domesticTaxIdLabel,
          vatStatus: vatLayout === "non_payer" ? l.nonPayer : null,
        }),
  buyer: party({
    heading: l.buyer,
    lang: invoice.language,
    labels: l,
    value: {
      name: invoice.buyerName,
      addressLine1: invoice.buyerAddressLine1,
      addressLine2: invoice.buyerAddressLine2,
      postalCode: invoice.buyerPostalCode,
      city: invoice.buyerCity,
      country: invoice.buyerCountry,
      registrationId: invoice.buyerRegistrationId,
      taxId: invoice.buyerTaxId,
      vatId: invoice.buyerVatId,
    },
    printedIds: profile.partyIds.buyer,
    domesticTaxIdLabel: profile.domesticTaxIdLabel,
    vatStatus: null,
  }),
});

export const buildInvoiceTemplateData = (options: RenderInvoicePdfOptions) => {
  const { invoice, seller, totals, originalNumber, advanceDeductions } =
    options;
  const lang = invoice.language;
  const l = INVOICE_PDF_LABELS[lang];
  const country = invoiceCountryOf(seller ?? { country: null, vatId: null });
  const profile = INVOICE_COUNTRY_PROFILES[country];
  const formatters = createInvoiceFormatters({
    currency: invoice.currency,
    locale: invoice.language,
  });
  const { money, date, vatRate } = formatters;
  const titles = {
    invoice: l.invoice,
    advance: l.advance,
    credit_note: l.credit,
  } satisfies Record<InvoiceDocumentType, string>;
  const taxDocumentKinds = {
    invoice: l.taxDocument,
    // An advance invoice asks for a payment; the tax document follows it.
    advance: null,
    credit_note: l.correctiveTaxDocument,
  } satisfies Record<InvoiceDocumentType, string | null>;
  const treatments = {
    domestic_vat: l.vat,
    reverse_charge: l.reverse,
    exempt: l.exempt,
    outside_scope: l.outsideScope,
    not_vat_payer: l.nonPayer,
  } satisfies Record<VatTreatment, string>;
  const vatLayout = vatLayoutOf(invoice.lines);
  const legalNotes = legalNotesFor({
    profile,
    language: lang,
    // A seller outside VAT says so under its IDs, once; the note is for the
    // basis its country wants stated (`exemptionReasonTreatments`).
    treatments: invoice.lines
      .filter(
        (line) =>
          vatLayout === "vat_payer" ||
          line.vatTreatment !== "not_vat_payer" ||
          (line.exemptionReason !== null &&
            profile.exemptionReasonTreatments.includes(line.vatTreatment)),
      )
      .map((line) => line.vatTreatment),
    exemptionReasons: invoice.lines.flatMap((line) =>
      line.exemptionReason ? [line.exemptionReason] : [],
    ),
  }).map((note, index) => ({
    ...note,
    mark: vatLayout === "vat_payer" ? index + 1 : null,
  }));

  const qr = invoicePaymentQr(options, l);
  if (qr.isErr()) {
    return Result.err(qr.error);
  }

  const number = invoice.status === "draft" ? null : invoice.invoiceNumber;
  const usesVariableSymbol =
    INVOICE_VARIABLE_SYMBOL_PROFILES[country] === "variable_symbol";
  const variableSymbol = usesVariableSymbol
    ? invoiceVariableSymbol(invoice)
    : null;
  const settlesInFull =
    options.settlement.status === "due" &&
    options.settlement.amountMinor === totals.grossAmountMinor;

  return Result.ok({
    lang,
    dir: lang === "ar" ? "rtl" : "ltr",
    ink: NEUTRAL_COLORS.black,
    title:
      number === null
        ? titles[invoice.documentType]
        : `${titles[invoice.documentType]} ${number}`,
    heading: {
      title: titles[invoice.documentType],
      number,
      kind:
        profile.documentKindHeading === "tax_document" &&
        vatLayout === "vat_payer"
          ? taxDocumentKinds[invoice.documentType]
          : null,
    },
    logo:
      options.sellerLogo === null
        ? null
        : {
            path: TYPST_INPUT_FILE_PATHS.sellerLogo,
            format: TYPST_IMAGE_FORMAT[options.sellerLogo.format],
            ...sellerLogoPrintSize(options.sellerLogo),
          },
    sellerName: seller?.legalName ?? null,
    dates: templateDates({
      invoice,
      originalNumber,
      // A seller outside VAT makes no taxable supply, only a supply.
      supplyDateLabel:
        vatLayout === "vat_payer"
          ? profile.supplyDateLabel[lang]
          : l.supplyDate,
      reference: field(
        l.reference,
        invoice.reference === variableSymbol ? null : invoice.reference,
      ),
      labels: l,
      date,
    }),
    intro: invoice.notes,
    vatLayout,
    quantityColumns: invoice.lines.some(
      (line) => line.quantity !== null && line.unitPrice !== null,
    )
      ? "shown"
      : "omitted",
    ...templateParties({ options, profile, labels: l, vatLayout }),
    labels: {
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      vat: l.vat,
      net: l.net,
      total: l.total,
      payment: l.payment,
      vatHome: l.vatHome,
      vatHomeTotal: l.vatHomeTotal,
      rateSource: l.rateSource,
      rateDate: l.rateDate,
      page: l.page,
      pageOf: l.pageOf,
      dueBy: l.dueBy,
    },
    lines: templateLines({
      lines: invoice.lines,
      labels: l,
      formatters,
      noteMarkOf: (treatment) =>
        legalNotes.find((note) => note.treatment === treatment)?.mark ?? null,
    }),
    totals: templateTotals({
      totals,
      advanceDeductions,
      homeVat: homeCurrencyVatBlock({
        options,
        country,
        lang,
        labelFor: (row) =>
          `${treatments[row.vatTreatment]} ${vatRate(row.vatRateBps)}`,
        date,
      }),
      feeSplit: feeSplitOf(invoice.lines, l, money),
      grossLabel: settlesInFull ? l.totalDue : l.total,
      labels: l,
      treatment: (vatTreatment) => treatments[vatTreatment],
      money,
      vatRate,
    }),
    payment: templatePayment({
      options,
      labels: l,
      formatters,
      variableSymbol,
      qr: qr.value,
    }),
    legalNotes: legalNotes.map(({ mark, text }) => ({ mark, text })),
    footerNotes:
      compact([
        seller?.registerEntry,
        seller?.barRegistration,
        seller?.footerNotes,
      ]).join("\n") || null,
  } satisfies InvoiceTemplateData);
};
