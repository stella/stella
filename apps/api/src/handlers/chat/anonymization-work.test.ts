import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";

import {
  createChatThirdPartyBoundary,
  deanonymizeFromBoundary,
  deanonymizeUnknownStringsFromBoundary,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import { toSafeId } from "@/api/lib/branded-types";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { protectValuesForAnonymization } from "@/api/mcp/field-markers";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const MEMBER = /Member \d+x/giu;

/** Recognises each member however it is written, all under one number per
 *  member. */
const recogniseMembers: typeof anonymizeTextFields = async ({ fields }) => {
  const redactionMap = new Map<string, string>();
  const placeholders = new Map<string, string>();
  const redacted = fields.map((field) =>
    field.replace(MEMBER, (written) => {
      const member = written.toLowerCase();
      const placeholder =
        placeholders.get(member) ?? `[PERSON_${String(placeholders.size + 1)}]`;
      if (!placeholders.has(member)) {
        placeholders.set(member, placeholder);
        redactionMap.set(placeholder, written);
      }
      return placeholder;
    }),
  );
  return await Promise.resolve(
    Result.ok({
      entityCount: redactionMap.size,
      fields: redacted,
      redactionMap,
    }),
  );
};

const createBoundary = () => {
  const boundary = createChatThirdPartyBoundary({
    anonymizationScopeId: "workspace-A",
    anonymizeFields: recogniseMembers,
    organizationId: toSafeId<"organization">(
      "11111111-1111-4111-8111-111111111111",
    ),
    scopedDb: createScopedDbMock({}).scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations: [],
  });
  return boundary.type === "anonymized"
    ? boundary
    : panic("Expected an anonymized boundary");
};

const numbered = (count: number, textOf: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => textOf(index));

/** `text` with the letters picked by the bits of `index` in capitals, so each
 *  index below 64 spells it its own way. */
const spelledAs = (text: string, index: number): string =>
  Array.from(text.toLowerCase(), (letter, at) =>
    Math.floor(index / 2 ** at) % 2 === 1 ? letter.toUpperCase() : letter,
  ).join("");

/** Every way to go through a map. */
const WALKS = [
  Symbol.iterator,
  "entries",
  "forEach",
  "keys",
  "values",
] as const;

/** The entries of every map a walk of it was begun on during `run`. */
const entriesWalked = async (run: () => Promise<unknown>): Promise<number> => {
  let walked = 0;
  const spies = WALKS.map((method) => {
    const original = Map.prototype[method];
    return spyOn(Map.prototype, method).mockImplementation(function walk(
      this: Map<unknown, unknown>,
      ...args: unknown[]
    ) {
      walked += this.size;
      const result: unknown = Reflect.apply(original, this, args);
      return result;
    });
  });
  try {
    await run();
    return walked;
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
};

/** Each prepares or restores `count` texts that hold `count` values, and
 *  answers what came back beside what must. */
const WORK = {
  "fields that each hold a value": async (count: number) => {
    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({
        boundary: createBoundary(),
        value: numbered(count, (index) => `Dopis pro Member ${index}x`),
      }),
    );
    return {
      expected: numbered(count, (index) => `Dopis pro [PERSON_${index + 1}]`),
      received: prepared,
    };
  },
  "fields that each write a placeholder their own way": async (
    count: number,
  ) => {
    const boundary = createBoundary();
    boundary.redactionMap.set("[PERSON_1]", "Member 1x");
    const value = numbered(
      count,
      (index) => `Dopis ${"\\".repeat(index)}[PERSON_1]`,
    );
    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({
        boundary,
        encodeClaimedPlaceholders: true,
        value,
      }),
    );
    return {
      expected: value,
      received: deanonymizeUnknownStringsFromBoundary(boundary, prepared),
    };
  },
  "fields that each hold a protected value": async (count: number) => {
    const values = numbered(count, (index) => `[PERSON_${index + 1}]`);
    const hidden = Result.unwrap(
      protectValuesForAnonymization({ fields: values, values }),
    );
    return await Promise.resolve({
      expected: values,
      received: Result.unwrap(hidden.restore(hidden.fields)),
    });
  },
  "keys that differ only in their spelling": async (count: number) => {
    const boundary = createBoundary();
    const keys = numbered(count, (index) => spelledAs("member 7x", index));
    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({
        boundary,
        value: Object.fromEntries(keys.map((key) => [key, true])),
      }),
    );
    return {
      expected: keys,
      received: Object.keys(prepared ?? {}).map((text) =>
        deanonymizeFromBoundary({ boundary, text }),
      ),
    };
  },
  "values restored beside literal placeholders": async (count: number) => {
    const boundary = createBoundary();
    for (let index = 1; index <= count; index += 1) {
      boundary.redactionMap.set(`[PERSON_${index}]`, `Member ${index}x`);
      boundary.literalPlaceholderAliases.set(
        `[LITERAL_PLACEHOLDER_${index}]`,
        `[DATE_${index}]`,
      );
    }
    return await Promise.resolve({
      expected: "Member 1x",
      received: deanonymizeFromBoundary({ boundary, text: "[PERSON_1]" }),
    });
  },
} as const satisfies Record<
  string,
  (count: number) => Promise<{ expected: unknown; received: unknown }>
>;

describe("the values are read once for all the texts", () => {
  for (const [texts, work] of Object.entries(WORK)) {
    test(texts, async () => {
      const { expected, received } = await work(32);
      expect(received).toEqual(expected);

      const few = await entriesWalked(async () => {
        await work(16);
      });
      const twice = await entriesWalked(async () => {
        await work(32);
      });

      expect(few).toBeGreaterThan(0);
      expect(twice).toBeLessThanOrEqual(few * 2.5);
    });
  }
});
