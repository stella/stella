import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";

import { browserApiInvariantViolation, envWebClientSchema } from "@/env-schema";

describe("desktop release URL boundary", () => {
  test("accepts only absolute HTTP(S) URLs supported by anchor sanitization", () => {
    const cases = [
      { accepted: true, value: "https://downloads.example.com/releases" },
      { accepted: true, value: "http://mirror.example.com/releases" },
      { accepted: false, value: "ftp://mirror.example.com/releases" },
      { accepted: false, value: "data:text/plain,release" },
      // oxlint-disable-next-line no-script-url -- fixture: the environment boundary must reject this unsafe protocol
      { accepted: false, value: "javascript:alert(1)" },
    ] as const;

    for (const { accepted, value } of cases) {
      const result = v.safeParse(
        envWebClientSchema.VITE_DESKTOP_RELEASES_BASE_URL,
        value,
      );
      expect(result.success).toBe(accepted);
      if (accepted) {
        expect(sanitizeHref(value)).toBe(value);
      }
    }
  });
});

describe("browser API URL boundary", () => {
  const app = "https://app.example.com";

  test("requires the exact same-origin /api path", () => {
    expect(
      browserApiInvariantViolation({
        browserApiUrl: "https://app.example.com/api",
        publicAppUrl: app,
      }),
    ).toBeNull();
    expect(
      browserApiInvariantViolation({
        browserApiUrl: "https://api.example.com/api",
        publicAppUrl: app,
      }),
    ).not.toBeNull();
    expect(
      browserApiInvariantViolation({
        browserApiUrl: "https://app.example.com/api/",
        publicAppUrl: app,
      }),
    ).not.toBeNull();
    expect(
      browserApiInvariantViolation({
        browserApiUrl: "https://app.example.com/api?x=1",
        publicAppUrl: app,
      }),
    ).not.toBeNull();
  });

  test("allows the feature to remain disabled", () => {
    expect(
      browserApiInvariantViolation({
        browserApiUrl: undefined,
        publicAppUrl: app,
      }),
    ).toBeNull();
  });
});

test("desktop bridge defaults to the local port and accepts only decimal destination ports", () => {
  const schema = envWebClientSchema.VITE_DESKTOP_BRIDGE_PORT;
  expect(v.parse(schema, undefined)).toBe(45_901);
  expect(v.parse(schema, "0001")).toBe(1);
  expect(v.parse(schema, "65535")).toBe(65_535);
  for (const value of ["", "0", "65536", "-1", "1.5", "1e2", " 80", 80]) {
    expect(v.is(schema, value)).toBe(false);
  }
});
