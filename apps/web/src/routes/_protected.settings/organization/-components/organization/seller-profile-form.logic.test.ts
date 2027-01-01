import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  DEFAULT_INVOICE_LAYOUT,
  INVOICE_LAYOUTS,
  SELLER_PROFILE_TEXT_FIELDS,
} from "@stll/api-contract";
import {
  SELLER_LOGO_INVALID_CODE,
  SELLER_LOGO_INVALID_REASON,
  SELLER_LOGO_MAX_UPLOAD_BYTES,
  SELLER_LOGO_REFUSAL_CODE,
  SELLER_LOGO_UPLOAD_MIME_TYPES,
} from "@stll/api-contract/seller-logo";

import { toAPIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import type { SellerProfile } from "@/lib/organization/seller-profiles";

import {
  SELLER_LOGO_ACCEPT,
  sellerLogoUploadType,
  sellerProfileFormSchema,
  sellerProfilePatch,
} from "./seller-profile-form.logic";

const schema = sellerProfileFormSchema({
  required: "Required",
  invalidField: "Invalid field",
  invalidEmail: "Invalid email",
  invalidIban: "Invalid IBAN",
  invalidBic: "Invalid BIC",
  invalidCurrency: "Invalid currency",
  vatPayerRequiresVatId: "VAT payer needs a VAT ID",
});
const empty = {
  legalName: "  Legal Practice  ",
  registrationId: "",
  vatId: "",
  vatPayer: false,
  addressLine1: "",
  addressLine2: "",
  city: "",
  postalCode: "",
  country: "",
  email: "",
  iban: "",
  bic: "",
  accountNumber: "",
  defaultCurrency: " eur ",
  taxId: "",
  registerEntry: "",
  barRegistration: "",
  footerNotes: "",
  invoiceLayout: DEFAULT_INVOICE_LAYOUT,
} satisfies v.InferInput<typeof schema>;

describe("seller profile form normalization", () => {
  test("trims required fields and omits cleared optional fields from the request", () => {
    const values = v.parse(schema, empty);
    expect(values).toEqual({
      legalName: "Legal Practice",
      defaultCurrency: "EUR",
      vatPayer: false,
      invoiceLayout: DEFAULT_INVOICE_LAYOUT,
    });
    expect(Object.keys(values).toSorted()).toEqual([
      "defaultCurrency",
      "invoiceLayout",
      "legalName",
      "vatPayer",
    ]);
    for (const name of SELLER_PROFILE_TEXT_FIELDS) {
      expect(Object.hasOwn(values, name)).toBe(
        name === "legalName" || name === "defaultCurrency",
      );
    }
  });

  test("normalizes payment details and trims optional text without changing account numbers", () => {
    const values = v.parse(schema, {
      ...empty,
      registrationId: " 001234 ",
      vatId: " CZ001234 ",
      addressLine1: " First street ",
      addressLine2: " Floor 2 ",
      city: " Prague ",
      postalCode: " 110 00 ",
      country: " CZ ",
      iban: "cz33 0100 0000 0000 0297 0297",
      bic: " kombczpp ",
      accountNumber: " 000123/0100 ",
      footerNotes: " Payment within 14 days. ",
    });
    expect(values).toEqual({
      legalName: "Legal Practice",
      defaultCurrency: "EUR",
      vatPayer: false,
      invoiceLayout: DEFAULT_INVOICE_LAYOUT,
      registrationId: "001234",
      vatId: "CZ001234",
      addressLine1: "First street",
      addressLine2: "Floor 2",
      city: "Prague",
      postalCode: "110 00",
      country: "CZ",
      iban: "CZ3301000000000002970297",
      bic: "KOMBCZPP",
      accountNumber: "000123/0100",
      footerNotes: "Payment within 14 days.",
    });
  });

  test("clears whitespace-only optional values", () => {
    for (const name of SELLER_PROFILE_TEXT_FIELDS) {
      if (name === "legalName" || name === "defaultCurrency") {
        continue;
      }
      const result = v.parse(schema, { ...empty, [name]: "  \n " });
      expect(result).toEqual({
        legalName: "Legal Practice",
        defaultCurrency: "EUR",
        vatPayer: false,
        invoiceLayout: DEFAULT_INVOICE_LAYOUT,
      });
      expect(Object.hasOwn(result, name)).toBe(false);
      expect(Object.keys(result).toSorted()).toEqual([
        "defaultCurrency",
        "invoiceLayout",
        "legalName",
        "vatPayer",
      ]);
    }
  });

  test("rejects invalid IBAN checksum, BIC format, currency and blank legal name", () => {
    expect(() =>
      v.parse(schema, { ...empty, iban: "CZ3401000000000002970297" }),
    ).toThrow("Invalid IBAN");
    expect(() => v.parse(schema, { ...empty, bic: "not-a-bic" })).toThrow(
      "Invalid BIC",
    );
    for (const currency of ["EU", "EURO", "12X", ""]) {
      expect(() =>
        v.parse(schema, { ...empty, defaultCurrency: currency }),
      ).toThrow("Invalid currency");
    }
    expect(() => v.parse(schema, { ...empty, legalName: "  " })).toThrow(
      "Required",
    );
  });
});

describe("seller profile VAT payer", () => {
  test("a VAT payer needs a VAT ID; a VAT ID alone does not make one", () => {
    expect(() => v.parse(schema, { ...empty, vatPayer: true })).toThrow(
      "VAT payer needs a VAT ID",
    );
    expect(
      v.parse(schema, { ...empty, vatPayer: true, vatId: " CZ12345678 " }),
    ).toMatchObject({ vatPayer: true, vatId: "CZ12345678" });
    expect(
      v.parse(schema, { ...empty, vatPayer: false, vatId: "CZ12345678" }),
    ).toMatchObject({ vatPayer: false, vatId: "CZ12345678" });
  });

  test("keeps a trimmed reply-to email and refuses one that is not an address", () => {
    expect(
      v.parse(schema, { ...empty, email: "  billing@example.test " }),
    ).toMatchObject({ email: "billing@example.test" });
    const invalid = v.safeParse(schema, { ...empty, email: "not an address" });
    expect(invalid.success).toBe(false);
    expect(invalid.issues?.map((issue) => issue.message)).toContain(
      "Invalid email",
    );
  });
});

describe("seller profile invoice layout", () => {
  test("sends every layout the contract offers, on create and on update", () => {
    for (const invoiceLayout of INVOICE_LAYOUTS) {
      expect(v.parse(schema, { ...empty, invoiceLayout })).toMatchObject({
        invoiceLayout,
      });
    }
  });

  test("refuses a layout the contract does not offer", () => {
    const invalid = v.safeParse(schema, { ...empty, invoiceLayout: "modern" });
    expect(invalid.success).toBe(false);
    expect(invalid.issues?.map((issue) => issue.message)).toContain(
      "Invalid field",
    );
  });
});

describe("seller logo file check", () => {
  const SIZES = [
    { size: 0, accepted: false },
    { size: 1, accepted: true },
    { size: SELLER_LOGO_MAX_UPLOAD_BYTES, accepted: true },
    { size: SELLER_LOGO_MAX_UPLOAD_BYTES + 1, accepted: false },
  ] as const;

  test("accepts exactly the contract's types within its size limit", () => {
    for (const type of SELLER_LOGO_UPLOAD_MIME_TYPES) {
      for (const { size, accepted } of SIZES) {
        expect(sellerLogoUploadType({ type, size })).toBe(
          accepted ? type : null,
        );
      }
    }
  });

  test("refuses any other type at every size", () => {
    for (const type of [
      "",
      "image/webp",
      "image/gif",
      "image/svg",
      "IMAGE/PNG",
      "application/pdf",
    ]) {
      for (const { size } of SIZES) {
        expect(sellerLogoUploadType({ type, size })).toBeNull();
      }
    }
  });

  test("every logo refusal and invalid-upload reason has its own localized message", () => {
    const codes = [
      ...Object.values(SELLER_LOGO_REFUSAL_CODE),
      ...Object.values(SELLER_LOGO_INVALID_REASON).map(
        (reason) => SELLER_LOGO_INVALID_CODE[reason],
      ),
    ];
    const shownMessages = new Set<string>();
    for (const code of codes) {
      const error = toAPIError({
        status: 422,
        value: { code, message: "Server wording" },
      });
      const shown = userErrorFromThrown(error, "Fallback");
      expect(shown).toBe(error.message);
      expect(shown).not.toBe("Fallback");
      expect(shown).not.toBe("Server wording");
      shownMessages.add(shown);
    }
    expect(shownMessages.size).toBe(codes.length);
  });

  test("an unrelated refusal on the logo keeps the generic message", () => {
    for (const code of ["conflict", "seller_profile_not_found"]) {
      const error = toAPIError({
        status: 409,
        value: { code, message: "Server wording" },
      });
      expect(userErrorFromThrown(error, "Fallback")).toBe("Fallback");
    }
  });

  test("the file chooser filters to the same types the check accepts", () => {
    expect(SELLER_LOGO_ACCEPT.split(",")).toEqual([
      ...SELLER_LOGO_UPLOAD_MIME_TYPES,
    ]);
  });
});

describe("seller profile edits", () => {
  const original = {
    legalName: "Legal Practice",
    registrationId: "001234",
    taxId: null,
    vatId: null,
    registerEntry: null,
    barRegistration: null,
    vatPayer: false,
    addressLine1: null,
    addressLine2: null,
    city: "Prague",
    postalCode: null,
    country: null,
    email: null,
    iban: null,
    bic: null,
    accountNumber: null,
    defaultCurrency: "EUR",
    footerNotes: null,
    invoiceLayout: DEFAULT_INVOICE_LAYOUT,
  } satisfies Partial<SellerProfile>;
  const edit = (
    change: Partial<v.InferInput<typeof schema>>,
  ): Record<string, unknown> =>
    sellerProfilePatch({
      original,
      next: v.parse(schema, {
        ...empty,
        registrationId: "001234",
        city: "Prague",
        ...change,
      }),
    });

  test("an edit sends only the fields it changed", () => {
    expect(edit({})).toEqual({});
    expect(edit({ city: "Brno" })).toEqual({ city: "Brno" });
    expect(edit({ vatPayer: true, vatId: "CZ001234" })).toEqual({
      vatPayer: true,
      vatId: "CZ001234",
    });
  });

  test("an emptied field is sent as null", () => {
    expect(edit({ registrationId: " " })).toEqual({ registrationId: null });
  });

  test("every editable text field reaches the request when it changes", () => {
    const legacyBankFields = new Set(["iban", "bic", "accountNumber"]);
    const formatted = new Map<string, string>([
      ["defaultCurrency", "USD"],
      ["email", "office@example.test"],
    ]);
    for (const name of SELLER_PROFILE_TEXT_FIELDS) {
      if (legacyBankFields.has(name)) {
        continue;
      }
      const value = formatted.get(name) ?? "Changed";
      expect(edit({ [name]: value })).toEqual({ [name]: value });
    }
  });
});
