import { expect, test } from "bun:test";

import { directProvidersFor } from "./capabilities";

const socialOrder = ["apple", "google", "microsoft"] as const;
const toggles = [false, true];
const socialOptions = toggles.flatMap((apple) =>
  toggles.flatMap((google) =>
    toggles.map((microsoft) => ({ apple, google, microsoft })),
  ),
);

test.each(socialOptions)(
  "offers the enabled social methods in order for %j",
  (social) => {
    const enabled = socialOrder.filter((provider) => social[provider]);
    for (const emailOtp of toggles) {
      for (const localPassword of toggles) {
        expect(directProvidersFor({ social, emailOtp, localPassword })).toEqual(
          [
            ...enabled,
            ...(emailOtp || localPassword ? (["email"] as const) : []),
            "sso",
          ],
        );
      }
    }
  },
);

test("uses the generic sign-in flow until capabilities load", () => {
  expect(directProvidersFor(null)).toEqual([]);
});
