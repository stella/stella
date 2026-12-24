import { describe, expect, it } from "bun:test";

import { getInitials } from "./initials";

describe("getInitials", () => {
  it("returns two initials for multi-word names", () => {
    expect(getInitials("East Side")).toBe("ES");
    expect(getInitials("Fialová Hora")).toBe("FH");
  });

  it("takes first two words only", () => {
    expect(getInitials("Jaro van Hora")).toBe("JV");
    expect(getInitials("Modrý Jasný Večer")).toBe("MJ");
  });

  it("returns two characters for single-word names", () => {
    expect(getInitials("Jogurt")).toBe("JO");
    expect(getInitials("X")).toBe("X");
  });

  it("handles CJK names (no spaces)", () => {
    expect(getInitials("欧阳思远")).toBe("欧阳");
    expect(getInitials("東京駅前")).toBe("東京");
  });

  it("handles Greenlandic / long single-word names", () => {
    expect(getInitials("Piktogram")).toBe("PI");
  });

  it("handles Korean names with space", () => {
    expect(getInitials("한 서연")).toBe("한서");
  });

  it("returns ? for null", () => {
    expect(getInitials(null)).toBe("?");
  });

  it("returns ? for empty string", () => {
    expect(getInitials("")).toBe("?");
    expect(getInitials("   ")).toBe("?");
  });

  it("trims leading/trailing whitespace", () => {
    expect(getInitials("  Jasný Svit  ")).toBe("JS");
  });

  it("handles multiple spaces between words", () => {
    expect(getInitials("Jasný   Svit")).toBe("JS");
  });

  it("skips a sign between names", () => {
    expect(getInitials("Harbrook & Partners")).toBe("HP");
    expect(getInitials("Dvořák – Novák")).toBe("DN");
    expect(getInitials("& Partners")).toBe("PA");
  });

  it("uppercases Latin initials", () => {
    expect(getInitials("east side")).toBe("ES");
  });
});
