import { describe, expect, test } from "bun:test";

import { outcomeOverlap, skillPassageFromOutcome } from "./overlap";

const words = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`).join(
    " ",
  );

const OUTCOME = words("rozsudek", 600);

describe("documents that give the outcome away", () => {
  test("the outcome in another form is a near duplicate", () => {
    expect(outcomeOverlap(OUTCOME, `Koncept. ${OUTCOME.toUpperCase()}`)).toBe(
      "near_duplicate",
    );
  });

  test.each([1, 2, 11, 12, 40])(
    "the same text of %d words is refused, however it is set",
    (count) => {
      const short = words("zaloba", count);
      expect(outcomeOverlap(`${short}.`, short.toUpperCase())).toBe(
        "near_duplicate",
      );
    },
  );

  test("a short text of its own stays usable", () => {
    expect(outcomeOverlap("Zaloba se zamita.", "Zaloba podana.")).toBeNull();
  });

  test("a bundle that holds the outcome among much else is refused", () => {
    expect(
      outcomeOverlap(OUTCOME, `${words("priloha", 6000)} ${OUTCOME}`),
    ).toBe("shared_passage");
  });

  test("a passage far longer than a quotation is refused in a long outcome", () => {
    const passage = words("oduvodneni", 160);
    expect(
      outcomeOverlap(
        `${words("rozsudek", 4000)} ${passage}`,
        `${words("dopis", 500)} ${passage}`,
      ),
    ).toBe("shared_passage");
  });

  test("a contract whose clause the outcome quotes stays usable", () => {
    const clause = words("smluvnipokuta", 60);
    expect(
      outcomeOverlap(
        `${OUTCOME} ${clause}`,
        `${words("smlouva", 900)} ${clause}`,
      ),
    ).toBeNull();
  });

  test("short or empty texts share nothing", () => {
    expect(outcomeOverlap("", OUTCOME)).toBeNull();
    expect(outcomeOverlap(OUTCOME, "Zaplaceno.")).toBeNull();
  });
});

describe("a skill that already holds the outcome", () => {
  test("names the file and shows the passage", () => {
    const passage = words("pravniveta", 45);
    expect(
      skillPassageFromOutcome(`${OUTCOME} ${passage}`, [
        { path: "SKILL.md", content: words("postup", 200) },
        { path: "references/lhuty.md", content: `Viz: ${passage}.` },
      ]),
    ).toMatchObject({
      path: "references/lhuty.md",
      excerpt: expect.stringMatching(/^pravniveta0 /u),
    });
  });

  test("a short shared phrase is no sign", () => {
    expect(
      skillPassageFromOutcome(`${OUTCOME} ${words("fraze", 20)}`, [
        { path: "SKILL.md", content: words("fraze", 20) },
      ]),
    ).toBeNull();
  });
});
