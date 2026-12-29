import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { stripTrailingSubtitleCredits } from "./post-process";

describe("stripTrailingSubtitleCredits", () => {
  test("strips standalone subtitle credit hallucinations", () => {
    expect(stripTrailingSubtitleCredits("Thank you for watching.")).toBe("");
    expect(stripTrailingSubtitleCredits("Thanks for watching!")).toBe("");
    expect(
      stripTrailingSubtitleCredits("Subtitles by the Amara.org community"),
    ).toBe("");
    expect(stripTrailingSubtitleCredits("Titulky vytvořil JohnyX.")).toBe("");
    expect(
      stripTrailingSubtitleCredits("Untertitel der Amara.org-Community"),
    ).toBe("");
  });

  test("strips trailing credits after a sentence or line break", () => {
    expect(
      stripTrailingSubtitleCredits(
        "The court adjourned the hearing. Thank you for watching.",
      ),
    ).toBe("The court adjourned the hearing.");
    expect(
      stripTrailingSubtitleCredits(
        "Soud odročil jednání.\nTitulky vytvořil JohnyX.",
      ),
    ).toBe("Soud odročil jednání.");
  });

  test("preserves normal legal prose and mid-sentence occurrences", () => {
    const prose = "The witness said thank you for watching the premises.";
    expect(stripTrailingSubtitleCredits(prose)).toBe(prose);
    const czech = "Děkuji za pozornost.";
    expect(stripTrailingSubtitleCredits(czech)).toBe(czech);
  });

  test("is idempotent and never lengthens input", async () => {
    await assertProperty(
      "is idempotent and never lengthens input",
      fc.property(fc.string({ maxLength: 200 }), (input) => {
        const once = stripTrailingSubtitleCredits(input);
        const twice = stripTrailingSubtitleCredits(once);
        expect(twice).toBe(once);
        expect(once.length).toBeLessThanOrEqual(input.length);
      }),
    );
  });
});
