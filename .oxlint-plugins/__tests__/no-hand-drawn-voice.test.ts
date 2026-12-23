import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_NAME = "no-hand-drawn-voice";

const lint = async (source: string) =>
  await lintSingleRule(RULE_NAME, source, { sourcePath: "voice.tsx" });

describe.serial(RULE_NAME, () => {
  test("reports waves, bars and meters drawn beside the shared dots", async () => {
    const source = [
      `import { WavesIcon } from "@stll/ui/icons";`,
      `import { AudioLinesIcon as Voice } from "@stll/ui/icons";`,
      `export const _a = () => <span className="setup-wave h-2" />;`,
      `export const _b = () => <span className={cn("flex", "motion-safe:animate-wave")} />;`,
      `export const Waveform = () => <div />;`,
      `export function Equalizer() { return <div />; }`,
      `export const _c = () => <div aria-label="Level" role="meter"><div /></div>;`,
      `export const _d = () => <meter value={0.5} />;`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("accepts the dots, a meter that shows them and lookalike words", async () => {
    const source = [
      `import { DictateIcon, FileAudioIcon } from "@stll/ui/icons";`,
      `export const _a = () => <DotScope loudnessRef={ref} phase="listening" />;`,
      `export const _b = () => <div aria-label="Level" role="meter"><DotScope /></div>;`,
      `export const _c = () => <span className="waiver-list flex" />;`,
      `export const waveform = 1;`,
      `export const _d = () => <progress value={0.5} />;`,
      "",
    ].join("\n");

    expect(await lint(source)).toEqual([]);
  });
});
