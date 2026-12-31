import { describe, expect, test } from "bun:test";

import {
  openReaderAddress,
  sealReaderAddress,
} from "@stll/api-contract/reader-address-seal";

const SECRET = "current-origin-value-0123456789abcdef";
const PREVIOUS = "previous-origin-value-0123456789abcdef";
const NOW = Date.UTC(2026, 11, 30, 12);
const ADDRESS = "203.0.113.7";

const sealAt = (nowMs: number, address = ADDRESS, secret = SECRET) =>
  sealReaderAddress({ address, nowMs, secret });
const openNow = (seal: string | null, secrets: readonly string[] = [SECRET]) =>
  openReaderAddress({ nowMs: NOW, seal, secrets });

describe("the sealed address of a page's reader", () => {
  test.each([
    ADDRESS,
    "2001:db8::7",
    "2001:0DB8:abcd:1234:ffff:ffff:ffff:ffff",
    "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255",
  ])("%s opens as it was sealed", (address) => {
    expect(openNow(sealAt(NOW, address))).toBe(address);
  });

  test("opens under the current and the previous value", () => {
    for (const secret of [SECRET, PREVIOUS]) {
      const seal = sealAt(NOW, ADDRESS, secret);
      expect(openNow(seal, [SECRET, PREVIOUS])).toBe(ADDRESS);
    }
  });

  test("stays shut without its value", () => {
    expect(openNow(sealAt(NOW), [PREVIOUS])).toBeNull();
    expect(openNow(sealAt(NOW), [])).toBeNull();
  });

  test.each([
    [60_000, ADDRESS],
    [60_001, null],
    [-60_000, ADDRESS],
    [-60_001, null],
  ])("%d ms after sealing it opens as %p", (ageMs, opened) => {
    expect(openNow(sealAt(NOW - ageMs))).toBe(opened);
  });

  test("stays shut when any one of its bytes is another", () => {
    const seal = Buffer.from(sealAt(NOW), "base64url");
    for (const index of seal.keys()) {
      const changed = Buffer.from(seal);
      changed.writeUInt8((changed.readUInt8(index) + 1) % 256, index);
      expect(openNow(changed.toString("base64url"))).toBeNull();
    }
  });

  test.each([
    null,
    "",
    ADDRESS,
    "a",
    "A".repeat(38),
    "A".repeat(100_000),
    "ä".repeat(60),
    `${sealAt(NOW)}=`,
    `${sealAt(NOW)}, ${sealAt(NOW)}`,
  ])("a value that is no seal opens as nothing", (value) => {
    expect(openNow(value)).toBeNull();
  });

  test.each(["", "unknown", "203.0.113", "fe80::1%eth0", "203.0.113.7, ::1"])(
    "a sealed %p is no address",
    (address) => {
      expect(openNow(sealAt(NOW, address))).toBeNull();
    },
  );

  test("shows no address and is another one each time", () => {
    const seals = Array.from({ length: 50 }, () => sealAt(NOW));
    expect(new Set(seals).size).toBe(seals.length);
    for (const seal of seals) {
      expect(Buffer.from(seal, "base64url").toString("latin1")).not.toContain(
        ADDRESS,
      );
    }
  });
});
