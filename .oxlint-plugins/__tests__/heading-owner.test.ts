import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  await lintSingleRule("heading-owner", source, {
    sourcePath: "apps/web/src/components/heading-owner.fixture.tsx",
  });

test("rejects a heading that sets its own size or weight", async () => {
  expect(await lint('<h1 className="mb-2 text-xl">{title}</h1>')).toEqual([1]);
  expect(await lint('<h3 className="font-semibold">{title}</h3>')).toEqual([1]);
  expect(await lint('<h2 className="sm:text-2xl">{title}</h2>')).toEqual([1]);
  expect(await lint('<h2 className="text-xl/tight">{title}</h2>')).toEqual([1]);
});

test("rejects one that sets it through a class helper", async () => {
  expect(
    await lint('<h2 className={cn("text-sm", className)}>{title}</h2>'),
  ).toEqual([1]);
});

test("accepts a heading with no type of its own", async () => {
  expect(await lint('<h1 className="sr-only">{title}</h1>')).toEqual([]);
  expect(await lint('<h2 dir="auto">{title}</h2>')).toEqual([]);
  expect(
    await lint('<h2 className="text-muted-foreground mt-2">{title}</h2>'),
  ).toEqual([]);
});

test("accepts the shared heading and other elements", async () => {
  expect(
    await lint('<Heading level={1} variant="title">{title}</Heading>'),
  ).toEqual([]);
  expect(await lint('<p className="text-xl">{title}</p>')).toEqual([]);
});
