import { toJsonSchema } from "@valibot/to-json-schema";
import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  DESKTOP_DEVICE_NAME_MAX_LENGTH,
  desktopPresenceReportResponseSchema,
  desktopPresenceReportSchema,
  desktopPresenceSchema,
} from "./desktop-presence";
import answerFixture from "./desktop-presence-answer.fixture.json";
import fixture from "./desktop-presence-request.fixture.json";

test("observation timestamps have an explicit text bound", () => {
  const observation = {
    properties: {
      desktop: {
        properties: {
          version: { maxLength: 64 },
          lastSeenAt: { maxLength: 32 },
          deviceName: {
            anyOf: [
              { maxLength: DESKTOP_DEVICE_NAME_MAX_LENGTH },
              { type: "null" },
            ],
          },
        },
      },
    },
  };
  expect(
    toJsonSchema(desktopPresenceSchema, { errorMode: "ignore" }),
  ).toMatchObject({
    oneOf: [
      observation,
      observation,
      observation,
      { properties: { type: { const: "none" } } },
    ],
  });
});

test("the desktop request fixture satisfies the API's report schema", () => {
  expect(v.parse(desktopPresenceReportSchema, fixture)).toEqual(fixture);
});

test("presence reports accept only bounded installation metadata", () => {
  for (const extra of [
    { userId: "other" },
    { organizationId: "other" },
    { lastSeenAt: "2030-01-01T00:00:00.000Z" },
    { name: "device" },
  ]) {
    expect(
      v.safeParse(desktopPresenceReportSchema, { ...fixture, ...extra })
        .success,
    ).toBe(false);
  }
  for (const invalid of [
    { desktopId: "bad" },
    { version: "garbage" },
    { protocol: -1 },
    { protocol: 1.5 },
    { protocol: 2_147_483_648 },
  ]) {
    expect(
      v.safeParse(desktopPresenceReportSchema, { ...fixture, ...invalid })
        .success,
    ).toBe(false);
  }
});

test("a device name is optional, trimmed, bounded and free of control characters", () => {
  const { deviceName: _omitted, ...withoutName } = fixture;
  expect(v.parse(desktopPresenceReportSchema, withoutName)).toEqual(
    withoutName,
  );
  expect(
    v.parse(desktopPresenceReportSchema, {
      ...fixture,
      deviceName: "  Example Laptop ",
    }).deviceName,
  ).toBe("Example Laptop");
  // A name the UI shows cannot reorder it with directional controls.
  expect(
    v.parse(desktopPresenceReportSchema, {
      ...fixture,
      deviceName: "Laptop\u202Efdp\u202C",
    }).deviceName,
  ).toBe("Laptopfdp");
  for (const deviceName of [
    "",
    "   ",
    "x".repeat(DESKTOP_DEVICE_NAME_MAX_LENGTH + 1),
    "Example\nLaptop",
    "Example\u0000",
  ]) {
    expect(
      v.safeParse(desktopPresenceReportSchema, { ...fixture, deviceName })
        .success,
      JSON.stringify(deviceName),
    ).toBe(false);
  }
  expect(
    v.safeParse(desktopPresenceReportSchema, {
      ...fixture,
      deviceName: "x".repeat(DESKTOP_DEVICE_NAME_MAX_LENGTH),
    }).success,
  ).toBe(true);
});

test("each known observation carries its version, protocol and last server observation", () => {
  const desktop = {
    version: fixture.version,
    protocol: fixture.protocol,
    deviceName: fixture.deviceName,
    lastSeenAt: "2026-10-05T08:00:00.000Z",
  };
  expect(v.parse(desktopPresenceSchema, { type: "none" })).toEqual({
    type: "none",
  });
  for (const type of ["current", "outdated", "not_connected"]) {
    expect(v.safeParse(desktopPresenceSchema, { type, desktop }).success).toBe(
      true,
    );
    expect(v.safeParse(desktopPresenceSchema, { type }).success).toBe(false);
  }
  expect(
    v.safeParse(desktopPresenceSchema, { type: "none", desktop }).success,
  ).toBe(false);
});

test("the report answer the desktop reads parses, with or without a release", () => {
  expect(v.parse(desktopPresenceReportResponseSchema, answerFixture)).toEqual(
    answerFixture,
  );
  expect(
    v.safeParse(desktopPresenceReportResponseSchema, {
      reported: true,
      latestVersion: null,
    }).success,
  ).toBe(true);
  expect(
    v.safeParse(desktopPresenceReportResponseSchema, {
      reported: true,
      latestVersion: "latest",
    }).success,
  ).toBe(false);
});
