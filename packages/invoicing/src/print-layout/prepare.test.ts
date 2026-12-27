import { expect, test } from "bun:test";

test("every dot-separated run in a layout goes through dot-joined", async () => {
  // dot-joined is the one place that breaks such a run, so a dot printed
  // anywhere else could start or end a line.
  const occurrences = await Promise.all(
    ["common.typ", "clarity.typ", "chambers.typ"].map(async (file) => {
      const source = await Bun.file(`${import.meta.dir}/${file}`).text();
      const dots = source.match(/sym\.dot\.c|·/gu) ?? [];
      return [file, dots.length] as const;
    }),
  );
  expect(Object.fromEntries(occurrences)).toEqual({
    "common.typ": 1,
    "clarity.typ": 0,
    "chambers.typ": 0,
  });
});
