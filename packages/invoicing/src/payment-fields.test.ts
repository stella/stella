import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  compactPaymentDate,
  formatSettlementAccountSummary,
  formatUkSortCode,
  parseSettlementAccountCoordinates,
  parseUsRoutingNumber,
} from "./payment-fields";
import { settlementAccountTransferScheme } from "./transfer-scheme";

const inCalendar = (date: string): boolean =>
  Result.isOk(
    Result.try(() => Temporal.PlainDate.from(date, { overflow: "reject" })),
  );

// 1900 and 2100 are no leap years, 2000 is one.
test.each([1900, 2000, 2023, 2024, 2100])(
  "a payment date in %i is accepted exactly when the calendar has it",
  (year) => {
    for (let month = 0; month <= 13; month += 1) {
      for (let day = 0; day <= 32; day += 1) {
        const compact = `${String(year)}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`;
        const date = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6)}`;
        const parsed = compactPaymentDate(date);
        expect([date, parsed.isOk() ? parsed.value : null]).toEqual([
          date,
          inCalendar(date) ? compact : null,
        ]);
      }
    }
  },
);

test("a payment date in another notation is refused", () => {
  for (const date of ["", "20260514", "14.5.2026", "2026-5-14"]) {
    const parsed = compactPaymentDate(date);
    expect(parsed.isErr() && parsed.error.message).toBe(
      "QR payment due date must use YYYY-MM-DD",
    );
  }
});

describe("settlement account coordinates", () => {
  test("normalizes IBAN coordinates and preserves optional BIC and domestic account number", () => {
    const parsed = parseSettlementAccountCoordinates({
      scheme: "iban",
      iban: "cz65 0800 0000 1920 0014 5399",
      bic: " gibaczpx ",
      accountNumber: " 19-2000145399/0800 ",
    });
    expect(parsed.isOk()).toBe(true);
    if (parsed.isOk()) {
      expect(parsed.value).toEqual({
        scheme: "iban",
        iban: "CZ6508000000192000145399",
        bic: "GIBACZPX",
        accountNumber: "19-2000145399/0800",
      });
      expect(formatSettlementAccountSummary(parsed.value)).toBe(
        "CZ65 0800 0000 1920 0014 5399",
      );
      expect(
        settlementAccountTransferScheme({
          coordinates: parsed.value,
          currency: "CZK",
        }),
      ).toBe("spayd");
    }
  });

  test("rejects invalid IBAN checksum or malformed BIC", () => {
    const badIban = parseSettlementAccountCoordinates({
      scheme: "iban",
      iban: "CZ6508000000192000145398",
    });
    expect(badIban.isErr()).toBe(true);

    const badBic = parseSettlementAccountCoordinates({
      scheme: "iban",
      iban: "DE89370400440532013000",
      bic: "SHORT",
    });
    expect(badBic.isErr()).toBe(true);
  });

  test("derives canonical IBAN from CZ/SK domestic account numbers when seller country is CZ or SK", () => {
    const fromAccountNumber = parseSettlementAccountCoordinates(
      {
        scheme: "iban",
        iban: "",
        accountNumber: "19-2000145399/0800",
      },
      { country: "CZ" },
    );
    expect(fromAccountNumber.isOk()).toBe(true);
    if (fromAccountNumber.isOk()) {
      expect(fromAccountNumber.value).toEqual({
        scheme: "iban",
        iban: "CZ6508000000192000145399",
        bic: null,
        accountNumber: "19-2000145399/0800",
      });
    }

    const fromIbanField = parseSettlementAccountCoordinates(
      {
        scheme: "iban",
        iban: "2918599669/1100",
      },
      { country: "SK" },
    );
    expect(fromIbanField.isOk()).toBe(true);
    if (fromIbanField.isOk()) {
      expect(fromIbanField.value).toEqual({
        scheme: "iban",
        iban: "SK9611000000002918599669",
        bic: null,
        accountNumber: "2918599669/1100",
      });
    }

    // Non-CZ/SK sellers cannot bypass IBAN validation with a domestic string.
    const rejectedForGermany = parseSettlementAccountCoordinates(
      {
        scheme: "iban",
        iban: "19-2000145399/0800",
      },
      { country: "DE" },
    );
    expect(rejectedForGermany.isErr()).toBe(true);

    // Mismatched domestic numbers across iban and accountNumber fields are rejected.
    const mismatched = parseSettlementAccountCoordinates(
      {
        scheme: "iban",
        iban: "19-2000145399/0800",
        accountNumber: "2970297/0100",
      },
      { country: "CZ" },
    );
    expect(mismatched.isErr()).toBe(true);
    if (mismatched.isErr()) {
      expect(mismatched.error.message).toBe(
        "Domestic account number in IBAN field does not match account number",
      );
    }

    // Matching domestic numbers (ignoring formatting whitespace) succeed.
    const matching = parseSettlementAccountCoordinates(
      {
        scheme: "iban",
        iban: "19-2000145399/0800",
        accountNumber: "19 - 2000145399 / 0800",
      },
      { country: "CZ" },
    );
    expect(matching.isOk()).toBe(true);
  });

  test("normalizes UK domestic coordinates and formats sort code", () => {
    const parsed = parseSettlementAccountCoordinates({
      scheme: "uk_domestic",
      sortCode: "20-32-53",
      accountNumber: "1234 5678",
      bic: "barcgb22",
    });
    expect(parsed.isOk()).toBe(true);
    if (parsed.isOk()) {
      expect(parsed.value).toEqual({
        scheme: "uk_domestic",
        sortCode: "203253",
        accountNumber: "12345678",
        bic: "BARCGB22",
      });
      expect(formatUkSortCode("203253")).toBe("20-32-53");
      expect(formatSettlementAccountSummary(parsed.value)).toBe(
        "20-32-53 / 12345678",
      );
      expect(
        settlementAccountTransferScheme({
          coordinates: parsed.value,
          currency: "GBP",
        }),
      ).toBeNull();
    }

    const badSortCode = parseSettlementAccountCoordinates({
      scheme: "uk_domestic",
      sortCode: "20-32-5",
      accountNumber: "12345678",
    });
    expect(badSortCode.isErr()).toBe(true);
  });

  test("normalizes US domestic coordinates and validates ABA routing checksum", () => {
    // 021000021 is a checksum-valid ABA routing number (3*(0+0+0)+7*(2+0+2)+(1+0+1) = 30 % 10 === 0)
    const parsed = parseSettlementAccountCoordinates({
      scheme: "us_domestic",
      routingNumber: "021-000-021",
      accountNumber: "9876543210",
      accountType: "checking",
    });
    expect(parsed.isOk()).toBe(true);
    if (parsed.isOk()) {
      expect(parsed.value).toEqual({
        scheme: "us_domestic",
        routingNumber: "021000021",
        accountNumber: "9876543210",
        accountType: "checking",
        bic: null,
      });
      expect(formatSettlementAccountSummary(parsed.value)).toBe(
        "ABA 021000021 / 9876543210",
      );
      expect(
        settlementAccountTransferScheme({
          coordinates: parsed.value,
          currency: "USD",
        }),
      ).toBeNull();
    }

    expect(parseUsRoutingNumber("021000022").isErr()).toBe(true);
    expect(parseUsRoutingNumber("000000000").isErr()).toBe(true);
    expect(parseUsRoutingNumber("12345").isErr()).toBe(true);
  });
});
