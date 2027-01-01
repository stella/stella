import { expect, test } from "bun:test";

import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const IMPORTS =
  'import { Input } from "@stll/ui/input";\nimport { Label } from "@stll/ui/label";\n';

const RULE = "form-control-name";
const SOURCE = { sourcePath: "source.tsx" };

const fixed = async (markup: string) => {
  const { source } = await runSingleRule(
    RULE,
    `${IMPORTS}const id = useId();\nconst form = <div>${markup}</div>;\n`,
    { ...SOURCE, fix: true },
  );
  return {
    left: (await lintSingleRule(RULE, source, SOURCE)).length,
    markup: source.split("<div>").at(1)?.split("</div>").at(0),
  };
};

test("a label is tied to the control right after it", async () => {
  expect(await fixed("<Label>{name}</Label><Input id={id} />")).toEqual({
    left: 0,
    markup: "<Label htmlFor={id}>{name}</Label><Input id={id} />",
  });
  expect(await fixed("<Label htmlFor={id}>{name}</Label><Input />")).toEqual({
    left: 0,
    markup: "<Label htmlFor={id}>{name}</Label><Input id={id} />",
  });
});

test("no name is made up from a placeholder or a distant label", async () => {
  for (const markup of [
    '<Input placeholder="0.00" />',
    "<Label>{name}</Label><Input />",
    "<Label>{name}</Label><p>{hint}</p><Input id={id} />",
  ]) {
    const result = await fixed(markup);
    expect(result.markup).toBe(markup);
    expect(result.left).toBeGreaterThan(0);
  }
});

test("an id is tied to nothing only where it is made", async () => {
  const left = async (code: string) =>
    (await lintSingleRule(RULE, `${IMPORTS}${code}`, SOURCE)).length;
  const made = (body: string) =>
    `const Made = () => { const id = useId(); return ${body}; };\n`;
  const named = made(
    "<><Label htmlFor={other}>{name}</Label><Input aria-label={name} id={id} /></>",
  );
  for (const parameter of [
    "{ id }: Props",
    "{ own: id }: Props",
    "id: string",
  ]) {
    expect(
      await left(
        `${named}const Given = (${parameter}) => <Input id={id} />;\n`,
      ),
    ).toBe(0);
  }
  expect(await left(made("<Input id={id} />"))).toBe(1);
  expect(await left(made("rows.map((row) => <Input id={id} />)"))).toBe(1);
  // The word a caller uses is not the name the id has here.
  expect(await left(made("rows.map(({ id: row }) => <Input id={id} />)"))).toBe(
    1,
  );
});

test("a label that draws another element ties nothing", async () => {
  for (const markup of [
    "<Label render={<span />}>{name}</Label><Input id={id} />",
    "<Label htmlFor={id} render={<span />}>{name}</Label><Input />",
  ]) {
    expect(await fixed(markup)).toEqual({ left: 2, markup });
  }
  expect(
    await fixed("<Label render={<label />}>{name}</Label><Input id={id} />"),
  ).toEqual({
    left: 0,
    markup:
      "<Label htmlFor={id} render={<label />}>{name}</Label><Input id={id} />",
  });
});

test("only copies repeatable ids between siblings", async () => {
  const markup = [
    "<Label htmlFor={nextId()}>Name</Label><Input />",
    "<Label>Name</Label><Input id={props.controlId} />",
    "<Label htmlFor={++counter}>Name</Label><Input />",
    "<Label htmlFor={/* keep */ id}>Name</Label><Input />",
    '<Label htmlFor="">Name</Label><Input />',
  ].join("\n");
  const source = `${IMPORTS}const id = useId();\nconst form = <div>\n${markup}\n</div>;`;
  expect(await runSingleRule(RULE, source, { ...SOURCE, fix: true })).toEqual({
    source,
    lines: [5, 6, 7, 8, 9],
  });
  expect(await fixed('<Label>Name</Label><Input id="name" />')).toEqual({
    left: 0,
    markup: '<Label htmlFor="name">Name</Label><Input id="name" />',
  });
});

test("visible fields need nonblank accessible names", async () => {
  const source = [
    `${IMPORTS}import { NumberInput } from "@stll/ui/number-input";`,
    "<div>",
    "  <Input hidden={false} />",
    '  <Input aria-label="" />',
    '  <Input aria-labelledby={"  "} />',
    "  <Input aria-label={null} />",
    "  <Input aria-label={undefined} />",
    '  <NumberInput inputProps={{ "aria-label": "" }} />',
    '  <NumberInput inputProps={{ "aria-labelledby": label }} />',
    "  <Input hidden />",
    "  <Input hidden={true} />",
    "  <Input type={'hidden'} />",
    "  <Input aria-label={label} />",
    "</div>",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, SOURCE)).toEqual([
    5, 6, 7, 8, 9, 10,
  ]);
});
