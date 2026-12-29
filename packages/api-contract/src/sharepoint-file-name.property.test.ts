import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  checkSharepointFileName,
  SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS,
  SHAREPOINT_FILE_NAME_MAX_LENGTH,
  SHAREPOINT_FILE_NAME_PROBLEM,
} from "./sharepoint-file-name";

/** Characters SharePoint allows inside a name, spaces and dots included. */
const ALLOWED = fc.constantFrom(
  ...Array.from(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .-_()[]'&,;=+!#%@{}~$",
  ),
  ...Array.from("àéîõüßçñæøåłžčřšđ"),
  "日",
  "本",
  "€",
  "𝄞",
);

/**
 * A name SharePoint accepts: it starts with `x`, which no reserved name does,
 * and ends with a letter, so neither end is a space or a dot.
 */
const validName = fc
  .array(ALLOWED, { maxLength: SHAREPOINT_FILE_NAME_MAX_LENGTH - 10 })
  .map((characters) => `x${characters.join("")}z`)
  .filter(
    (name) =>
      name.length <= SHAREPOINT_FILE_NAME_MAX_LENGTH - 2 &&
      !name.toLowerCase().includes("_vti_"),
  );

const FORBIDDEN = fc.constantFrom(
  ...SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS,
  "\u0000",
  "\t",
  "\n",
  "\u001f",
  "\u007f",
);

const insertAt = (name: string, at: number, text: string) => {
  const characters = Array.from(name);
  const index = at % (characters.length + 1);
  return [...characters.slice(0, index), text, ...characters.slice(index)].join(
    "",
  );
};

const problemOf = (name: string) => {
  const checked = checkSharepointFileName(name);
  return checked.type === "invalid" ? checked.problem : null;
};

describe("SharePoint file names", () => {
  test("a name of allowed characters with clean ends is accepted as given", async () => {
    await assertProperty(
      "a name of allowed characters with clean ends is accepted as given",
      fc.property(validName, (name) => {
        expect(checkSharepointFileName(name)).toEqual({ type: "valid", name });
      }),
    );
  });

  test("an accepted name holds no forbidden character, edge space or trailing dot", async () => {
    await assertProperty(
      "an accepted name holds no forbidden character, edge space or trailing dot",
      fc.property(fc.string({ unit: "binary", maxLength: 300 }), (name) => {
        const checked = checkSharepointFileName(name);
        if (checked.type === "invalid") {
          return;
        }
        expect(name.length).toBeGreaterThan(0);
        expect(name.length).toBeLessThanOrEqual(
          SHAREPOINT_FILE_NAME_MAX_LENGTH,
        );
        for (const character of SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS) {
          expect(name.includes(character)).toBe(false);
        }
        expect(
          Array.from(name).every((c) => (c.codePointAt(0) ?? 0) >= 0x20),
        ).toBe(true);
        expect(name.startsWith(" ") || name.endsWith(" ")).toBe(false);
        expect(name.endsWith(".")).toBe(false);
      }),
    );
  });

  test("a forbidden character anywhere refuses the name", async () => {
    await assertProperty(
      "a forbidden character anywhere refuses the name",
      fc.property(validName, FORBIDDEN, fc.nat(), (name, character, at) => {
        expect(problemOf(insertAt(name, at, character))).toBe(
          SHAREPOINT_FILE_NAME_PROBLEM.forbiddenCharacter,
        );
      }),
    );
  });

  test("a space at either end or a trailing dot refuses the name", async () => {
    await assertProperty(
      "a space at either end or a trailing dot refuses the name",
      fc.property(validName, fc.integer({ min: 1, max: 3 }), (name, count) => {
        expect(problemOf(`${" ".repeat(count)}${name}`)).toBe(
          SHAREPOINT_FILE_NAME_PROBLEM.edgeSpace,
        );
        expect(problemOf(`${name}${" ".repeat(count)}`)).toBe(
          SHAREPOINT_FILE_NAME_PROBLEM.edgeSpace,
        );
        expect(problemOf(`${name}${".".repeat(count)}`)).toBe(
          SHAREPOINT_FILE_NAME_PROBLEM.trailingDot,
        );
      }),
    );
  });

  test("a name longer than the limit is refused whatever it holds", async () => {
    await assertProperty(
      "a name longer than the limit is refused whatever it holds",
      fc.property(
        fc.string({
          unit: "binary",
          minLength: SHAREPOINT_FILE_NAME_MAX_LENGTH + 1,
          maxLength: SHAREPOINT_FILE_NAME_MAX_LENGTH * 2,
        }),
        (name) => {
          // A surrogate pair counts as two code units, so the string may
          // still be over the limit when its characters are not.
          fc.pre(name.length > SHAREPOINT_FILE_NAME_MAX_LENGTH);
          expect(problemOf(name)).toBe(SHAREPOINT_FILE_NAME_PROBLEM.tooLong);
        },
      ),
    );
  });

  test("reserved names are refused in any case, with or without an extension", async () => {
    await assertProperty(
      "reserved names are refused in any case, with or without an extension",
      fc.property(
        fc.constantFrom(
          "CON",
          "PRN",
          "AUX",
          "NUL",
          ...Array.from({ length: 10 }, (_, digit) => `COM${digit}`),
          ...Array.from({ length: 10 }, (_, digit) => `LPT${digit}`),
        ),
        fc.constantFrom("", ".docx", ".txt.pdf"),
        fc.boolean(),
        (stem, extension, lower) => {
          const name = `${lower ? stem.toLowerCase() : stem}${extension}`;
          expect(problemOf(name)).toBe(
            SHAREPOINT_FILE_NAME_PROBLEM.reservedName,
          );
        },
      ),
    );
    for (const name of [
      ".lock",
      "Desktop.ini",
      "~$Contract.docx",
      "draft_vti_notes.docx",
    ]) {
      expect(problemOf(name), name).toBe(
        SHAREPOINT_FILE_NAME_PROBLEM.reservedName,
      );
    }
  });

  test("an empty name is refused", () => {
    expect(problemOf("")).toBe(SHAREPOINT_FILE_NAME_PROBLEM.empty);
  });
});
