import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "no-painted-cutout";

const lint = async (source: string) =>
  await lintSingleRule(RULE_NAME, source, { sourcePath: "team-avatars.tsx" });

describe.serial(RULE_NAME, () => {
  test("reports a ring, border or outline in the page colour wherever the class string is written", async () => {
    const source = [
      `export const _a = () => <span className="ring-background ring-2" />;`,
      `export const _b = () => <li className={cn("border-background border-2", extra)} />;`,
      "export const _c = () => <div className={`hover:outline-background`} />;",
      `export const _d = { avatar: "ring-(--background) ring-2" };`,
      `export const _e = () => <span className="border-s-background/80!" />;`,
      `export const _f = () => <span className="ring-[var(--background)]" />;`,
      `export const _g = cva("flex", { variants: { lead: { no: "ring-background" } } });`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("accepts surface fills, other ring colours and words that only contain the name", async () => {
    const source = [
      `export const _a = () => <div className="bg-background ring-primary ring-2" />;`,
      `export const _b = () => <div className="ring-offset-background focus-visible:ring-2" />;`,
      `export const _c = () => <div className="overlap-stack overlap-stack-1.5" />;`,
      `export const _d = () => <p data-state="ring-background-x" />;`,
      `export const _e = () => <div className="border-background-muted" />;`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([]);
  });
});
