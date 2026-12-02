import { expect, test } from "bun:test";

import { getDefaultDesktopRegistry } from "./default-registry";

test("saved practice jurisdiction selects its enabled domestic registry, not the EU registry", () => {
  expect(
    getDefaultDesktopRegistry({
      registries: [
        { id: "vies", name: "VIES" },
        { id: "ares", name: "ARES" },
      ],
      practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
    }),
  ).toBe("ares");
});

test("multiple domestic registries require an explicit choice irrespective of order", () => {
  for (const registries of [
    [
      { id: "ares", name: "ARES" },
      { id: "orsr", name: "ORSR" },
    ],
    [
      { id: "orsr", name: "ORSR" },
      { id: "ares", name: "ARES" },
    ],
  ] as const) {
    expect(
      getDefaultDesktopRegistry({
        registries: [...registries],
        practiceJurisdictions: [
          { countryCode: "CZ", isPrimary: false },
          { countryCode: "SK", isPrimary: false },
        ],
      }),
    ).toBeNull();
  }
});

test("the saved primary practice jurisdiction takes precedence among domestic registries", () => {
  expect(
    getDefaultDesktopRegistry({
      registries: [
        { id: "ares", name: "ARES" },
        { id: "orsr", name: "ORSR" },
        { id: "vies", name: "VIES" },
      ],
      practiceJurisdictions: [
        { countryCode: "CZ", isPrimary: false },
        { countryCode: "SK", isPrimary: true },
      ],
    }),
  ).toBe("orsr");
});

test("conflicting primary jurisdictions still require an explicit choice", () => {
  expect(
    getDefaultDesktopRegistry({
      registries: [
        { id: "ares", name: "ARES" },
        { id: "orsr", name: "ORSR" },
      ],
      practiceJurisdictions: [
        { countryCode: "CZ", isPrimary: true },
        { countryCode: "SK", isPrimary: true },
      ],
    }),
  ).toBeNull();
});

test("a supplementary register defers to its jurisdiction's primary register", () => {
  const practiceJurisdictions = [
    { countryCode: "SK", isPrimary: true },
  ] as const;
  expect(
    getDefaultDesktopRegistry({
      registries: [
        { id: "rpo", name: "RPO" },
        { id: "orsr", name: "ORSR" },
      ],
      practiceJurisdictions,
    }),
  ).toBe("orsr");
  expect(
    getDefaultDesktopRegistry({
      registries: [{ id: "rpo", name: "RPO" }],
      practiceJurisdictions,
    }),
  ).toBe("rpo");
});

test("absent or disabled domestic registry does not acquire a default", () => {
  expect(
    getDefaultDesktopRegistry({
      registries: [{ id: "vies", name: "VIES" }],
      practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
    }),
  ).toBeNull();
  expect(
    getDefaultDesktopRegistry({
      registries: [{ id: "ares", name: "ARES" }],
      practiceJurisdictions: [],
    }),
  ).toBeNull();
});

test("selecting a US registry by default still requires EDGAR", () => {
  const practiceJurisdictions = [
    { countryCode: "US", isPrimary: true },
  ] as const;
  const registries = [
    { id: "us-fdic", name: "FDIC BankFind" },
    { id: "gleif", name: "GLEIF" },
  ] as const;
  expect(
    getDefaultDesktopRegistry({ registries, practiceJurisdictions }),
  ).toBeNull();
  expect(
    getDefaultDesktopRegistry({
      registries: [...registries, { id: "edgar", name: "SEC EDGAR" }],
      practiceJurisdictions,
    }),
  ).toBe("edgar");
});
