import { normalizeCountry } from "@stll/agent-input/country";
import { INVOICE_LANGUAGES, type InvoiceLanguage } from "@stll/api-contract";
import type {
  InvoiceIssueRule,
  InvoiceParticularCode,
} from "@stll/api-contract/billing";

import type { VatTreatment } from "../types";
import { INVOICE_PDF_LABELS } from "./pdf-labels";

export { INVOICE_LANGUAGES, type InvoiceLanguage };

export const INVOICE_COUNTRIES = ["SK", "CZ", "PL", "EU"] as const;
export type InvoiceCountry = (typeof INVOICE_COUNTRIES)[number];
export type InvoicePartyId = "registration" | "taxId" | "vatId";

/** Domestic profiles that identify transfers with a variable symbol. */
export const INVOICE_VARIABLE_SYMBOL_PROFILES = {
  SK: "variable_symbol",
  CZ: "variable_symbol",
  PL: "reference",
  EU: "reference",
} as const satisfies Record<InvoiceCountry, "variable_symbol" | "reference">;

type LegalNote = {
  mandated: string;
  translations: Record<InvoiceLanguage, string>;
};

/**
 * When a requirement applies: to every invoice, to a VAT payer's invoice (a
 * tax document), to an invoice with a reverse-charge line, or to a credit
 * note. A requirement listing several applies when all of them hold.
 */
export type InvoiceIssueCondition =
  "always" | "vat_invoice" | "reverse_charge" | "credit_note";

/** One particular the profile's law requires before an invoice is issued. */
type InvoiceIssueRequirement = {
  code: InvoiceParticularCode;
  rule: InvoiceIssueRule;
  when: readonly InvoiceIssueCondition[];
};

/** The provision each rule names, as the API states it to the caller. */
export const INVOICE_ISSUE_RULE_CITATIONS = {
  cz_vat_act_s29: "§ 29 zákona č. 235/2004 Sb., o dani z přidané hodnoty",
  cz_vat_act_s45: "§ 45 zákona č. 235/2004 Sb., o dani z přidané hodnoty",
  cz_civil_code_s435: "§ 435 zákona č. 89/2012 Sb., občanský zákoník",
  cz_accounting_act_s11: "§ 11 zákona č. 563/1991 Sb., o účetnictví",
  sk_vat_act_s71:
    "§ 71 ods. 2 zákona č. 222/2004 Z. z. o dani z pridanej hodnoty",
  sk_vat_act_s74:
    "§ 74 ods. 1 zákona č. 222/2004 Z. z. o dani z pridanej hodnoty",
  sk_commercial_code_s3a:
    "§ 3a ods. 1 zákona č. 513/1991 Zb., Obchodný zákonník",
  pl_vat_act_art106e:
    "art. 106e ust. 1 ustawy z dnia 11 marca 2004 r. o podatku od towarów i usług",
  pl_vat_act_art106j:
    "art. 106j ust. 2 ustawy z dnia 11 marca 2004 r. o podatku od towarów i usług",
  eu_vat_directive_art219: "Article 219 of Council Directive 2006/112/EC",
  eu_vat_directive_art226: "Article 226 of Council Directive 2006/112/EC",
} as const satisfies Record<InvoiceIssueRule, string>;

export type InvoiceCountryProfile = {
  /**
   * The particulars issuing requires, in the order they are reported. The
   * first requirement whose conditions hold decides a particular's rule.
   */
  issueRequirements: readonly InvoiceIssueRequirement[];
  /**
   * The currency the law requires the VAT amount to be stated in, or null
   * when the profile prescribes none. Until invoices carry an exchange rate,
   * a VAT invoice in any other currency cannot be finalized.
   */
  vatCurrency: "EUR" | "CZK" | "PLN" | null;
  /**
   * Whether a VAT payer's invoice and credit note name themselves a tax
   * document (and a corrective one) under the title, as local practice reads
   * them.
   */
  documentKindHeading: "tax_document" | "none";
  domesticTaxIdLabel: string | null;
  supplyDateLabel: Record<InvoiceLanguage, string>;
  partyIds: {
    seller: readonly InvoicePartyId[];
    buyer: readonly InvoicePartyId[];
  };
  legalNotes: Record<VatTreatment, LegalNote | null>;
  exemptionReasonTreatments: readonly VatTreatment[];
};

const NOTE_TRANSLATIONS = {
  not_vat_payer: {
    ar: "المورّد غير مسجل في ضريبة القيمة المضافة.",
    cs: "Dodavatel není plátcem DPH.",
    de: "Der Lieferant ist nicht umsatzsteuerpflichtig.",
    en: "The supplier is not a VAT payer.",
    es: "El proveedor no está sujeto al IVA.",
    et: "Tarnija ei ole käibemaksukohustuslane.",
    fr: "Le fournisseur n’est pas assujetti à la TVA.",
    hu: "A szállító nem áfafizető.",
    lt: "Tiekėjas nėra PVM mokėtojas.",
    lv: "Piegādātājs nav PVN maksātājs.",
    pl: "Dostawca nie jest podatnikiem VAT.",
    "pt-BR": "O fornecedor não é contribuinte do IVA.",
    sk: "Dodávateľ nie je platiteľom DPH.",
  },
  reverse_charge: {
    ar: "الاحتساب العكسي للضريبة.",
    cs: "Přenesení daňové povinnosti.",
    de: "Steuerschuldnerschaft des Leistungsempfängers.",
    en: "Reverse charge.",
    es: "Inversión del sujeto pasivo.",
    et: "Pöördmaksustamine.",
    fr: "Autoliquidation.",
    hu: "Fordított adózás.",
    lt: "Atvirkštinis apmokestinimas.",
    lv: "Nodokļa apgrieztā maksāšana.",
    pl: "Odwrotne obciążenie.",
    "pt-BR": "Autoliquidação.",
    sk: "Prenesenie daňovej povinnosti.",
  },
  outside_scope: {
    ar: "يقع مكان تقديم الخدمة خارج الدولة.",
    cs: "Místo plnění služby je mimo tuzemsko.",
    de: "Der Leistungsort liegt außerhalb des Landes.",
    en: "The place of supply of the service is outside the country.",
    es: "El lugar de prestación del servicio está fuera del país.",
    et: "Teenuse osutamise koht asub väljaspool riiki.",
    fr: "Le lieu de prestation du service se situe hors du pays.",
    hu: "A szolgáltatás teljesítési helye az országon kívül van.",
    lt: "Paslaugos teikimo vieta yra už šalies ribų.",
    lv: "Pakalpojuma sniegšanas vieta atrodas ārpus valsts.",
    pl: "Miejsce świadczenia usługi znajduje się poza krajem.",
    "pt-BR": "O local da prestação do serviço fica fora do país.",
    sk: "Miesto dodania služby je mimo tuzemska.",
  },
  exempt: {
    ar: "التوريد معفى من الضريبة.",
    cs: "Plnění osvobozené od daně.",
    de: "Die Leistung ist steuerbefreit.",
    en: "The supply is exempt from tax.",
    es: "La prestación está exenta de impuestos.",
    et: "Teenus on maksuvaba.",
    fr: "La prestation est exonérée de taxe.",
    hu: "A szolgáltatás adómentes.",
    lt: "Paslauga neapmokestinama.",
    lv: "Pakalpojums ir atbrīvots no nodokļa.",
    pl: "Świadczenie jest zwolnione z podatku.",
    "pt-BR": "A prestação é isenta de imposto.",
    sk: "Dodanie je oslobodené od dane.",
  },
} satisfies Record<
  Exclude<VatTreatment, "domestic_vat">,
  Record<InvoiceLanguage, string>
>;

const supplyDateLabels = () =>
  ({
    en: INVOICE_PDF_LABELS.en.taxDate,
    cs: INVOICE_PDF_LABELS.cs.taxDate,
    sk: INVOICE_PDF_LABELS.sk.taxDate,
    de: INVOICE_PDF_LABELS.de.taxDate,
    fr: INVOICE_PDF_LABELS.fr.taxDate,
    es: INVOICE_PDF_LABELS.es.taxDate,
    "pt-BR": INVOICE_PDF_LABELS["pt-BR"].taxDate,
    pl: INVOICE_PDF_LABELS.pl.taxDate,
    hu: INVOICE_PDF_LABELS.hu.taxDate,
    et: INVOICE_PDF_LABELS.et.taxDate,
    lv: INVOICE_PDF_LABELS.lv.taxDate,
    lt: INVOICE_PDF_LABELS.lt.taxDate,
    ar: INVOICE_PDF_LABELS.ar.taxDate,
  }) satisfies Record<InvoiceLanguage, string>;

const note = (
  mandated: string,
  translated: Record<InvoiceLanguage, string>,
): LegalNote => ({
  mandated,
  translations: translated,
});

const noLegalNotes = {
  domestic_vat: null,
  not_vat_payer: null,
  reverse_charge: null,
  outside_scope: null,
  exempt: null,
} satisfies Record<VatTreatment, null>;

// Each identifier prints when the party has it. Slovak parties carry a tax ID
// (DIČ) separate from the VAT ID (IČ DPH); zákon 222/2004 Z. z. § 74 ods. 1
// písm. a) and b) require the IČ DPH, practice prints both.
const commonPartyIds = {
  seller: ["registration", "taxId", "vatId"],
  buyer: ["registration", "taxId", "vatId"],
} as const;

export const INVOICE_COUNTRY_PROFILES = {
  // Zákon č. 222/2004 Z. z. o dani z pridanej hodnoty, consolidation in force
  // from 2026-01-01 (slov-lex.sk), § 74 ods. 1.
  SK: {
    issueRequirements: [
      // Obchodný zákonník § 3a ods. 1: obchodné meno, sídlo alebo miesto
      // podnikania, identifikačné číslo (IČO), ak je pridelené, and for a
      // podnikateľ zapísaný v obchodnom registri alebo v inej evidencii the
      // register and číslo zápisu, on every obchodný dokument.
      {
        code: "invoice_seller_name_missing",
        rule: "sk_commercial_code_s3a",
        when: ["always"],
      },
      {
        code: "invoice_seller_address_missing",
        rule: "sk_commercial_code_s3a",
        when: ["always"],
      },
      {
        code: "invoice_seller_registration_id_missing",
        rule: "sk_commercial_code_s3a",
        when: ["always"],
      },
      {
        code: "invoice_seller_register_entry_missing",
        rule: "sk_commercial_code_s3a",
        when: ["always"],
      },
      // § 74 ods. 1 písm. a): the supplier's identifikačné číslo pre daň
      // (IČ DPH). The DIČ is not a § 74 particular.
      {
        code: "invoice_seller_vat_id_missing",
        rule: "sk_vat_act_s74",
        when: ["vat_invoice"],
      },
      // § 74 ods. 1 písm. b): the recipient's name and address.
      {
        code: "invoice_buyer_name_missing",
        rule: "sk_vat_act_s74",
        when: ["vat_invoice"],
      },
      {
        code: "invoice_buyer_address_missing",
        rule: "sk_vat_act_s74",
        when: ["vat_invoice"],
      },
      // § 74 ods. 1 písm. b) and k): the IČ DPH the recipient received the
      // service under, when it pays the tax (prenesenie daňovej povinnosti).
      {
        code: "invoice_buyer_vat_id_missing",
        rule: "sk_vat_act_s74",
        when: ["reverse_charge"],
      },
      // § 74 ods. 1 písm. d): the date of supply, or of the payment an
      // advance invoice is for, where it differs from the issue date; stella
      // states it on every tax document rather than imply it by omission.
      {
        code: "invoice_taxable_supply_date_missing",
        rule: "sk_vat_act_s74",
        when: ["vat_invoice"],
      },
      // § 71 ods. 2: a document that changes the original invoice "osobitne
      // a jednoznačne sa na ňu vzťahuje".
      {
        code: "invoice_original_missing",
        rule: "sk_vat_act_s71",
        when: ["credit_note"],
      },
    ],
    // § 74 ods. 1 písm. i): "výšku dane spolu v eurách".
    vatCurrency: "EUR",
    documentKindHeading: "none",
    domesticTaxIdLabel: null,
    supplyDateLabel: supplyDateLabels(),
    partyIds: commonPartyIds,
    legalNotes: {
      domestic_vat: null,
      // Not prescribed wording; states why no VAT is charged.
      not_vat_payer: note("Dodávateľ nie je platiteľom DPH.", {
        ...NOTE_TRANSLATIONS.not_vat_payer,
        sk: "Dodávateľ nie je platiteľom DPH.",
        en: "The supplier is not a VAT payer.",
        cs: "Dodavatel není plátcem DPH.",
      }),
      // § 74 ods. 1 písm. k): slovná informácia „prenesenie daňovej povinnosti“.
      reverse_charge: note("Prenesenie daňovej povinnosti.", {
        ...NOTE_TRANSLATIONS.reverse_charge,
        sk: "Prenesenie daňovej povinnosti.",
        en: "Reverse charge.",
        cs: "Přenesení daňové povinnosti.",
      }),
      // Not prescribed wording; place of supply outside Slovakia (§ 15 ods. 1).
      outside_scope: note("Miesto dodania služby je mimo tuzemska.", {
        ...NOTE_TRANSLATIONS.outside_scope,
        sk: "Miesto dodania služby je mimo tuzemska.",
        en: "The place of supply of the service is outside the country.",
        cs: "Místo plnění služby je mimo tuzemsko.",
      }),
      // § 74 ods. 1 písm. h): slovná informácia „dodanie je oslobodené od dane“.
      exempt: note("Dodanie je oslobodené od dane.", {
        ...NOTE_TRANSLATIONS.exempt,
        sk: "Dodanie je oslobodené od dane.",
        en: "The supply is exempt from tax.",
        cs: "Dodání je osvobozeno od daně.",
      }),
    },
    exemptionReasonTreatments: ["exempt"],
  },
  // Zákon č. 235/2004 Sb. o dani z přidané hodnoty, version in force from
  // 2026-01-01 (e-Sbírka), § 29.
  CZ: {
    issueRequirements: [
      // Občanský zákoník § 435 odst. 1: every podnikatel states on a business
      // document its jméno a sídlo, its entry in the obchodní rejstřík
      // (oddíl a vložka), another public register or other evidence, and the
      // identifying number (IČO) when one was assigned. An advokát's entry
      // in the Bar's list counts as that other evidence.
      {
        code: "invoice_seller_name_missing",
        rule: "cz_civil_code_s435",
        when: ["always"],
      },
      {
        code: "invoice_seller_address_missing",
        rule: "cz_civil_code_s435",
        when: ["always"],
      },
      {
        code: "invoice_seller_registration_id_missing",
        rule: "cz_civil_code_s435",
        when: ["always"],
      },
      {
        code: "invoice_seller_register_entry_missing",
        rule: "cz_civil_code_s435",
        when: ["always"],
      },
      // § 29 odst. 1 písm. b): the supplier's DIČ on a tax document.
      {
        code: "invoice_seller_vat_id_missing",
        rule: "cz_vat_act_s29",
        when: ["vat_invoice"],
      },
      // § 29 odst. 1 písm. c) and odst. 4: the customer's označení, its name
      // and sídlo.
      {
        code: "invoice_buyer_name_missing",
        rule: "cz_vat_act_s29",
        when: ["vat_invoice"],
      },
      // Zákon o účetnictví § 11 odst. 1 písm. b): an accounting document
      // names the účastníky of the transaction.
      {
        code: "invoice_buyer_name_missing",
        rule: "cz_accounting_act_s11",
        when: ["always"],
      },
      {
        code: "invoice_buyer_address_missing",
        rule: "cz_vat_act_s29",
        when: ["vat_invoice"],
      },
      // § 29 odst. 1 písm. d) with odst. 2 písm. c): the customer's DIČ when
      // "daň odvede zákazník"; odst. 3 písm. b) waives it only when none is
      // assigned, and a customer liable for the tax has one.
      {
        code: "invoice_buyer_vat_id_missing",
        rule: "cz_vat_act_s29",
        when: ["reverse_charge"],
      },
      // § 29 odst. 1 písm. h): the day of the supply, or of the payment an
      // advance invoice is for, where it differs from the issue date; stella
      // states it on every tax document rather than imply it by omission.
      {
        code: "invoice_taxable_supply_date_missing",
        rule: "cz_vat_act_s29",
        when: ["vat_invoice"],
      },
      // § 45 odst. 1 písm. e): a corrective tax document carries the
      // evidenční číslo of the original.
      {
        code: "invoice_original_missing",
        rule: "cz_vat_act_s45",
        when: ["vat_invoice", "credit_note"],
      },
    ],
    // § 29 odst. 1 písm. l): "výši daně; tato daň se uvádí v české měně".
    vatCurrency: "CZK",
    documentKindHeading: "tax_document",
    domesticTaxIdLabel: null,
    supplyDateLabel: supplyDateLabels(),
    partyIds: commonPartyIds,
    legalNotes: {
      domestic_vat: null,
      // Not prescribed wording; states why no VAT is charged.
      not_vat_payer: note("Dodavatel není plátcem DPH.", {
        ...NOTE_TRANSLATIONS.not_vat_payer,
        cs: "Dodavatel není plátcem DPH.",
        en: "The supplier is not a VAT payer.",
        sk: "Dodávateľ nie je platiteľom DPH.",
      }),
      // § 29 odst. 2 písm. c): „daň odvede zákazník“.
      reverse_charge: note("Daň odvede zákazník.", {
        ...NOTE_TRANSLATIONS.reverse_charge,
        cs: "Daň odvede zákazník.",
        en: "The customer accounts for the tax.",
        sk: "Daň odvedie zákazník.",
      }),
      // Not prescribed wording; place of supply outside Czechia.
      outside_scope: note("Plnění není předmětem daně v tuzemsku.", {
        ...NOTE_TRANSLATIONS.outside_scope,
        cs: "Plnění není předmětem daně v tuzemsku.",
        en: "The supply is not subject to domestic tax.",
        sk: "Plnenie nie je predmetom dane v tuzemsku.",
      }),
      // § 29 odst. 2 písm. a): a statement that the supply is exempt.
      exempt: note("Plnění osvobozené od daně.", {
        ...NOTE_TRANSLATIONS.exempt,
        cs: "Plnění osvobozené od daně.",
        en: "Supply exempt from tax.",
        sk: "Plnenie oslobodené od dane.",
      }),
    },
    exemptionReasonTreatments: ["exempt"],
  },
  // Ustawa z dnia 11 marca 2004 r. o podatku od towarów i usług,
  // consolidated text, art. 106e.
  PL: {
    // Art. 106e ust. 1 binds every faktura, an exempt taxpayer's included;
    // art. 106f ust. 1 pkt 1 applies pkt 1-6 to an advance invoice.
    issueRequirements: [
      // Art. 106e ust. 1 pkt 3: names and addresses of the podatnik and the
      // nabywca.
      {
        code: "invoice_seller_name_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      {
        code: "invoice_seller_address_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      // Art. 106e ust. 1 pkt 4: the number the podatnik is identified by for
      // the tax, its NIP.
      {
        code: "invoice_seller_tax_id_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      {
        code: "invoice_buyer_name_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      {
        code: "invoice_buyer_address_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      // Art. 106e ust. 1 pkt 5 with pkt 18: the number the nabywca received
      // the service under when it accounts for the tax („odwrotne
      // obciążenie”).
      {
        code: "invoice_buyer_vat_id_missing",
        rule: "pl_vat_act_art106e",
        when: ["reverse_charge"],
      },
      // Art. 106e ust. 1 pkt 6: the date of the supply or of the payment
      // received, where determined and different from the issue date; stella
      // states it on every invoice rather than imply it by omission.
      {
        code: "invoice_taxable_supply_date_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      // Art. 106e ust. 1 pkt 19: an exempt supply names its legal basis; the
      // treatments are this profile's exemptionReasonTreatments.
      {
        code: "invoice_exemption_reason_missing",
        rule: "pl_vat_act_art106e",
        when: ["always"],
      },
      // Art. 106j ust. 2 pkt 3 lit. a: a faktura korygująca repeats the
      // corrected invoice's art. 106e ust. 1 pkt 1-5 data, its number and
      // issue date among them.
      {
        code: "invoice_original_missing",
        rule: "pl_vat_act_art106j",
        when: ["credit_note"],
      },
    ],
    // Art. 106e ust. 11: kwoty podatku wykazuje się w złotych.
    vatCurrency: "PLN",
    documentKindHeading: "none",
    domesticTaxIdLabel: "NIP",
    supplyDateLabel: supplyDateLabels(),
    // Art. 106e ust. 1 pkt 4 and 5 require the seller's and buyer's NIP.
    partyIds: {
      seller: ["taxId", "vatId"],
      buyer: ["taxId", "vatId"],
    },
    legalNotes: {
      domestic_vat: null,
      // Art. 113 ust. 13 pkt 2 lit. a excludes legal services; the basis is required.
      not_vat_payer: note("Zwolnienie z podatku:", {
        ...NOTE_TRANSLATIONS.exempt,
        pl: "Zwolnienie z podatku:",
        en: "Tax exemption:",
      }),
      // Art. 106e ust. 1 pkt 18 mandates the wording „odwrotne obciążenie”.
      reverse_charge: note("odwrotne obciążenie", {
        ...NOTE_TRANSLATIONS.reverse_charge,
        pl: "odwrotne obciążenie",
      }),
      // Not prescribed wording; the place of supply is outside Poland.
      outside_scope: note(
        "Usługa niepodlegająca opodatkowaniu na terytorium kraju.",
        {
          ...NOTE_TRANSLATIONS.outside_scope,
          pl: "Usługa niepodlegająca opodatkowaniu na terytorium kraju.",
        },
      ),
      // Art. 106e ust. 1 pkt 19 requires the exemption statement and legal basis.
      exempt: note("Zwolnienie z podatku:", {
        ...NOTE_TRANSLATIONS.exempt,
        pl: "Zwolnienie z podatku:",
        en: "Tax exemption:",
      }),
      // Art. 106e ust. 1 pkt 18a does not apply: legal services are not in Annex 15.
    },
    // Art. 106e(1)(19) of the Polish VAT Act (Dz.U. 2025 poz. 775): an invoice
    // for an exempt supply states the provision it is exempt under, also for a
    // seller exempt under art. 113(1) and (9).
    // https://api.sejm.gov.pl/eli/acts/DU/2025/775/text.pdf
    exemptionReasonTreatments: ["exempt", "not_vat_payer"],
  },
  // Council Directive 2006/112/EC. Article 226 lists what a taxable person's
  // VAT invoice carries; a seller outside the VAT system is left to national
  // law, which this profile does not know.
  EU: {
    issueRequirements: [
      // Art. 226 point 5: the full names and addresses of supplier and
      // customer.
      {
        code: "invoice_seller_name_missing",
        rule: "eu_vat_directive_art226",
        when: ["vat_invoice"],
      },
      {
        code: "invoice_seller_address_missing",
        rule: "eu_vat_directive_art226",
        when: ["vat_invoice"],
      },
      // Art. 226 point 3: the supplier's VAT identification number.
      {
        code: "invoice_seller_vat_id_missing",
        rule: "eu_vat_directive_art226",
        when: ["vat_invoice"],
      },
      {
        code: "invoice_buyer_name_missing",
        rule: "eu_vat_directive_art226",
        when: ["vat_invoice"],
      },
      {
        code: "invoice_buyer_address_missing",
        rule: "eu_vat_directive_art226",
        when: ["vat_invoice"],
      },
      // Art. 226 point 4 with point 11a: the customer's VAT identification
      // number where the customer is liable for the tax.
      {
        code: "invoice_buyer_vat_id_missing",
        rule: "eu_vat_directive_art226",
        when: ["reverse_charge"],
      },
      // Art. 226 point 7: the date of supply, or of a payment on account,
      // where it differs from the issue date; stated on every VAT invoice.
      {
        code: "invoice_taxable_supply_date_missing",
        rule: "eu_vat_directive_art226",
        when: ["vat_invoice"],
      },
      // Art. 219: a document that amends the initial invoice refers
      // specifically and unambiguously to it.
      {
        code: "invoice_original_missing",
        rule: "eu_vat_directive_art219",
        when: ["credit_note"],
      },
    ],
    vatCurrency: null,
    documentKindHeading: "none",
    domesticTaxIdLabel: null,
    supplyDateLabel: supplyDateLabels(),
    partyIds: commonPartyIds,
    legalNotes: noLegalNotes,
    exemptionReasonTreatments: ["exempt"],
  },
} as const satisfies Record<InvoiceCountry, InvoiceCountryProfile>;

type InvoiceSellerCountryInput = {
  country: string | null;
  vatId: string | null;
};

/** VAT uses EL for Greece and XI for Northern Ireland, unlike ISO address codes. */
const ADDRESS_COUNTRY_OF_VAT_PREFIX: Readonly<Record<string, string>> = {
  EL: "GR",
  XI: "GB",
};

export const invoiceCountryForVatPrefix = (prefix: string) => {
  const country = prefix.toUpperCase();
  const read = normalizeCountry(
    ADDRESS_COUNTRY_OF_VAT_PREFIX[country] ?? country,
    { spelling: "alpha-2" },
  );
  return read.ok ? read.value.alpha2 : null;
};

/** The seller's recognized address wins over a secondary VAT registration. */
export const invoiceSellerCountryOf = (seller: InvoiceSellerCountryInput) => {
  const address = normalizeCountry(seller.country ?? "", {
    spelling: "alpha-2",
  });
  if (address.ok) {
    return address.value.alpha2;
  }
  return invoiceCountryForVatPrefix(seller.vatId?.trim().slice(0, 2) ?? "");
};

export const invoiceCountryOf = (
  seller: InvoiceSellerCountryInput,
): InvoiceCountry => {
  const country = invoiceSellerCountryOf(seller);
  return country === "SK" || country === "CZ" || country === "PL"
    ? country
    : "EU";
};

export const legalNotesFor = ({
  profile,
  language,
  treatments,
  exemptionReasons = [],
}: {
  profile: InvoiceCountryProfile;
  language: InvoiceLanguage;
  treatments: readonly VatTreatment[];
  exemptionReasons?: readonly string[];
}): { treatment: VatTreatment; text: string }[] => {
  const unique = new Set(treatments);
  const notes: { treatment: VatTreatment; text: string }[] = [];
  for (const treatment of unique) {
    const legalNote = profile.legalNotes[treatment];
    if (legalNote === null) {
      continue;
    }
    const translated = legalNote.translations[language];
    const wording =
      translated === legalNote.mandated
        ? legalNote.mandated
        : `${legalNote.mandated} ${translated}`;
    const reasons = profile.exemptionReasonTreatments.includes(treatment)
      ? exemptionReasons.filter((reason) => reason.trim() !== "")
      : [];
    notes.push({
      treatment,
      text:
        reasons.length === 0
          ? wording
          : `${wording} ${[...new Set(reasons)].join("; ")}`,
    });
  }
  return notes;
};

/** Whether any country prints a legal basis stated for this treatment. */
export const statesExemptionReason = (treatment: VatTreatment): boolean =>
  Object.values(INVOICE_COUNTRY_PROFILES).some(
    (profile: InvoiceCountryProfile) =>
      profile.exemptionReasonTreatments.includes(treatment),
  );
