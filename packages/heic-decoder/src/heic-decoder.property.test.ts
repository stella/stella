import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";

import { assertProperty } from "@stll/property-testing";

import {
  createHeicDecoder,
  type HeicPreview,
  type HeicPreviewLimits,
} from "./heic-decoder";

const loadFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../fixtures/${name}`, import.meta.url)));

const SINGLE_FIXTURE = loadFixture("single.heic");
const FIXTURES = [
  SINGLE_FIXTURE,
  loadFixture("alpha.heic"),
  loadFixture("p3.heic"),
  loadFixture("grid.heic"),
] as const;

const LIMITS: HeicPreviewLimits = {
  maxDecodedPixels: 2_000_000,
  maxCanvasPixels: 4_000_000,
  maxOutputPixels: 500_000,
};

const assertValidPreview = (
  result: HeicPreview,
  limits: HeicPreviewLimits,
): void => {
  switch (result.type) {
    case "decoded":
      expect(result.width).toBeGreaterThan(0);
      expect(result.height).toBeGreaterThan(0);
      expect(result.width * result.height).toBeLessThanOrEqual(
        limits.maxOutputPixels,
      );
      expect(result.rgba.byteLength).toBe(result.width * result.height * 4);
      break;
    case "too-large":
    case "unreadable":
      break;
    case "failed":
      expect(typeof result.message).toBe("string");
      break;
  }
};

const FTYP_HEIC = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00,
  0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
]);

describe("HEIC WASM decoder adversarial invariants", () => {
  const decoder = createHeicDecoder();

  test("arbitrary and ftyp-forged bytes never throw across the WASM boundary", async () => {
    const hostileBytes = fc.oneof(
      fc.uint8Array({ maxLength: 1024 }),
      fc.uint8Array({ maxLength: 512 }).map((tail) => {
        const out = new Uint8Array(FTYP_HEIC.length + tail.length);
        out.set(FTYP_HEIC, 0);
        out.set(tail, FTYP_HEIC.length);
        return out;
      }),
    );

    await assertProperty(
      "arbitrary and ftyp-forged bytes never throw across the WASM boundary",
      fc.property(hostileBytes, (bytes) => {
        const result = decoder.decode(bytes, LIMITS);
        assertValidPreview(result, LIMITS);
      }),
      { numRuns: 150 },
    );
  });

  test("arbitrary truncations of real HEIC fixtures never throw and stay bounded", async () => {
    await assertProperty(
      "arbitrary truncations of real HEIC fixtures never throw and stay bounded",
      fc.property(
        fc.integer({ min: 0, max: FIXTURES.length - 1 }),
        fc.integer({ min: 0, max: 10_000 }),
        (fixtureIndex, rawCut) => {
          const source = FIXTURES.at(fixtureIndex) ?? SINGLE_FIXTURE;
          const cut = rawCut % source.length;
          const result = decoder.decode(source.subarray(0, cut), LIMITS);
          assertValidPreview(result, LIMITS);
        },
      ),
      { numRuns: 150 },
    );
  });

  test("mutated HEIC boxes and lengths stay bounded and never poison subsequent decodes", async () => {
    const mutationArb = fc.array(
      fc.record({
        offset: fc.integer({ min: 0, max: 10_000 }),
        patch: fc.constantFrom(
          new Uint8Array([0x00]),
          new Uint8Array([0xff]),
          new Uint8Array([0x00, 0x00, 0x00, 0x00]),
          new Uint8Array([0xff, 0xff, 0xff, 0xff]),
          new Uint8Array([0x7f, 0xff, 0xff, 0xff]),
        ),
      }),
      { minLength: 1, maxLength: 6 },
    );

    await assertProperty(
      "mutated HEIC boxes and lengths stay bounded and never poison subsequent decodes",
      fc.property(
        fc.integer({ min: 0, max: FIXTURES.length - 1 }),
        mutationArb,
        (fixtureIndex, mutations) => {
          const source = FIXTURES.at(fixtureIndex) ?? SINGLE_FIXTURE;
          const mutated = new Uint8Array(source);
          for (const { offset, patch } of mutations) {
            const start = offset % mutated.length;
            for (
              let i = 0;
              i < patch.length && start + i < mutated.length;
              i += 1
            ) {
              const byte = patch.at(i);
              if (byte !== undefined) {
                mutated[start + i] = byte;
              }
            }
          }

          const result = decoder.decode(mutated, LIMITS);
          assertValidPreview(result, LIMITS);
        },
      ),
      { numRuns: 120 },
    );

    // After 120 hostile mutations (including any WASM trap/reload), a valid
    // fixture must still decode cleanly on the same decoder instance.
    const healthy = decoder.decode(SINGLE_FIXTURE, LIMITS);
    expect(healthy.type).toBe("decoded");
    assertValidPreview(healthy, LIMITS);
  });
});
