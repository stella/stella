import { expect, test } from "bun:test";
import * as v from "valibot";

import { microsoft365CapabilitySet } from "@stll/api-contract/microsoft365";

import {
  boundGrantedScope,
  capabilityEnabled,
  consentedScopes,
  delegatedReadScopes,
  delegatedScopes,
  grantedCapabilities,
} from "@/api/lib/auth/microsoft365/capabilities";

test("calendar consent requests only the selected read capability", () => {
  expect(delegatedReadScopes(["calendar.read"])).toBe(
    "offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Calendars.Read",
  );
  expect(delegatedReadScopes(["files.read", "calendar.read"])).toBe(
    "offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Files.Read.All https://graph.microsoft.com/Sites.Read.All https://graph.microsoft.com/Calendars.Read",
  );
});

test("scope normalization requires every scope of a capability", () => {
  expect(grantedCapabilities("calendars.read sites.read.all")).toEqual([
    "calendar.read",
  ]);
  expect(
    grantedCapabilities(
      "https://graph.microsoft.com/Sites.Read.All files.read.all CALENDARS.READ Mail.Send",
    ),
  ).toEqual(["files.read", "calendar.read"]);
});

test("selective calendar policy cannot request or retain disabled file and write grants", () => {
  const policy = {
    sharepointConnectionEnabled: false,
    microsoft365CalendarReadEnabled: true,
    sharepointFileWriteEnabled: false,
  };
  expect(capabilityEnabled(policy, "files.read")).toBe(false);
  expect(capabilityEnabled(policy, "calendar.read")).toBe(true);
  expect(
    delegatedScopes({
      requested: ["calendar.read"],
      grantedScope: "Files.Read.All Sites.Read.All Calendars.Read Mail.Send",
      policy,
    }),
  ).toBe(
    "offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Calendars.Read",
  );
});

test("provider grants stay below the pending request and current policy", () => {
  const requestedScope = delegatedReadScopes(["files.read", "calendar.read"]);
  const provider = "Calendars.Read Files.Read.All Sites.Read.All Mail.Send";
  const policy = {
    sharepointConnectionEnabled: false,
    microsoft365CalendarReadEnabled: true,
    sharepointFileWriteEnabled: false,
  };
  expect(
    grantedCapabilities(
      consentedScopes({ providerScope: provider, requestedScope, policy }),
    ),
  ).toEqual(["calendar.read"]);
  expect(
    boundGrantedScope({
      ceiling: delegatedReadScopes(["files.read"]),
      returned: provider,
    }),
  ).toBe("Files.Read.All Sites.Read.All");
  expect(
    grantedCapabilities(
      consentedScopes({
        providerScope: "Sites.Read.All",
        requestedScope: delegatedReadScopes(["files.read"]),
        policy: {
          sharepointConnectionEnabled: true,
          microsoft365CalendarReadEnabled: true,
          sharepointFileWriteEnabled: false,
        },
      }),
    ),
  ).toEqual([]);
});

test("an omitted provider scope inherits only this exchange's requested read scopes", () => {
  const requestedScope = delegatedReadScopes(["calendar.read"]);
  expect(
    consentedScopes({
      providerScope: undefined,
      requestedScope,
      policy: {
        sharepointConnectionEnabled: true,
        microsoft365CalendarReadEnabled: true,
        sharepointFileWriteEnabled: false,
      },
    }),
  ).toBe(requestedScope);
});

test("absent policy never enables or retains a delegated read capability", () => {
  const requestedScope = delegatedReadScopes(["files.read", "calendar.read"]);
  for (const policy of [null, undefined]) {
    expect(capabilityEnabled(policy, "files.read")).toBe(false);
    expect(capabilityEnabled(policy, "calendar.read")).toBe(false);
    expect(
      grantedCapabilities(
        consentedScopes({
          policy,
          providerScope: requestedScope,
          requestedScope,
        }),
      ),
    ).toEqual([]);
  }
});

test("writing files needs both opt-ins and its own scope", () => {
  const readOnly = {
    sharepointConnectionEnabled: true,
    microsoft365CalendarReadEnabled: false,
    sharepointFileWriteEnabled: false,
  };
  const write = { ...readOnly, sharepointFileWriteEnabled: true };
  expect(capabilityEnabled(readOnly, "files.readwrite")).toBe(false);
  expect(capabilityEnabled(write, "files.readwrite")).toBe(true);
  expect(
    capabilityEnabled(
      { ...write, sharepointConnectionEnabled: false },
      "files.readwrite",
    ),
  ).toBe(false);
  expect(
    grantedCapabilities("Files.Read.All Sites.Read.All Files.ReadWrite.All"),
  ).toEqual(["files.read", "files.readwrite"]);
  expect(grantedCapabilities("Files.Read.All Sites.Read.All")).toEqual([
    "files.read",
  ]);
});

test("with writing off the write scope is neither requested nor retained", () => {
  const grantedScope = "Files.Read.All Sites.Read.All Files.ReadWrite.All";
  const policy = {
    sharepointConnectionEnabled: true,
    microsoft365CalendarReadEnabled: false,
    sharepointFileWriteEnabled: false,
  };
  expect(
    delegatedScopes({ requested: ["files.readwrite"], grantedScope, policy }),
  ).toBe(
    "offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Files.Read.All https://graph.microsoft.com/Sites.Read.All",
  );
  expect(
    delegatedScopes({
      requested: ["files.readwrite"],
      grantedScope: null,
      policy: { ...policy, sharepointFileWriteEnabled: true },
    }),
  ).toBe(
    "offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Files.ReadWrite.All",
  );
});

test("a capability set grants writing files only beside reading them", () => {
  expect(v.is(microsoft365CapabilitySet, ["files.readwrite"])).toBe(false);
  expect(
    v.is(microsoft365CapabilitySet, ["files.read", "files.readwrite"]),
  ).toBe(true);
  expect(v.is(microsoft365CapabilitySet, ["calendar.read"])).toBe(true);
});
