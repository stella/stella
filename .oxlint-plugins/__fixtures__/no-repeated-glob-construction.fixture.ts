// expect-error-fixture
export const fixture = String.raw`
const STATIC_GLOB = "**/*.ts";

export const badLoop = (dirs: readonly string[]) => {
  const out: string[] = [];
  for (const dir of dirs) {
    // expect-error: no-repeated-glob-construction/no-repeated-glob-construction
    for (const file of new Bun.Glob("**/*.ts").scanSync(dir)) {
      out.push(file);
    }
  }
  return out;
};

export const badCallback = (dirs: readonly string[]) =>
  dirs.flatMap((dir) => [
    // expect-error: no-repeated-glob-construction/no-repeated-glob-construction
    ...new Bun.Glob(STATIC_GLOB).scanSync(dir),
  ]);

export const goodHoisted = (dirs: readonly string[]) => {
  // expect-clean: no-repeated-glob-construction/no-repeated-glob-construction
  const matcher = new Bun.Glob("**/*.ts");
  return dirs.flatMap((dir) => [...matcher.scanSync(dir)]);
};

export const goodSingleLoopIterable = (dir: string) => {
  const out: string[] = [];
  // expect-clean: no-repeated-glob-construction/no-repeated-glob-construction
  for (const file of new Bun.Glob("**/*.ts").scanSync(dir)) {
    out.push(file);
  }
  return out;
};

export const goodDynamicPattern = (patterns: readonly string[]) =>
  // expect-clean: no-repeated-glob-construction/no-repeated-glob-construction
  patterns.map((pattern) => new Bun.Glob(pattern));
`;
