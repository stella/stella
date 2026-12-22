import { describe, expect, test } from "bun:test";

import { dashedSectionInForce, isRegulationPart } from "./us-regulation-dashes";

describe("the sections in force", () => {
  test("name the parts of a title", () => {
    for (const [title, part, inForce] of [
      [20, "404", true],
      [26, "16A", true],
      [1, "0", false],
      [20, "9404", false],
      [35, "1", false],
    ] as const) {
      expect([title, part, isRegulationPart(title, part)]).toEqual([
        title,
        part,
        inForce,
      ]);
    }
  });

  test("tell a dashed section from one that prints like a range", () => {
    for (const [title, section, reading] of [
      [17, "240.10b-5", "alone"],
      [48, "31.205-41", "alone"],
      [48, "1404.804-70", "alone"],
      // 31.203 is a section as 31.201-3 is.
      [48, "31.201-3", "range"],
      [49, "178.340-343", "none"],
      [17, "240.10a-10b", "none"],
      [12, "563.18-2", "none"],
      [26, "1.401(k)-1", "alone"],
      [17, "240.11a1-1(T)", "alone"],
      [35, "1.1-1", "none"],
    ] as const) {
      expect([section, dashedSectionInForce(title, section)]).toEqual([
        section,
        reading,
      ]);
    }
  });
});
