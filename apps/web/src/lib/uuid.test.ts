import { describe, expect, spyOn, test } from "bun:test";

import { Temporal } from "@stll/time";

import {
  createEphemeralId,
  createRandomUuid,
  createRandomValue,
  createUuid,
  createUuidV5,
} from "./uuid";

describe("web-owned UUID generation", () => {
  test("creates ephemeral markers without the secure-context randomUUID API", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const browserCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {
        getRandomValues: browserCrypto.getRandomValues.bind(browserCrypto),
      },
    });
    try {
      const values = Array.from({ length: 100 }, createEphemeralId);
      expect(new Set(values).size).toBe(values.length);
      for (const value of values) {
        expect(value).toMatch(/^[0-9a-f]{32}$/u);
      }
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, "crypto");
      } else {
        Object.defineProperty(globalThis, "crypto", descriptor);
      }
    }
  });

  test("keeps ephemeral markers unique when cryptography is unavailable or blocked", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const blocked = new Error("Browser cryptography blocked");
    const now = spyOn(Temporal.Now, "instant").mockReturnValue(
      Temporal.Instant.fromEpochMilliseconds(1234),
    );
    const random = spyOn(Math, "random").mockReturnValue(0);
    const values: string[] = [];
    try {
      for (const crypto of [
        undefined,
        {},
        {
          getRandomValues: () => {
            throw blocked;
          },
        },
      ]) {
        Object.defineProperty(globalThis, "crypto", {
          configurable: true,
          value: crypto,
        });
        for (let index = 0; index < 100; index += 1) {
          const value = createEphemeralId();
          expect(value).toStartWith("ephemeral-");
          values.push(value);
        }
      }
      expect(new Set(values).size).toBe(values.length);
      expect(createRandomValue).toThrow(blocked);
    } finally {
      now.mockRestore();
      random.mockRestore();
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, "crypto");
      } else {
        Object.defineProperty(globalThis, "crypto", descriptor);
      }
    }
  });

  test("creates unique random version 4 UUIDs for protocol nonces", () => {
    const values = Array.from({ length: 100 }, createRandomUuid);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(value).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
    }
  });
  test("creates monotonically ordered version 7 UUIDs", () => {
    const values = Array.from({ length: 100 }, createUuid);

    expect(new Set(values).size).toBe(values.length);
    for (const [index, value] of values.entries()) {
      expect(value).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      if (index > 0) {
        const previous = values.at(index - 1);
        expect(previous !== undefined && value > previous).toBe(true);
      }
    }
  });

  test("creates RFC 9562 version 5 UUIDs matching standard test vectors", () => {
    const DNS_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    expect(createUuidV5("www.example.com", DNS_NAMESPACE)).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
    expect(createUuidV5("hello.example.com", DNS_NAMESPACE)).toBe(
      "fdda765f-fc57-5604-a269-52a7df8164ec",
    );
    // Multi-block input (> 64 bytes) and UTF-8 bytes pinned against independent RFC 9562 calculation.
    const longInput = "právní-dokument-".repeat(10);
    expect(createUuidV5(longInput, DNS_NAMESPACE)).toBe(
      "bd7469c8-3aaf-54f1-aace-dfc184501d54",
    );
  });

  test("preserves UUIDv7 monotonicity across clock rollback and sub-ms counter overflow", () => {
    const baseMs = 1_800_000_000_000;
    let currentMs = baseMs;
    const now = spyOn(Temporal.Now, "instant").mockImplementation(() =>
      Temporal.Instant.fromEpochMilliseconds(currentMs),
    );
    try {
      const first = createUuid();
      // Simulate clock stepping backward.
      currentMs = baseMs - 5000;
      const burst = [first];
      for (let index = 0; index < 4100; index += 1) {
        burst.push(createUuid());
      }
      expect(new Set(burst).size).toBe(burst.length);
      for (let index = 1; index < burst.length; index += 1) {
        const previous = burst.at(index - 1);
        const current = burst.at(index);
        expect(
          previous !== undefined && current !== undefined && current > previous,
        ).toBe(true);
      }
    } finally {
      now.mockRestore();
    }
  });

  test("creates unique full-entropy hexadecimal values", () => {
    const values = Array.from({ length: 100 }, createRandomValue);

    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(value).toHaveLength(32);
      expect(value).toMatch(/^[0-9a-f]+$/u);
    }
  });
});
