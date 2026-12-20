/**
 * The appendix grammar against every appendix identifier the eCFR lists (see
 * the fixture's provenance). Fails closed: a listed identifier either reads
 * back to a target that composes it byte for byte, under the part it is filed
 * under, or it is in `CFR_APPENDIX_ALIASES` with its reason.
 */

import { describe, expect, test } from "bun:test";

import {
  formatProvisionKey,
  PROVISION_TERM_MAX_BYTES,
} from "@stll/api-contract/provision-key";
import { sha256Hex } from "@stll/sha256/node";

import provenance from "./__fixtures__/cfr-appendix-identifiers.tsv.gz.provenance.json" with { type: "json" };
import {
  cfrAppendixEli,
  cfrAppendixListing,
  parseCanonical,
  parseCfrAppendixIdentifier,
} from "./cfr-appendix";
import { CFR_APPENDIX_ALIASES } from "./cfr-appendix-aliases";
import { appendixRefOf, parseProvisionKey } from "./provision-key";

const bytes = await Bun.file(
  new URL("__fixtures__/cfr-appendix-identifiers.tsv.gz", import.meta.url),
).bytes();

type Listed = { title: number; part: string | null; identifier: string };

const [header, ...lines] = new TextDecoder()
  .decode(Bun.gunzipSync(bytes))
  .trimEnd()
  .split("\n");

const fields = lines.map((line) => line.split("\t"));

const listed: Listed[] = fields.map(
  ([title = "", part = "", identifier = ""]) => ({
    title: Number(title),
    part: part === "" ? null : part,
    identifier,
  }),
);

const rowKey = ({ title, part, identifier }: Listed) =>
  `${String(title)}\t${part ?? ""}\t${identifier}`;

const listedKeys = new Set(listed.map(rowKey));

describe("CFR appendix identifiers as the eCFR lists them", () => {
  test("the fixture is the recorded capture", () => {
    expect(sha256Hex(bytes)).toBe(provenance.sha256);
    expect(provenance.capture).toBe("recorded");
    expect(header).toBe("title\tpart\tidentifier");
    expect(fields.filter((row) => row.length !== 3)).toEqual([]);
    expect(listedKeys.size).toBe(listed.length);
    for (const row of listed) {
      expect(Number.isSafeInteger(row.title)).toBe(true);
      expect(row.identifier).not.toBe("");
    }
  });

  test("every listing fits one passage term and every citable key opens its listed ELI", () => {
    for (const { title, part, identifier } of listed) {
      const work = JSON.stringify([title, part, identifier]);
      expect(Buffer.byteLength(JSON.stringify(`${work}|`))).toBeLessThanOrEqual(
        PROVISION_TERM_MAX_BYTES,
      );
      const target = parseCfrAppendixIdentifier(title, part, identifier);
      const ref = appendixRefOf(work);
      if (target === null) {
        expect(ref).toBeNull();
        continue;
      }
      expect(ref?.workEli).toBe(cfrAppendixEli(target));
      if (ref === null) {
        continue;
      }
      const frame = JSON.stringify(["USA", work]);
      expect(formatProvisionKey(ref)).toBe(frame);
      expect(parseProvisionKey(frame)).toEqual({
        type: "whole-work",
        jurisdiction: "USA",
        workIdentifier: work,
      });
    }
  });

  test("every alias is a listed identifier, once, with a reason", () => {
    const seen = new Set<string>();
    for (const alias of CFR_APPENDIX_ALIASES) {
      const key = rowKey(alias);
      expect({ alias: key, listed: listedKeys.has(key) }).toEqual({
        alias: key,
        listed: true,
      });
      expect(seen.has(key)).toBe(false);
      seen.add(key);
      expect(alias.reason.trim()).not.toBe("");
    }
  });

  test("every listed identifier reads back byte for byte or is an alias", () => {
    const aliased = new Set(CFR_APPENDIX_ALIASES.map(rowKey));
    const unread = listed.filter((row) => {
      const target = parseCfrAppendixIdentifier(
        row.title,
        row.part,
        row.identifier,
      );
      if (target === null) {
        return !aliased.has(rowKey(row));
      }
      const listing = cfrAppendixListing(target);
      expect({ ...listing, title: row.title }).toEqual({
        title: row.title,
        part: row.part,
        identifier: row.identifier,
      });
      return false;
    });
    expect(unread.map(rowKey)).toEqual([]);
  });

  test("a citation of each citable alias reaches that alias", () => {
    for (const alias of CFR_APPENDIX_ALIASES) {
      if (alias.canonical === null) {
        expect(
          parseCfrAppendixIdentifier(alias.title, alias.part, alias.identifier),
        ).toBeNull();
        continue;
      }
      const target = parseCanonical(alias.title, alias.part, alias.canonical);
      expect({ alias: rowKey(alias), target }).not.toEqual({
        alias: rowKey(alias),
        target: null,
      });
      if (target === null) {
        continue;
      }
      expect(
        rowKey({ title: alias.title, ...cfrAppendixListing(target) }),
      ).toBe(rowKey(alias));
      expect(
        parseCfrAppendixIdentifier(alias.title, alias.part, alias.identifier),
      ).toEqual(target);
    }
  });

  test("each listed appendix has its own address, as the corpus stores it", () => {
    const addresses = new Map<string, string>();
    for (const row of listed) {
      const target = parseCfrAppendixIdentifier(
        row.title,
        row.part,
        row.identifier,
      );
      if (target === null) {
        continue;
      }
      const title = `https://www.ecfr.gov/current/title-${String(row.title)}`;
      const appendix = `appendix-${encodeURIComponent(row.identifier)}`;
      const eli = cfrAppendixEli(target);
      expect(eli).toBe(
        row.part === null
          ? `${title}/${appendix}`
          : `${title}/part-${encodeURIComponent(row.part)}/${appendix}`,
      );
      expect(addresses.get(eli)).toBeUndefined();
      addresses.set(eli, rowKey(row));
    }
  });
});
