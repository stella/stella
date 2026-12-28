import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  inviteDraft,
  isInviteList,
  takeInviteText,
} from "./invite-addresses.logic";

const read = (raw: string, addresses: readonly string[] = []) =>
  takeInviteText(inviteDraft(addresses), raw);

describe("reading a list of people", () => {
  test.each([
    [
      "ana@firm.example, ben@firm.example",
      ["ana@firm.example", "ben@firm.example"],
    ],
    [
      "ana@firm.example\nben@firm.example\r\n",
      ["ana@firm.example", "ben@firm.example"],
    ],
    [
      "ana@firm.example ben@firm.example",
      ["ana@firm.example", "ben@firm.example"],
    ],
    [
      "Ana <Ana@Firm.example>; Ben Black <ben@firm.example>",
      ["ana@firm.example", "ben@firm.example"],
    ],
    [
      "Black, Ben <ben@firm.example>; ana@firm.example",
      ["ben@firm.example", "ana@firm.example"],
    ],
    [
      '"Black, Ben" <ben@firm.example>, ana@firm.example',
      ["ben@firm.example", "ana@firm.example"],
    ],
    ['"Former <old@firm.example>" <new@firm.example>', ["new@firm.example"]],
    ['"Black; Ben" <ben@firm.example>', ["ben@firm.example"]],
    ["Jan Black, Ph.D., LL.M. <jan@firm.example>", ["jan@firm.example"]],
    ["Ben Black\tben@firm.example", ["ben@firm.example"]],
  ])("%p", (raw, addresses) => {
    expect(read(raw)).toEqual({
      addresses,
      invalid: [],
      repeated: [],
      text: "",
    });
  });

  test("what is no address stays in the field, to be put right", () => {
    expect(read("ana@firm.example, ben@firm, carl")).toEqual({
      addresses: ["ana@firm.example"],
      invalid: ["ben@firm", "carl"],
      repeated: [],
      text: "ben@firm, carl",
    });
    expect(read("Ben <ben@firm>").invalid).toEqual(["ben@firm"]);
  });

  test.each([
    ["Ana <ana@firm.example>, ben.firm.example", "ben.firm.example"],
    ["ben.firm.example, Ana <ana@firm.example>", "ben.firm.example"],
    ["Ana <ana@firm.example>, Ben", "Ben"],
    ["ana@firm.example\tben.firm.example", "ben.firm.example"],
    ["ana@firm.example\tben@firm", "ben@firm"],
    ["ana@firm.example\tBen <ben>", "ben"],
    ["<ben>, Ana <ana@firm.example>", "ben"],
    ["ana@firm.example, Ben <>", "<>"],
  ])("beside an address, %p still says what it could not read", (raw, left) => {
    const draft = read(raw);
    expect(draft.addresses).toEqual(["ana@firm.example"]);
    expect(draft.invalid).toEqual([left]);
  });

  test("an address entered again is named and listed once", () => {
    const draft = read("ANA@firm.example, ben@firm.example, ben@firm.example", [
      "ana@firm.example",
    ]);
    expect(draft.addresses).toEqual(["ana@firm.example", "ben@firm.example"]);
    expect(draft.repeated).toEqual(["ana@firm.example", "ben@firm.example"]);
    expect(draft.text).toBe("");
  });

  test("a part of an address is pasted as text, a list is read", () => {
    expect(isInviteList("@firm.example")).toBe(false);
    expect(isInviteList("ana")).toBe(false);
    expect(isInviteList("ana@firm.example")).toBe(true);
    expect(isInviteList("ana@firm, ben@firm")).toBe(true);
  });

  const word = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/u);
  const address = fc
    .tuple(word, word)
    .map(([name, host]) => `${name}@${host}.example`);
  const written = fc
    .tuple(address, word, fc.nat(3))
    .map(([email, name, shape]) => ({
      email,
      text:
        [email, `<${email}>`, `${name} <${email}>`, `"${name}, x" <${email}>`][
          shape
        ] ?? email,
    }));

  test("every address of a pasted list is listed, however it is written", async () => {
    await assertProperty(
      "every address of a pasted list is listed, however it is written",
      fc.property(
        fc.array(written, { minLength: 1, maxLength: 12 }),
        fc.constantFrom(", ", "; ", "\n", "\r\n", "\t"),
        (people, separator) => {
          const draft = read(people.map(({ text }) => text).join(separator));
          expect(new Set(draft.addresses)).toEqual(
            new Set(people.map(({ email }) => email)),
          );
          expect(draft.addresses.length).toBe(new Set(draft.addresses).size);
          expect(draft.invalid).toEqual([]);
        },
      ),
    );
  });

  test("every entry of a mixed list is listed or left to be put right", async () => {
    const broken = fc
      .tuple(word, word, fc.boolean())
      .map(([name, host, signed]) => ({
        email: null,
        text: signed ? `${name}@${host}` : `${name}.${host}.example`,
      }));
    await assertProperty(
      "every entry of a mixed list is listed or left to be put right",
      fc.property(
        fc.array(fc.oneof(written, broken), { minLength: 1, maxLength: 12 }),
        fc.constantFrom(", ", "; ", "\n", "\r\n", "\t"),
        (people, separator) => {
          const draft = read(people.map(({ text }) => text).join(separator));
          const listed = people.flatMap(({ email }) => email ?? []);
          const left = people.flatMap(({ email, text }) =>
            email === null ? [text] : [],
          );
          expect(new Set(draft.addresses)).toEqual(new Set(listed));
          expect(new Set(draft.invalid)).toEqual(new Set(left));
        },
      ),
    );
  });

  test("text left in the field reads the same again", async () => {
    await assertProperty(
      "text left in the field reads the same again",
      fc.property(
        fc.string({
          unit: fc.constantFrom(
            "a",
            "@",
            ".",
            ",",
            ";",
            " ",
            "<",
            ">",
            '"',
            "\n",
          ),
        }),
        (raw) => {
          const once = read(raw);
          const again = takeInviteText(once, once.text);
          expect(again.addresses).toEqual([...once.addresses]);
        },
      ),
    );
  });
});
