import chambersTemplatePath from "./chambers.typ" with { type: "file" };
import clarityTemplatePath from "./clarity.typ" with { type: "file" };
import commonModulePath from "./common.typ" with { type: "file" };
import {
  czechNonBreakingSpaces,
  sectionNonBreakingSpaces,
} from "./czech-typesetting";

/**
 * The only files a template can read besides its own source, by path: the
 * seller's logo and the module the layouts share. Each is an in-memory
 * shadow file; nothing reaches the host.
 */
export const TYPST_INPUT_FILE_PATHS = {
  sellerLogo: "/seller-logo",
  common: "/common.typ",
} as const;

export type TypstInputFiles = Partial<
  Record<
    (typeof TYPST_INPUT_FILE_PATHS)[keyof typeof TYPST_INPUT_FILE_PATHS],
    Uint8Array
  >
>;

/** The `format` Typst's `image` reads each stored logo format as. */
export const TYPST_IMAGE_FORMAT = {
  png: "png",
} as const;

type TypstImageFormat =
  (typeof TYPST_IMAGE_FORMAT)[keyof typeof TYPST_IMAGE_FORMAT];

export type Field = { label: string; value: string };

/** Payment blocks interleave account identifiers with localized names. */
export type PaymentDetail = Field & { kind: "identifier" | "prose" };

/** A metadata cell: a date never breaks inside, a free-text reference may. */
export type MetaField = Field & { wrap: "never" | "allowed" };

export type Party = {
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
export type VatLayout = "vat_payer" | "non_payer";

export type TemplateLine = {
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
 * An already localised document. The layouts do not calculate amounts,
 * select a payment status or look up either party.
 */
export type InvoiceTemplateData = {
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
    path: typeof TYPST_INPUT_FILE_PATHS.sellerLogo;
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
        /** An explicit payment instruction or the usual localized seller payment details. */
        details: PaymentDetail[];
        /** Shown on unissued drafts when no bank details are configured for the invoice currency. */
        missingBankDetailsNotice?: string;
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

const TEMPLATE_PATHS = {
  clarity: clarityTemplatePath,
  chambers: chambersTemplatePath,
} as const;

type InvoiceLayout = keyof typeof TEMPLATE_PATHS;

/**
 * A layout's Typst source and the shared module it imports, which reaches
 * the compiler as an input file beside the logo.
 */
const loadInvoiceTemplate = async (layout: InvoiceLayout) => ({
  template: await Bun.file(TEMPLATE_PATHS[layout]).text(),
  files: {
    [TYPST_INPUT_FILE_PATHS.common]: await Bun.file(commonModulePath).bytes(),
  },
});

/** The template data's one string that is markup, not text. */
const QR_MARKUP_KEY = "svg" satisfies keyof PaymentQr;

/**
 * Typesets every string the PDF prints, labels and the user's own text
 * alike, as the document's language sets type. Czech has its own rules;
 * every language keeps a section sign with its number.
 */
const typesetFor = (lang: string) => {
  const typeset =
    lang === "cs" ? czechNonBreakingSpaces : sectionNonBreakingSpaces;
  return (key: string, value: unknown): unknown =>
    typeof value === "string" && key !== QR_MARKUP_KEY ? typeset(value) : value;
};

type InvoicePrintOptions = {
  layout: InvoiceLayout;
  data: InvoiceTemplateData;
  sellerLogo: Uint8Array | null;
};

/**
 * The templates are fixed resources. Document text stays in the JSON input,
 * separate from Typst source, and the renderer supplies its own limits.
 */
export const prepareInvoicePrint = async ({
  layout,
  data,
  sellerLogo,
}: InvoicePrintOptions) => {
  const { template, files } = await loadInvoiceTemplate(layout);
  return {
    template,
    inputs: { invoice: JSON.stringify(data, typesetFor(data.lang)) },
    files:
      sellerLogo === null
        ? files
        : { ...files, [TYPST_INPUT_FILE_PATHS.sellerLogo]: sellerLogo },
    format: "pdf",
  } as const;
};
