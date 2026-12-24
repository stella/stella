import { expect, test } from "bun:test";

import { SIGN_IN_OPTIONS } from "@stll/api-contract/sign-in-options";

import { directProvidersFor, quietSignInRows } from "./capabilities";

const toggles = [false, true];
const socialOptions = toggles.flatMap((apple) =>
  toggles.flatMap((google) =>
    toggles.map((microsoft) => ({ apple, google, microsoft })),
  ),
);

test.each(socialOptions)(
  "offers what the server has, single sign-on first, for %j",
  (social) => {
    for (const emailOtp of toggles) {
      for (const localPassword of toggles) {
        const offered = directProvidersFor({ social, emailOtp, localPassword });
        const isOffered = {
          ...social,
          email: emailOtp || localPassword,
          sso: true,
        };
        expect(offered.at(0)).toBe("sso");
        expect(offered).toEqual(
          SIGN_IN_OPTIONS.filter((option) => isOffered[option]),
        );
      }
    }
  },
);

test("the quieter options fill every row, whatever the server has", () => {
  const phone = 393;
  const tablet = 834;
  for (const social of socialOptions) {
    const [, ...quiet] = directProvidersFor({
      emailOtp: true,
      localPassword: false,
      social,
    });
    for (const width of [phone, tablet]) {
      const rows = quietSignInRows(quiet, width);
      expect(rows.flat()).toEqual(quiet);
      const full = rows.at(0)?.length ?? 0;
      // Only a last one on its own, which takes the whole row, breaks the
      // columns.
      expect(
        rows.every((row, index) =>
          index === rows.length - 1
            ? row.length === full || row.length === 1
            : row.length === full,
        ),
      ).toBe(true);
    }
  }
  expect(quietSignInRows(["google", "microsoft", "email"], phone)).toEqual([
    ["google", "microsoft"],
    ["email"],
  ]);
  expect(quietSignInRows(["google", "microsoft", "email"], tablet)).toEqual([
    ["google", "microsoft", "email"],
  ]);
});

test("uses the generic sign-in flow until capabilities load", () => {
  expect(directProvidersFor(null)).toEqual([]);
});
