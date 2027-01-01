import { describe, expect, test } from "bun:test";

import { parseSettlementAccountCoordinates } from "@stll/invoicing";

import {
  columnsFromCoordinates,
  coordinatesFromSettlementSnapshot,
  snapshotFromSettlementAccount,
} from "./settlement-accounts";

describe("settlement account coordinate column mapping", () => {
  test("round-trips IBAN coordinates through columns and snapshot", () => {
    const parsed = parseSettlementAccountCoordinates({
      scheme: "iban",
      iban: "CZ65 0800 0000 1920 0014 5399",
      bic: "gibaczpx",
      accountNumber: "19-2000145399/0800",
    }).unwrap();
    const cols = columnsFromCoordinates(parsed);
    const snapshot = snapshotFromSettlementAccount({
      ...cols,
      bankName: "Ceska sporitelna",
    });
    expect(snapshot).toEqual({
      settlementScheme: "iban",
      settlementIban: "CZ6508000000192000145399",
      settlementBic: "GIBACZPX",
      settlementAccountNumber: "19-2000145399/0800",
      settlementSortCode: null,
      settlementRoutingNumber: null,
      settlementAccountType: null,
      settlementBankName: "Ceska sporitelna",
    });
    expect(coordinatesFromSettlementSnapshot(snapshot)).toEqual(parsed);
  });

  test("round-trips UK domestic coordinates through columns and snapshot", () => {
    const parsed = parseSettlementAccountCoordinates({
      scheme: "uk_domestic",
      sortCode: "20-32-53",
      accountNumber: "12345678",
      bic: "BARCGB22",
    }).unwrap();
    const cols = columnsFromCoordinates(parsed);
    const snapshot = snapshotFromSettlementAccount({
      ...cols,
      bankName: "Barclays",
    });
    expect(snapshot).toEqual({
      settlementScheme: "uk_domestic",
      settlementIban: null,
      settlementBic: "BARCGB22",
      settlementAccountNumber: "12345678",
      settlementSortCode: "203253",
      settlementRoutingNumber: null,
      settlementAccountType: null,
      settlementBankName: "Barclays",
    });
    expect(coordinatesFromSettlementSnapshot(snapshot)).toEqual(parsed);
  });

  test("round-trips US domestic coordinates through columns and snapshot", () => {
    const parsed = parseSettlementAccountCoordinates({
      scheme: "us_domestic",
      routingNumber: "021000021",
      accountNumber: "9876543210",
      accountType: "checking",
    }).unwrap();
    const cols = columnsFromCoordinates(parsed);
    const snapshot = snapshotFromSettlementAccount({
      ...cols,
      bankName: "First National",
    });
    expect(snapshot).toEqual({
      settlementScheme: "us_domestic",
      settlementIban: null,
      settlementBic: null,
      settlementAccountNumber: "9876543210",
      settlementSortCode: null,
      settlementRoutingNumber: "021000021",
      settlementAccountType: "checking",
      settlementBankName: "First National",
    });
    expect(coordinatesFromSettlementSnapshot(snapshot)).toEqual(parsed);
  });
});
