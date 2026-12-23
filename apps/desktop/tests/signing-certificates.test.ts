import { expect, test } from "bun:test";

import { isExpired } from "../src/mainview/signing-certificates";

test("a certificate is valid through the last day it names", () => {
  const certificate = { expiresOn: "2026-12-23" };

  expect(isExpired(certificate, new Date("2026-12-23T00:00:00Z"))).toBe(false);
  expect(isExpired(certificate, new Date("2026-12-23T23:59:59Z"))).toBe(false);
  expect(isExpired(certificate, new Date("2026-12-24T00:00:00Z"))).toBe(true);
});
