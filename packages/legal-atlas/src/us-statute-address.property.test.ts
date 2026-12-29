import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { normalizeEli } from "@stll/agent-input";
import { assertProperty } from "@stll/property-testing";

import { MCP_AGENT_INPUT_READERS } from "./agent-input-readers";
import {
  isConcurrentUsCodeSection,
  usCodeWorkIdentifier,
  usSectionIdentity,
} from "./us-code-citations";

const read = (input: string) =>
  normalizeEli(input, MCP_AGENT_INPUT_READERS.eli);

const number = (max: number) => fc.integer({ min: 1, max }).map(String);
const letters = (max: number) =>
  fc.stringMatching(new RegExp(`^[a-z]{0,${String(max)}}$`, "u"));
const joined = (...parts: fc.Arbitrary<string>[]) =>
  fc.tuple(...parts).map((values) => values.join(""));

// The shapes below are the ones both codes are stored under, taken from a
// census of every address of a release of each.
const uscSection = fc.oneof(
  joined(number(9999), letters(2)),
  joined(number(9999), letters(2), fc.constant("-"), number(99), letters(1)),
);
const uscTitle = number(54).map((title) => `/us/usc/t${title}`);
const printedDash = fc.constantFrom("-", "–");
const uscRangeEnd = fc.oneof(
  joined(number(9999), letters(1)),
  joined(number(9999), letters(1), printedDash, number(99)),
  number(999).map((section) => `${section}A`),
);
const usCodeAddress = fc.oneof(
  joined(uscTitle, fc.constant("/s"), uscSection),
  joined(uscTitle, fc.constant("/s"), uscSection, fc.constant("/other")),
  joined(
    uscTitle,
    fc.constant("/s"),
    uscRangeEnd,
    fc.constant("..."),
    uscRangeEnd,
  ),
  joined(
    uscTitle,
    fc.constant("a/pl/"),
    number(117),
    fc.constant("/"),
    number(999),
    fc.constant("/s"),
    number(99),
  ),
);

const cfrTitle = number(50).map(
  (title) => `https://www.ecfr.gov/current/title-${title}`,
);
const cfrSection = joined(number(9999), fc.constant("."), number(9999));
const cfrAddress = fc.oneof(
  joined(
    cfrTitle,
    fc.constant("/appendix-"),
    fc.constantFrom(
      "Appendixes%20A-C%20to%20Subtitle%20A",
      "Appendix%20A%20to%20Chapter%20V",
      "Appendix%20to%20Subchapter%20E%20-%20Temporary%20Regulations",
      "List%20of%20IAAR%20Forms",
    ),
  ),
  joined(cfrTitle, fc.constant("/section-"), cfrSection),
  // A Treasury rule under a paragraph, a temporary rule.
  joined(
    cfrTitle,
    fc.constant("/section-"),
    cfrSection,
    fc.constantFrom("(a)", "(a)(9)", ""),
    fc.constant("-"),
    number(20),
    fc.constantFrom("", "A", "T"),
  ),
  // Sections printed under one heading, and title 41's dashed parts.
  joined(
    cfrTitle,
    fc.constant("/section-"),
    cfrSection,
    fc.constantFrom("-", "%20-%20", "%20through%20"),
    cfrSection,
  ),
  joined(
    cfrTitle,
    fc.constant("/section-"),
    number(302),
    fc.constant("-"),
    cfrSection,
  ),
  joined(
    cfrTitle,
    fc.constant("/part-"),
    fc.oneof(number(1999), fc.constantFrom("0", "15b", "101-21")),
    fc.constantFrom(
      "/appendix-Appendix%20A%20to%20Part%2015b",
      "/appendix-Table%201%20to%20Subpart%20A%20of%20Part%2063",
      "/appendix-Supplement%20No.%202%20to%20Part%20744",
      "/appendix-Appendix%20J%20to%20Article%205(1)",
    ),
  ),
);

const storedAddress = fc.oneof(usCodeAddress, cfrAddress);

/** Other spellings of one address that a caller writes. */
const SPELLINGS = [
  (address: string) => ` ${address} `,
  (address: string) => `${address}/`,
  (address: string) => address.replace(/^\/us\/usc/u, "us/usc"),
  (address: string) => address.replace(/^\/us\/usc\/t/u, "/US/USC/T"),
  (address: string) => address.replace(/^https:\/\/www\./u, "https://"),
  (address: string) => address.replace(/^https:\/\/www\./u, "WWW."),
  (address: string) => address.replace(/^https:/u, "http:"),
  (address: string) =>
    address.startsWith("https:") ? decodeURIComponent(address) : address,
] as const;

describe("US statute addresses as work identifiers", () => {
  test("a stored US address is a fixed point with nothing to report", async () => {
    await assertProperty(
      "a stored US address is a fixed point with nothing to report",
      fc.property(storedAddress, (address) => {
        expect(read(address)).toEqual({ ok: true, value: address });
        if (address.includes("/appendix-")) {
          expect(usSectionIdentity(address).type).toBe("appendix");
        }
      }),
      { numRuns: 1000 },
    );
  });

  test("every spelling of a US address reads back to the stored one", async () => {
    await assertProperty(
      "every spelling of a US address reads back to the stored one",
      fc.property(
        storedAddress,
        fc.constantFrom(...SPELLINGS),
        (address, spell) => {
          expect(read(spell(address))).toMatchObject({
            ok: true,
            value: address,
          });
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a US citation reads to the address its section is stored under", async () => {
    await assertProperty(
      "a US citation reads to the address its section is stored under",
      fc.property(
        fc.oneof(
          joined(uscTitle, fc.constant("/s"), number(9999)),
          joined(cfrTitle, fc.constant("/section-"), cfrSection),
          fc.constantFrom(
            "/us/usc/t42/s1983",
            "/us/usc/t42/s2000e-2",
            "/us/usc/t5/s3598",
          ),
        ),
        (address) => {
          const identity = usSectionIdentity(address);
          if (identity.type !== "section") {
            panic(`Expected a section address: ${address}`);
          }
          const citation = usCodeWorkIdentifier(identity.work);
          const cited = read(citation);
          expect(cited).toMatchObject(
            isConcurrentUsCodeSection(identity.work)
              ? { ok: false }
              : { ok: true, value: address },
          );
          expect(read(`${citation} and /us/usc/t28/s1331`).ok).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });
});
